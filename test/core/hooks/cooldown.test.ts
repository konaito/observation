import { describe, expect, test } from "bun:test"
import { dispatch } from "../../../src/core/hooks/dispatch"
import { createHook, runHook } from "../../../src/core/hooks/store"
import type { HookDefinition, HookDeps, Policy } from "../../../src/core/hooks/types"
import type { Executor, Statement } from "../../../src/core/types"
import { showAll } from "../../helpers/boundaries"
import { migratedExecutor } from "../../helpers/sqlite"

const NOW = Date.parse("2026-12-17T00:00:00Z")
const MINUTE = 60_000

const definitionOf = (policy: Policy = { cooldownMinutes: 10 }, delay?: number, target = "notify"): HookDefinition => ({
  name: "続けて動かさない",
  trigger: { event: "test.thing.updated", ...(delay ? { delayMinutes: delay } : {}) },
  conditions: [],
  action: { type: "http", target, method: "POST", path: "/runs", body: { text: "{{event.after.title}}" } },
  policy,
})

async function world(definition = definitionOf()) {
  const { db, exec } = migratedExecutor()
  const clock = { t: NOW }
  const batches: Statement[][] = []
  const counted: Executor = { batch: (statements) => (batches.push(statements), exec.batch(statements)) }
  const deps: HookDeps = {
    targets: { notify: { origin: "https://notify.example.com" }, gate: { origin: "https://gate.example.com", approval: true } },
    secrets: {},
    readers: {},
    boundaries: showAll(["test"]),
    fetch: () => Promise.reject(new Error("送らない")),
    now: () => clock.t,
    log: () => {},
  }
  const created = await createHook(exec, { definition, enabled: true, createdBy: null }, NOW)
  if (!created.ok) throw new Error(created.error)
  const hookId = created.hook.id
  let keys = 0
  const event = (resource: string | null = "test:1") =>
    Number(
      db
        .prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at, after) VALUES ('test', 'test.thing.updated', ?, ?, ?, ?, '{\"title\":\"題\"}')")
        .run(`k${++keys}`, resource, clock.t, clock.t).lastInsertRowid,
    )
  const tick = () => dispatch(counted, deps)
  const of = (eventId: number) => db.query("SELECT status, error_code, approval, request FROM executions WHERE id = ?").get(`${hookId}:${eventId}`) as { status: string; error_code: string | null; approval: string | null; request: string | null }
  return { db, exec, clock, deps, hookId, event, tick, of, batches }
}

describe("クールダウン", () => {
  test("窓の中の2回目は skipped（cooldown）で、要求も消す。作った時刻から測り、窓ちょうどで動く", async () => {
    const w = await world()
    const first = w.event()
    await w.tick()
    w.clock.t = NOW + 10 * MINUTE - 1
    const inside = w.event()
    await w.tick()
    w.clock.t = NOW + 10 * MINUTE
    const edge = w.event()
    await w.tick()
    expect([w.of(first).status, w.of(inside), w.of(edge).status]).toEqual(["pending", { status: "skipped", error_code: "cooldown", approval: null, request: null }, "pending"])
  })

  test("同じ tick の2つの Event も比べ、先の1つだけを動かす。文は同じ batch に足し、D1 を呼ぶ回数は変わらない", async () => {
    const w = await world()
    const [a, b, c] = [w.event(), w.event(), w.event()]
    const from = w.batches.length
    await w.tick()
    expect(w.batches.slice(from).map((batch) => batch.length)).toEqual([3, 7])
    expect([a, b, c].map((e) => w.of(e).status)).toEqual(["pending", "skipped", "skipped"])
  })

  test("別の Resource は数えない。Resource の無い Event は、無いものどうしで比べる", async () => {
    const w = await world()
    const [one, two, none, noneAgain, oneAgain] = [w.event("test:1"), w.event("test:2"), w.event(null), w.event(null), w.event("test:1")]
    await w.tick()
    expect([one, two, none, noneAgain, oneAgain].map((e) => w.of(e).status)).toEqual(["pending", "pending", "pending", "skipped", "skipped"])
  })

  test("skipped、failed、expired、cancelled の実行は数えない。waiting、pending、sending、sent は数える", async () => {
    for (const [status, counts] of [
      ["skipped", false],
      ["failed", false],
      ["expired", false],
      ["cancelled", false],
      ["waiting", true],
      ["pending", true],
      ["sending", true],
      ["sent", true],
    ] as const) {
      const w = await world()
      const first = w.event()
      await w.tick()
      w.db.prepare("UPDATE executions SET status = ?").run(status)
      w.clock.t += MINUTE
      const second = w.event()
      await w.tick()
      expect({ status, second: w.of(second).status }).toEqual({ status, second: counts ? "skipped" : "pending" })
      expect(w.of(first).status).toBe(status)
    }
  })

  test("delayMinutes で待っている間も数える", async () => {
    const w = await world(definitionOf({ cooldownMinutes: 10 }, 5))
    const first = w.event()
    await w.tick()
    w.clock.t += MINUTE
    const second = w.event()
    await w.tick()
    expect([w.of(first).status, w.of(second).status]).toEqual(["waiting", "skipped"])
  })

  test("承認待ちも数え、後の Event には承認を頼まない", async () => {
    const w = await world(definitionOf({ cooldownMinutes: 10 }, undefined, "gate"))
    const [first, second] = [w.event(), w.event()]
    await w.tick()
    expect([w.of(first), w.of(second)]).toMatchObject([
      { status: "waiting", approval: "pending" },
      { status: "skipped", approval: null },
    ])
    expect(w.db.query("SELECT execution_id FROM interventions").all()).toEqual([{ execution_id: `${w.hookId}:${first}` }])
  })

  test("人とトークンの run には効かない", async () => {
    const w = await world()
    const first = w.event()
    await w.tick()
    const run = await runHook(w.exec, w.deps, w.hookId, first)
    expect(run).toMatchObject({ ok: true, execution: { status: "pending" } })
  })

  test("位置が進まずに同じ Event を読み直しても、前に作った実行を skipped にしない", async () => {
    const w = await world()
    const before = w.event()
    await w.tick()
    w.db.prepare("UPDATE executions SET status = 'failed' WHERE id = ?").run(`${w.hookId}:${before}`)
    w.clock.t += MINUTE
    const after = w.event()
    await w.tick()
    expect(w.of(after).status).toBe("pending")
    w.db.prepare("UPDATE executions SET status = 'pending' WHERE id = ?").run(`${w.hookId}:${before}`)
    w.db.exec("DELETE FROM jobs WHERE name = 'dispatch'")
    w.clock.t += MINUTE
    await w.tick()
    expect([w.of(before).status, w.of(after).status]).toEqual(["pending", "pending"])
    expect((w.db.query("SELECT count(*) AS n FROM executions").get() as { n: number }).n).toBe(2)
  })
})
