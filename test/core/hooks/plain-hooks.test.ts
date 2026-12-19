import type { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { dispatch, prepareWaiting } from "../../../src/core/hooks/dispatch"
import { sendDue } from "../../../src/core/hooks/send"
import { createHook, retryExecution, runHook } from "../../../src/core/hooks/store"
import type { HookDefinition, HookDeps } from "../../../src/core/hooks/types"
import type { Executor, Statement } from "../../../src/core/types"
import { showAll } from "../../helpers/boundaries"
import { migratedExecutor } from "../../helpers/sqlite"

// 承認とクールダウンを足す前（main の 2e4041d）に数えた値。承認もクールダウンも使わない Hook では、D1 を呼ぶ回数と、1回に流す文の数を変えない。retry だけは文が3から5に増える。
// #152 で、送信の段の片づけの batch に、期限切れを execution.expired の Event にする文を足し、4文から5文になった。D1 を呼ぶ回数は変わらない

const NOW = Date.parse("2026-12-17T00:00:00Z")
const MINUTE = 60_000

const definitionOf = (trigger: HookDefinition["trigger"] = { event: "test.thing.updated" }): HookDefinition => ({
  name: "example",
  trigger,
  conditions: [],
  action: { type: "http", target: "notify", method: "POST", path: "/messages", headers: { authorization: "Bearer {{secret.token}}" }, body: { text: "{{event.after.title}}" } },
})

function world(respond: () => Response = () => new Response("ok")) {
  const { db, exec } = migratedExecutor()
  const clock = { t: NOW }
  const batches: Statement[][] = []
  const counted: Executor = { batch: (statements) => (batches.push(statements), exec.batch(statements)) }
  const deps: HookDeps = {
    targets: { notify: { origin: "https://notify.example.com" } },
    secrets: { notify: { token: "t" } },
    readers: {},
    boundaries: showAll(["test"]),
    fetch: async () => respond(),
    now: () => clock.t,
    log: () => {},
  }
  const shape = async (run: () => Promise<unknown>) => {
    const from = batches.length
    await run()
    return batches.slice(from).map((b) => b.length)
  }
  return { db, exec, counted, deps, clock, shape }
}

function addEvent(db: Database, key: string, resource: string | null = "test:1"): number {
  return Number(
    db.prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at, after) VALUES ('test', 'test.thing.updated', ?, ?, ?, ?, ?)").run(key, resource, NOW, NOW, JSON.stringify({ title: "題" }))
      .lastInsertRowid,
  )
}

async function hookOf(exec: Executor, definition = definitionOf()): Promise<string> {
  const created = await createHook(exec, { definition, enabled: true, createdBy: null }, NOW - MINUTE)
  if (!created.ok) throw new Error(created.error)
  return created.hook.id
}

test("dispatch は読む1回と書く1回。書く batch は、実行ごとに1文と位置の1文", async () => {
  const { db, exec, counted, deps, shape } = world()
  await hookOf(exec)
  for (const key of ["a", "b", "c"]) addEvent(db, key, "test:1")
  expect(await shape(() => dispatch(counted, deps))).toEqual([3, 4])
})

test("delayMinutes の後の prepareWaiting は、読む1回と、実行ごとに1文を書く1回", async () => {
  const { db, exec, counted, deps, clock, shape } = world()
  await hookOf(exec, definitionOf({ event: "test.thing.updated", delayMinutes: 5 }))
  for (const key of ["a", "b"]) addEvent(db, key)
  await dispatch(exec, deps)
  clock.t += 5 * MINUTE
  expect(await shape(() => prepareWaiting(counted, deps))).toEqual([1, 2])
})

test("sendDue は、片づけの1回、取るたびに1回、送った結果ごとに1回。失敗した結果だけ、止める文が2つ増える", async () => {
  for (const [respond, results] of [
    [() => new Response("ok"), 2],
    [() => new Response("no", { status: 400 }), 4],
  ] as const) {
    const { db, exec, counted, deps, shape } = world(respond)
    await hookOf(exec)
    for (const key of ["a", "b"]) addEvent(db, key)
    await dispatch(exec, deps)
    expect((await shape(() => sendDue(counted, deps))).sort()).toEqual([1, 1, 1, 1, 1, 5, results, results].sort())
  }
})

test("run は読む1回と書く1回", async () => {
  const { db, exec, counted, deps, shape } = world()
  const hookId = await hookOf(exec)
  const event = addEvent(db, "a")
  expect(await shape(() => runHook(counted, deps, hookId, event))).toEqual([2, 2])
})

test("retry は1回で書いて読む。承認を開く2文が増えて5文になるが、承認の要らない実行では何も書かない", async () => {
  const { db, exec, deps } = world()
  await hookOf(exec)
  addEvent(db, "a")
  await dispatch(exec, deps)
  const { id } = db.query("SELECT id FROM executions").get() as { id: string }
  db.exec("UPDATE executions SET status = 'failed', error_code = 'rejected'")
  const seen: { sql: string; changes: number }[][] = []
  const watched: Executor = {
    batch: async (statements) => {
      const results = await exec.batch(statements)
      seen.push(statements.map((statement, i) => ({ sql: statement.sql, changes: results[i].changes })))
      return results
    },
  }
  const before = db.query("SELECT count(*) AS n FROM interventions").get()
  await retryExecution(watched, id, NOW, deps.targets)
  expect(seen.map((b) => b.length)).toEqual([5])
  expect(seen[0].filter(({ sql }) => sql.includes("intervention")).map(({ changes }) => changes)).toEqual([0, 0])
  expect(db.query("SELECT count(*) AS n FROM interventions").get()).toEqual(before)
  expect(db.query("SELECT status, approval FROM executions").get()).toEqual({ status: "pending", approval: null })
})
