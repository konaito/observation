import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { dispatch } from "../../../src/core/hooks/dispatch"
import {
  createHook,
  deleteHook,
  ENABLED_HOOKS_MAX,
  readExecution,
  readExecutions,
  readHook,
  readHooks,
  RECENT_EXECUTIONS,
  retryExecution,
  runHook,
  updateHook,
} from "../../../src/core/hooks/store"
import type { ExecutionStatus, Hook, HookDefinition, HookDeps } from "../../../src/core/hooks/types"
import type { Executor, Statement } from "../../../src/core/types"
import { showAll } from "../../helpers/boundaries"
import { migratedExecutor } from "../../helpers/sqlite"

const NOW = Date.parse("2026-12-17T00:00:00Z")
const MINUTE = 60_000
const DAY = 86_400_000

const definitionOf = (over: Partial<HookDefinition> = {}, action: Partial<HookDefinition["action"]> = {}): HookDefinition => ({
  name: "example",
  trigger: { event: "test.thing.updated" },
  conditions: [{ path: "event.after.title", op: "eq", value: "合う" }],
  action: { type: "http", target: "notify", method: "POST", path: "/messages", headers: { authorization: "Bearer {{secret.token}}" }, body: { text: "{{event.after.title}}" }, ...action },
  ...over,
})
const TRACK = { id: "run.id", path: "/runs/{{run.id}}", state: "run.state", states: { succeeded: ["done"], failed: ["failed"] } }
const daily = (name = "daily", cron = "0 9 * * *"): HookDefinition => definitionOf({ name, trigger: { schedule: { cron, timezone: "UTC" } }, conditions: [] }, { body: "{{event.payload.scheduledAt}}" })

const depsAt = (now: number): HookDeps => ({
  targets: { notify: { origin: "https://notify.example.com" } },
  secrets: { notify: { token: "S3CRET" } },
  readers: {},
  boundaries: showAll(["test"]),
  fetch: () => Promise.reject(new Error("送らない")),
  now: () => now,
  log: () => {},
})

let keys = 0
function addEvent(db: Database, over: { title?: string; received?: number; type?: string; depth?: number | null; source?: string } = {}): number {
  const { title = "合う", received = NOW, type = "test.thing.updated", depth = null, source = "test" } = over
  return Number(
    db
      .prepare("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, after, depth) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(source, type, `k${++keys}`, received, received, JSON.stringify({ title }), depth).lastInsertRowid,
  )
}

type Row = { hook?: string; status?: ExecutionStatus; lease?: number | null; request?: string | null; started?: number | null; created?: number; due?: number }
function addExecution(db: Database, id: string, { hook = "h_1", status = "pending", lease = null, request = '{"path":"/x"}', started = null, created = NOW, due = NOW }: Row = {}): void {
  db.prepare(
    `INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, lease_until, request, response_status, response_excerpt, error_code, error, created_at, updated_at, started_at, finished_at)
     VALUES (?, ?, 1, 1, 2, ?, 3, 3, ?, ?, ?, ?, 500, 'だめ', 'transient', '理由', ?, ?, ?, ?)`,
  ).run(id, hook, status, due, NOW + DAY, lease, request, created, created, started, started)
}
const statusOf = (db: Database) => Object.fromEntries((db.query("SELECT id, status FROM executions ORDER BY id").all() as { id: string; status: string }[]).map((r) => [r.id, r.status]))
const hookRow = (db: Database, id: string) => db.query("SELECT * FROM hooks WHERE id = ?").get(id) as Record<string, unknown>
const versionsOf = (db: Database) => db.query("SELECT hook_id, version, created_by FROM hook_versions ORDER BY rowid").all()

async function created(exec: Executor, over: { definition?: HookDefinition; enabled?: boolean } = {}, now = NOW): Promise<Hook> {
  const result = await createHook(exec, { definition: definitionOf(), enabled: false, createdBy: "someone", ...over }, now)
  if (!result.ok) throw new Error(result.error)
  return result.hook
}
async function updated(exec: Executor, id: string, input: { version: number; definition?: HookDefinition; enabled?: boolean }, now = NOW): Promise<Hook> {
  const result = await updateHook(exec, id, { createdBy: "another", ...input }, now)
  if (!result.ok) throw new Error(result.error)
  return result.hook
}

/** n 回目の batch の前に割り込む */
const interrupted = (inner: Executor, n: number, before: () => unknown): Executor => {
  let count = 0
  return {
    async batch(statements) {
      if (++count === n) await before()
      return inner.batch(statements)
    },
  }
}

describe("createHook", () => {
  test("止めたまま作り、作った時点の Event の位置と時刻、版1、作った人を書く", async () => {
    const { db, exec } = migratedExecutor()
    addEvent(db)
    const last = addEvent(db)
    const hook = await created(exec)
    expect(hook.id).toMatch(/^h_[a-z0-9]{12}$/)
    expect(hook).toEqual({
      id: hook.id,
      version: 1,
      enabled: false,
      definition: definitionOf(),
      afterEventId: last,
      activeSince: NOW,
      nextRunAt: null,
      consecutiveFailures: 0,
      pausedUntil: null,
      stoppedReason: null,
      stoppedAt: null,
    })
    expect(versionsOf(db)).toEqual([{ hook_id: hook.id, version: 1, created_by: "someone" }])
  })

  test("Event が1件も無ければ、位置は0になる", async () => {
    const { exec } = migratedExecutor()
    expect((await created(exec)).afterEventId).toBe(0)
  })

  test("時刻の Hook は、有効なときだけ次の時刻を返す", async () => {
    const { exec } = migratedExecutor()
    expect((await created(exec, { definition: daily(), enabled: true })).nextRunAt).toBe(NOW + 9 * 60 * MINUTE)
    expect((await created(exec, { definition: daily() })).nextRunAt).toBe(null)
  })
})

describe("有効な Hook の数の上限", () => {
  test("50個までで、51個目は、作るときも有効にするときも409になり、何も書かない", async () => {
    const { db, exec } = migratedExecutor()
    const stopped = await created(exec)
    for (let i = 0; i < ENABLED_HOOKS_MAX - 1; i++) await created(exec, { enabled: true })
    const last = await created(exec, { enabled: true })
    const before = versionsOf(db)
    expect(await createHook(exec, { definition: definitionOf(), enabled: true, createdBy: null }, NOW)).toMatchObject({ ok: false, status: 409 })
    addExecution(db, "w", { hook: stopped.id, status: "waiting" })
    expect(await updateHook(exec, stopped.id, { version: 1, enabled: true, definition: daily(), createdBy: null }, NOW)).toMatchObject({ ok: false, status: 409 })
    expect([versionsOf(db), hookRow(db, stopped.id).version, statusOf(db)]).toEqual([before, 1, { w: "waiting" }])
    await updated(exec, last.id, { version: 1, definition: daily() })
    await updated(exec, last.id, { version: 2, enabled: false })
    expect((await updated(exec, stopped.id, { version: 1, enabled: true })).enabled).toBe(true)
  })
})

describe("updateHook", () => {
  test("定義を変えると版が1つ上がり、前の版は残る", async () => {
    const { db, exec } = migratedExecutor()
    const { id } = await created(exec)
    const next = definitionOf({ name: "直した" })
    expect(await updated(exec, id, { version: 1, definition: next }, NOW + 1)).toMatchObject({ version: 2, enabled: false, definition: next })
    const read = await readHook(exec, id)
    expect(read?.versions).toEqual([
      { hookId: id, version: 2, definition: next, createdAt: NOW + 1, createdBy: "another" },
      { hookId: id, version: 1, definition: definitionOf(), createdAt: NOW, createdBy: "someone" },
    ])
    expect(hookRow(db, id).updated_at).toBe(NOW + 1)
  })

  test("有効と無効の切り替えだけでは、版は上がらない", async () => {
    const { db, exec } = migratedExecutor()
    const { id } = await created(exec)
    expect(await updated(exec, id, { version: 1, enabled: true })).toMatchObject({ version: 1, enabled: true })
    expect(versionsOf(db).length).toBe(1)
  })

  test("版が違えば409で、何も変えない。無い Hook は404", async () => {
    const { db, exec } = migratedExecutor()
    const { id } = await created(exec)
    await updated(exec, id, { version: 1, definition: daily() })
    const before = [hookRow(db, id), versionsOf(db)]
    for (const version of [1, 3]) {
      const refused = await updateHook(exec, id, { version, definition: definitionOf(), enabled: true, createdBy: null }, NOW + 1)
      expect(refused).toMatchObject({ ok: false, status: 409 })
      expect((refused as { error: string }).error).toContain("いまの版は 2")
    }
    expect([hookRow(db, id), versionsOf(db)]).toEqual(before)
    expect(await updateHook(exec, "h_none", { version: 1, enabled: true, createdBy: null }, NOW)).toMatchObject({ ok: false, status: 404 })
  })

  test("同じ版を読んだ2つの PATCH が重なると、片方だけが通り、もう片方は409になる", async () => {
    const { db, exec } = migratedExecutor()
    const { id } = await created(exec)
    const late = interrupted(exec, 2, () => updated(exec, id, { version: 1, definition: definitionOf({ name: "先" }) }))
    const result = await updateHook(late, id, { version: 1, definition: definitionOf({ name: "後" }), createdBy: null }, NOW)
    expect(result).toMatchObject({ ok: false, status: 409 })
    expect((await readHook(exec, id))?.versions.map((v) => [v.version, v.definition.name])).toEqual([
      [2, "先"],
      [1, "example"],
    ])
    expect(hookRow(db, id).version).toBe(2)
  })

  test("読んだ後に Hook が自動で止まっていれば409で、止まった理由も残す", async () => {
    const { db, exec } = migratedExecutor()
    const { id } = await created(exec, { enabled: true })
    const late = interrupted(exec, 2, () => db.exec("UPDATE hooks SET enabled = 0, stopped_reason = 'consecutive_failures', stopped_at = 5"))
    expect(await updateHook(late, id, { version: 1, definition: daily(), enabled: true, createdBy: null }, NOW)).toMatchObject({ ok: false, status: 409 })
    expect(hookRow(db, id)).toMatchObject({ version: 1, enabled: 0, stopped_reason: "consecutive_failures", stopped_at: 5 })
    expect(versionsOf(db).length).toBe(1)
  })

  test("読んだ後に消されていれば404", async () => {
    const { exec } = migratedExecutor()
    const { id } = await created(exec)
    const late = interrupted(exec, 2, () => deleteHook(exec, id, NOW))
    expect(await updateHook(late, id, { version: 1, enabled: true, createdBy: null }, NOW)).toMatchObject({ ok: false, status: 404 })
  })

  test("止めると、待っている実行と、持ち時間の切れた送信中の実行を取り消す。送っている途中と、終わったものと、ほかの Hook は変えない", async () => {
    const { db, exec } = migratedExecutor()
    const { id } = await created(exec, { enabled: true })
    const rows: [string, Row][] = [
      ["a-waiting", { status: "waiting" }],
      ["b-pending", { status: "pending", due: NOW + DAY }],
      ["c-lost", { status: "sending", lease: NOW - 1 }],
      ["d-sending", { status: "sending", lease: NOW + 1 }],
      ["e-sent", { status: "sent" }],
      ["f-failed", { status: "failed" }],
    ]
    for (const [key, row] of rows) addExecution(db, key, { hook: id, ...row })
    addExecution(db, "g-other", { hook: "h_other" })
    expect(await updated(exec, id, { version: 1, enabled: false })).toMatchObject({ enabled: false, stoppedReason: null, stoppedAt: null })
    expect(statusOf(db)).toEqual({ "a-waiting": "cancelled", "b-pending": "cancelled", "c-lost": "cancelled", "d-sending": "sending", "e-sent": "sent", "f-failed": "failed", "g-other": "pending" })
    expect(await readExecution(exec, "a-waiting")).toMatchObject({ errorCode: "hook_stopped", finishedAt: NOW })
  })

  test("有効に戻すと、失敗の数と止まった理由と429の待ちを消し、残っていた実行を取り消す", async () => {
    const { db, exec } = migratedExecutor()
    const { id } = await created(exec)
    db.exec(`UPDATE hooks SET consecutive_failures = 3, stopped_reason = 'consecutive_failures', stopped_at = 5, paused_until = ${NOW + DAY}`)
    addExecution(db, "left", { hook: id })
    const last = addEvent(db)
    expect(await updated(exec, id, { version: 1, enabled: true }, NOW + MINUTE)).toMatchObject({
      enabled: true,
      afterEventId: last,
      activeSince: NOW + MINUTE,
      consecutiveFailures: 0,
      stoppedReason: null,
      stoppedAt: null,
      pausedUntil: null,
    })
    expect(statusOf(db)).toEqual({ left: "cancelled" })
  })

  test("有効なまま定義を変えても、位置と時刻と失敗の数は変わらず、待っている実行も残る", async () => {
    const { db, exec } = migratedExecutor()
    const { id } = await created(exec, { enabled: true })
    db.exec("UPDATE hooks SET consecutive_failures = 2, paused_until = 7")
    addEvent(db)
    addExecution(db, "left", { hook: id })
    expect(await updated(exec, id, { version: 1, enabled: true, definition: daily() }, NOW + MINUTE)).toMatchObject({ version: 2, afterEventId: 0, activeSince: NOW, consecutiveFailures: 2, pausedUntil: 7 })
    expect(statusOf(db)).toEqual({ left: "pending" })
  })

  test("次の時刻は、有効にするときと予定を変えるときに入れ、予定をやめたら消す。予定が同じなら、来ている予定を飛ばさない", async () => {
    const { db, exec } = migratedExecutor()
    const { id } = await created(exec, { definition: daily() })
    expect((await updated(exec, id, { version: 1, enabled: true })).nextRunAt).toBe(NOW + 9 * 60 * MINUTE)
    const late = NOW + 9 * 60 * MINUTE + 1
    expect((await updated(exec, id, { version: 1, definition: daily("名前だけ") }, late)).nextRunAt).toBe(NOW + 9 * 60 * MINUTE)
    expect((await updated(exec, id, { version: 2, definition: daily("変えた", "0 12 * * *") }, late)).nextRunAt).toBe(NOW + 12 * 60 * MINUTE)
    expect((await updated(exec, id, { version: 3, definition: definitionOf() }, late)).nextRunAt).toBe(null)
    expect(hookRow(db, id).next_run_at).toBe(null)
  })
})

test("有効にした時点より前の Event では動かない。止めていた間の Event でも動かない", async () => {
  const { db, exec } = migratedExecutor()
  const { id } = await created(exec)
  addEvent(db)
  await dispatch(exec, depsAt(NOW))
  await updated(exec, id, { version: 1, enabled: true }, NOW + MINUTE)
  addEvent(db, { received: NOW })
  const first = addEvent(db, { received: NOW + MINUTE })
  await dispatch(exec, depsAt(NOW + MINUTE))
  await updated(exec, id, { version: 1, enabled: false }, NOW + 2 * MINUTE)
  addEvent(db, { received: NOW + 2 * MINUTE })
  await updated(exec, id, { version: 1, enabled: true }, NOW + 3 * MINUTE)
  const second = addEvent(db, { received: NOW + 3 * MINUTE })
  await dispatch(exec, depsAt(NOW + 3 * MINUTE))
  expect(statusOf(db)).toEqual({ [`${id}:${first}`]: "cancelled", [`${id}:${second}`]: "pending" })
})

test("消すと、待っている実行を取り消し、版と実行は残す", async () => {
  const { db, exec } = migratedExecutor()
  const { id } = await created(exec, { enabled: true })
  addExecution(db, "a", { hook: id })
  addExecution(db, "b", { hook: id, status: "sent" })
  addExecution(db, "c", { hook: "h_other" })
  expect(await deleteHook(exec, id, NOW)).toBe(true)
  expect([hookRow(db, id), versionsOf(db).length, statusOf(db)]).toEqual([null as never, 1, { a: "cancelled", b: "sent", c: "pending" }])
  expect([await readHook(exec, id), await deleteHook(exec, id, NOW)]).toEqual([null, false])
})

test("一覧は作った順で、tick と Polling の状態を一緒に返す。ほかの仕事は返さない", async () => {
  const { db, exec } = migratedExecutor()
  const [a, b] = [await created(exec), await created(exec, { definition: daily() }, NOW + 1)]
  for (const name of ["tick", "dispatch", "catchup:test", "poll:test:x"]) db.prepare("INSERT INTO jobs (name, position, next_at, failures, last_error, updated_at) VALUES (?, 'p', 7, 2, '理由', 5)").run(name)
  const { hooks, jobs } = await readHooks(exec)
  expect(hooks).toEqual([a, b])
  expect(jobs).toEqual(["poll:test:x", "tick"].map((name) => ({ name, nextAt: 7, failures: 2, lastError: "理由", updatedAt: 5, lastSuccessAt: null })))
})

describe("readExecutions", () => {
  test("新しい順に返し、Hook と状態で絞る。要求と応答の先頭は1件の方だけにある", async () => {
    const { db, exec } = migratedExecutor()
    addExecution(db, "1", { created: NOW })
    addExecution(db, "2", { created: NOW + 1, status: "failed" })
    addExecution(db, "3", { created: NOW + 2, hook: "h_2" })
    addExecution(db, "4", { created: NOW + 3, status: "failed", hook: "h_2" })
    const ids = async (filter: Parameters<typeof readExecutions>[1]) => (await readExecutions(exec, filter)).map((e) => e.id)
    expect(await ids({ limit: 50 })).toEqual(["4", "3", "2", "1"])
    expect(await ids({ limit: 2 })).toEqual(["4", "3"])
    expect(await ids({ limit: 50, hookId: "h_1" })).toEqual(["2", "1"])
    expect(await ids({ limit: 50, status: "failed" })).toEqual(["4", "2"])
    expect(await ids({ limit: 1, status: "failed" })).toEqual(["4"])
    expect(await ids({ limit: 50, status: "failed", hookId: "h_1" })).toEqual(["2"])
    const [first] = await readExecutions(exec, { limit: 1, hookId: "h_1" })
    expect(first).toEqual({
      id: "2", hookId: "h_1", hookVersion: 1, eventId: 1, depth: 2, status: "failed", attempts: 3, maxAttempts: 3, dueAt: NOW, expiresAt: NOW + DAY,
      responseStatus: 500, errorCode: "transient", error: "理由", createdAt: NOW + 1, updatedAt: NOW + 1, startedAt: null, finishedAt: null,
      approval: null, runId: null, runState: null, runUrl: null, artifactUrls: [], runError: null, checkError: null, nextCheckAt: null, runFinishedAt: null,
      resource: null, hookName: null, runErrorCode: null, retryAt: null,
    })
    expect(await readExecution(exec, "2")).toEqual({ ...first, request: '{"path":"/x"}', responseExcerpt: "だめ" })
    expect(await readExecution(exec, "9")).toBe(null)
  })

  test("状態では、直近の1,000件の中だけを見る", async () => {
    const { db, exec } = migratedExecutor()
    addExecution(db, "old", { status: "failed", created: 0 })
    const fill = (from: number, count: number) => db.transaction(() => { for (let i = 0; i < count; i++) addExecution(db, `n${from + i}`, { status: "sent", created: from + i }) })()
    fill(1, RECENT_EXECUTIONS - 1)
    for (const hookId of [undefined, "h_1"]) expect((await readExecutions(exec, { status: "failed", limit: 50, hookId })).length).toBe(1)
    fill(RECENT_EXECUTIONS, 1)
    for (const hookId of [undefined, "h_1"]) expect((await readExecutions(exec, { status: "failed", limit: 50, hookId })).length).toBe(0)
  })
})

describe("runHook", () => {
  test("条件に合わない古い Event でも、いまの版で pending の行を1つ作る。何度でも作れる", async () => {
    const { db, exec } = migratedExecutor()
    const { id } = await created(exec, { definition: definitionOf({ policy: { maxAttempts: 1 } }) })
    await updated(exec, id, { version: 1, enabled: true, definition: definitionOf({ trigger: { event: "test.thing.updated", delayMinutes: 60 }, policy: { maxAttempts: 2 } }) })
    const event = addEvent(db, { title: "合わない", received: NOW - 10 * DAY, depth: 4 })
    const result = await runHook(exec, depsAt(NOW), id, event)
    if (!result.ok) throw new Error(result.error)
    expect(result.execution.id).toMatch(new RegExp(`^${id}:m[a-z0-9]{12}$`))
    expect(result.execution).toMatchObject({ hookId: id, hookVersion: 2, eventId: event, depth: 4, status: "pending", attempts: 0, maxAttempts: 2, dueAt: NOW, expiresAt: NOW + DAY, startedAt: null })
    expect(JSON.parse(result.execution.request!)).toEqual({
      target: "notify", method: "POST", path: "/messages", headers: { authorization: "Bearer {{secret.token}}" }, body: { text: "合わない" }, acceptStatus: [],
    })
    await runHook(exec, depsAt(NOW), id, event)
    expect(Object.keys(statusOf(db)).length).toBe(2)
  })

  test("429で止めている間は、その時刻まで待つ行にする", async () => {
    const { db, exec } = migratedExecutor()
    const { id } = await created(exec, { enabled: true })
    db.exec(`UPDATE hooks SET paused_until = ${NOW + 5}`)
    expect(await runHook(exec, depsAt(NOW), id, addEvent(db))).toMatchObject({ ok: true, execution: { dueAt: NOW + 5 } })
  })

  test("track のある定義なら check_at を入れ、無ければ null のままにする", async () => {
    const { db, exec } = migratedExecutor()
    const event = addEvent(db)
    for (const [action, checkAt] of [[{ track: TRACK }, NOW], [{}, null]] as const) {
      const { id } = await created(exec, { definition: definitionOf({}, action), enabled: true })
      expect(await runHook(exec, depsAt(NOW), id, event)).toMatchObject({ ok: true })
      expect(db.query("SELECT check_at, run_state FROM executions WHERE hook_id = ?").get(id)).toEqual({ check_at: checkAt, run_state: null })
    }
  })

  test("動かせないときは理由を返し、行を作らない", async () => {
    const { db, exec } = migratedExecutor()
    const { id } = await created(exec, { definition: definitionOf({}, { body: "{{event.after.none}}" }), enabled: true })
    const { id: stopped } = await created(exec)
    const refusal = async (hook: string, event: number) => {
      const result = await runHook(exec, depsAt(NOW), hook, event)
      return result.ok ? null : [result.status, result.error]
    }
    const event = addEvent(db)
    expect(await refusal("h_none", event)).toEqual([404, "その id の Hook は無い"])
    expect(await refusal(stopped, event)).toEqual([409, "Hook が止まっている。有効にしてから動かす"])
    expect(await refusal(id, 999)).toEqual([404, "id が 999 の Event は無い"])
    expect(await refusal(id, addEvent(db, { type: "test.other" }))).toEqual([409, "test.other は、この Hook の trigger に当たらない"])
    expect(await refusal(id, addEvent(db, { depth: 5 }))).toEqual([409, "Event の深さが 5 で、5 以上の Event では送らない"])
    expect(await refusal(id, event)).toEqual([409, "要求を組み立てられない: event.after.none の値が無い"])
    expect(statusOf(db)).toEqual({})
  })

  test("読んだ後に止まったら、行を作らない", async () => {
    const { db, exec } = migratedExecutor()
    const { id } = await created(exec, { enabled: true })
    const event = addEvent(db)
    const late = interrupted(exec, 2, () => updated(exec, id, { version: 1, enabled: false }))
    expect(await runHook(late, depsAt(NOW), id, event)).toMatchObject({ ok: false, status: 409 })
    expect(statusOf(db)).toEqual({})
  })
})

describe("retryExecution", () => {
  test.each(["failed", "cancelled", "expired"] as const)("%s の行を、同じ id と要求のまま pending に戻す", async (status) => {
    const { db, exec } = migratedExecutor()
    const { id } = await created(exec, { enabled: true })
    addExecution(db, "a", { hook: id, status, started: NOW - DAY, lease: 3 })
    expect(await retryExecution(exec, "a", NOW + 1, {})).toMatchObject({
      ok: true,
      execution: {
        id: "a", request: '{"path":"/x"}', status: "pending", attempts: 0, dueAt: NOW + 1, expiresAt: NOW + 1 + DAY, startedAt: null, finishedAt: null,
        responseStatus: null, responseExcerpt: null, errorCode: null, error: null, updatedAt: NOW + 1, createdAt: NOW,
      },
    })
    expect((db.query("SELECT lease_until FROM executions").get() as { lease_until: null }).lease_until).toBe(null)
  })

  test("429で止めている間は、その時刻まで待つ行にする", async () => {
    const { db, exec } = migratedExecutor()
    const { id } = await created(exec, { enabled: true })
    db.exec(`UPDATE hooks SET paused_until = ${NOW + 5}`)
    addExecution(db, "a", { hook: id, status: "failed" })
    expect(await retryExecution(exec, "a", NOW, {})).toMatchObject({ ok: true, execution: { dueAt: NOW + 5 } })
  })

  test("前の仕事の値を消し、作った版の定義に track があるときだけ、次に読む時刻を入れ直す", async () => {
    const { db, exec } = migratedExecutor()
    const { id: tracked } = await created(exec, { definition: definitionOf({}, { track: TRACK }), enabled: true })
    await updated(exec, tracked, { version: 1, definition: definitionOf() })
    const { id: plain } = await created(exec, { enabled: true })
    for (const [execution, hook] of [["a", tracked], ["b", plain]]) addExecution(db, execution, { hook, status: "failed" })
    db.exec("UPDATE executions SET run_id = 'r1', run_state = 'unknown', run_finished_at = 1, result = '{}', check_at = 7")
    for (const execution of ["a", "b"]) expect(await retryExecution(exec, execution, NOW + 1, {})).toMatchObject({ ok: true })
    const cleared = { run_id: null, run_state: null, run_finished_at: null, result: null }
    expect(db.query("SELECT id, check_at, run_id, run_state, run_finished_at, result FROM executions ORDER BY id").all()).toEqual([
      { id: "a", check_at: NOW + 1, ...cleared },
      { id: "b", check_at: null, ...cleared },
    ])
  })

  test("戻せないときは理由を返し、行を変えない", async () => {
    const { db, exec } = migratedExecutor()
    const { id } = await created(exec, { enabled: true })
    const { id: stopped } = await created(exec)
    for (const status of ["waiting", "pending", "sending", "sent", "skipped"] as const) addExecution(db, status, { hook: id, status })
    addExecution(db, "no-request", { hook: id, status: "failed", request: null })
    addExecution(db, "stopped", { hook: stopped, status: "cancelled" })
    addExecution(db, "deleted", { hook: "h_none", status: "cancelled" })
    const before = db.query("SELECT * FROM executions").all()
    const refusal = async (execution: string) => {
      const result = await retryExecution(exec, execution, NOW, {})
      return result.ok ? null : [result.status, result.error]
    }
    for (const status of ["waiting", "pending", "sending", "sent", "skipped"]) expect(await refusal(status)).toEqual([409, `${status} の実行は送り直せない。送り直せるのは failed、cancelled、expired`])
    expect(await refusal("no-request")).toEqual([409, "送る要求が無い。run で、同じ Event から作り直す"])
    expect(await refusal("stopped")).toEqual([409, "Hook が止まっている。有効にしてから動かす"])
    expect(await refusal("deleted")).toEqual([409, "Hook が消されている"])
    expect(await refusal("none")).toEqual([404, "その id の実行は無い"])
    expect(db.query("SELECT * FROM executions").all()).toEqual(before)
  })
})

// 終わった実行、待っている行、Event が溜まったデータで、流れた全部の文を見る（docs/design/phase-2-hooks.md の14.1）
describe.each([
  ["ANALYZE なし", false],
  ["ANALYZE あり", true],
])("行が溜まったときに流れる文（%s）", (_, analyze) => {
  const filled = async (size: number) => {
    const { db, exec } = migratedExecutor()
    const hook = await created(exec, { enabled: true })
    const busy = await created(exec, { enabled: true })
    const numbers = (count: number) => `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})`
    db.exec(`${numbers(size)} INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, after) SELECT 'test', 'test.thing.updated', 'old' || i, i, i, '{"title":"t"}' FROM n`)
    for (const status of ["waiting", "sent"])
      db.exec(`${numbers(size)} INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, created_at, updated_at)
        SELECT '${status}' || i, '${busy.id}', 1, i, 0, '${status}', 0, 3, ${NOW} + i, ${NOW + DAY}, i, i FROM n`)
    addExecution(db, "mine", { hook: hook.id, status: "failed" })
    if (analyze) db.exec("ANALYZE")
    const statements: Statement[] = []
    const seen: Executor = { batch: (s) => (statements.push(...s), exec.batch(s)) }
    const times: Record<string, number> = {}
    const timed = async (name: string, run: () => Promise<unknown>) => {
      const from = performance.now()
      await run()
      times[name] = performance.now() - from
    }
    await timed("run", () => runHook(seen, depsAt(NOW), hook.id, 5))
    await timed("retry", () => retryExecution(seen, "mine", NOW, {}))
    for (const filter of [{}, { status: "failed" as const }, { hookId: busy.id }, { hookId: busy.id, status: "failed" as const }]) await timed(`list ${Object.keys(filter)}`, () => readExecutions(seen, { limit: 50, ...filter }))
    await timed("stop", () => updated(seen, hook.id, { version: 1, enabled: false }))
    await timed("start", () => updated(seen, hook.id, { version: 1, enabled: true, definition: daily() }))
    await timed("create", () => created(seen))
    await timed("delete", () => deleteHook(seen, hook.id, NOW))
    return { db, statements, times }
  }

  test("executions と observation_events を SCAN しない。取り消しは、その Hook の動いている行だけを索引で引く", async () => {
    const { db, statements } = await filled(100_000)
    expect(statements.length).toBeGreaterThan(20)
    const planOf = (s: Statement) => {
      const statement = db.prepare(`EXPLAIN QUERY PLAN ${s.sql}`)
      const rows = statement.all(...s.params) as { detail: string }[]
      statement.finalize()
      return rows.map((r) => r.detail)
    }
    for (const s of statements) expect(planOf(s).filter((d) => /^SCAN (executions|observation_events)\b/.test(d))).toEqual([])
    const cancels = statements.filter((s) => s.sql.startsWith("UPDATE executions SET status = 'cancelled'"))
    expect(cancels.length).toBe(3)
    for (const s of cancels) expect(planOf(s)[0]).toStartWith("SEARCH executions USING INDEX executions_hook_active_idx (hook_id=?")
  }, 20_000)

  test("どの操作の時間も、行が50倍のときに10倍にならない", async () => {
    const fastest = async (size: number) => {
      const runs = [await filled(size), await filled(size), await filled(size)]
      return Object.keys(runs[0].times).map((name) => [name, Math.min(...runs.map((r) => r.times[name]))] as const)
    }
    const [large, small] = [await fastest(100_000), Object.fromEntries(await fastest(2_000))]
    for (const [name, ms] of large) expect([name, ms / small[name] < 10]).toEqual([name, true])
  }, 30_000)
})
