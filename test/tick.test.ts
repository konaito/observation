import type { Database } from "bun:sqlite"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as cronFile from "../crons/tick"
import type { Statement } from "../src/core/types"
import { POLL_REQUESTS_PER_TICK } from "../src/core/poll"
import { SENDS_PER_TICK } from "../src/core/hooks/send"
import { createHook, deleteHook, updateHook } from "../src/core/hooks/store"
import { CHECKS_PER_TICK } from "../src/core/hooks/track"
import type { HookDefinition, Track, HttpAction } from "../src/core/hooks/types"
import { ANSWER_WITHIN_MS } from "../src/core/interventions"
import { promptBytes } from "../src/core/judge"
import { JUDGMENTS_PER_TICK, LEDGER_KEPT_MS } from "../src/core/judgment"
import { JUDGMENT_INPUT_KEPT_MS } from "../src/core/retention"
import { AI_LIMITS } from "../src/judges/settings"
import type { HookEnv } from "../src/server/hook-env"
import { tick } from "../src/server/tick"
import { CATCH_UP_EVERY_MS } from "../src/sources/github/catch-up"
import { migratedDatabase, sqliteD1, sqliteExecutor } from "./helpers/sqlite"

const SECRET = "s3cr3t-value"
const TITLE = "ほかに見せない題"
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

const ENV = {
  HOOK_TARGETS: '{"notify":{"origin":"https://notify.example.com"}}',
  HOOK_SECRETS: JSON.stringify({ notify: { token: SECRET } }),
}
const watchesOf = (count: number) => JSON.stringify(Array.from({ length: count }, (_, i) => ({ id: `w${i}`, target: "notify", path: `/w${i}.json`, everyMinutes: 5 })))

const definitionOf = (over: Partial<HookDefinition> = {}): HookDefinition => ({
  name: "example",
  trigger: { event: "github.issue.created" },
  conditions: [],
  action: { type: "http", target: "notify", method: "POST", path: "/m", headers: { authorization: "Bearer {{secret.token}}" }, body: { text: "{{event.after.title}}" } },
  ...over,
})

const spies: { mockRestore: () => void }[] = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

/** 宛先と時計とログを偽物に替える */
function world(respond: (url: string) => Response = () => new Response("ok")) {
  const db = migratedDatabase()
  const now = Date.now()
  const clock = { now }
  const sent: { url: string; headers: Headers; body: string }[] = []
  const logs: string[] = []
  const fake = async (input: string, init: RequestInit) => {
    sent.push({ url: input, headers: new Headers(init.headers), body: String(init.body) })
    return respond(input)
  }
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation(fake as unknown as typeof fetch),
    spyOn(Date, "now").mockImplementation(() => clock.now),
    spyOn(console, "error").mockImplementation((line: string) => void logs.push(line)),
  )
  const { binding, batches } = sqliteD1(db)
  const env = (over: Partial<HookEnv> = {}): HookEnv => ({ DB: binding, ...ENV, ...over })
  return { db, clock, sent, logs, batches, binding, env }
}

async function addHook(db: Database, now: number, definition: HookDefinition, enabled = true): Promise<string> {
  const created = await createHook(sqliteExecutor(db), { definition, enabled, createdBy: null }, now)
  if (!created.ok) throw new Error(created.error)
  return created.hook.id
}

let keys = 0
function addEvent(db: Database, receivedAt: number, resource: string | null = null): number {
  return Number(
    db
      .prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at, after) VALUES ('github', 'github.issue.created', ?, ?, ?, ?, ?)")
      .run(`d${++keys}`, resource, receivedAt, receivedAt, JSON.stringify({ title: TITLE })).lastInsertRowid,
  )
}

const TRACK: Track = { id: "id", path: "/jobs/{{run.id}}", state: "state", states: { running: ["running"], needs_input: ["asking"], succeeded: ["done"], failed: ["failed"] }, question: "ask" }
const tracked = definitionOf({ name: "頼む", action: { ...(definitionOf().action as HttpAction), path: "/jobs", track: TRACK } })
const typesOf = (db: Database, source: string) => (db.query("SELECT type FROM observation_events WHERE source = ? ORDER BY id").all(source) as { type: string }[]).map((r) => r.type)

const tickJob = (db: Database) => db.query("SELECT updated_at, last_error FROM jobs WHERE name = 'tick'").get() as { updated_at: number; last_error: string | null } | null
const statuses = (db: Database) => (db.query("SELECT status FROM executions ORDER BY id").all() as { status: string }[]).map((r) => r.status)

/** 当てはまる batch だけを失敗させる D1 */
function failing(binding: D1Database, matches: (statements: Statement[]) => boolean, error: () => unknown): D1Database {
  return {
    prepare: (sql: string) => binding.prepare(sql),
    batch: async (statements: unknown[]) => {
      if (matches(statements as Statement[])) throw error()
      return binding.batch(statements as D1PreparedStatement[])
    },
  } as unknown as D1Database
}

// 段ごとに、最初の batch にだけある文
const STAGES: [name: string, sql: string][] = [
  ["catch-up", "FROM jobs WHERE name = ?"],
  ["schedule", "h.next_run_at <= ?"],
  ["poll", "FROM jobs WHERE name IN (SELECT value FROM json_each(?))"],
  ["track", "UPDATE executions SET check_at = ?2"],
  ["dispatch", "SELECT max(id) AS m FROM observation_events"],
  ["waiting", "e.status = 'waiting' AND e.due_at <= ?"],
  ["send", "RETURNING id, hook_id"],
  ["judge", "AND e.status <> 'waiting' LIMIT"],
]
const SQL_OF = Object.fromEntries(STAGES)
/** 送り終わり、読む時刻の来た実行 */
const addDueRun = (db: Database, id: string, hook: string, now: number, event = 0) =>
  db
    .prepare(
      "INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, request, created_at, updated_at, finished_at, check_at, run_id, run_state) VALUES (?1, ?2, 1, ?3, 0, 'sent', 1, 3, ?4, ?4, ?5, ?4, ?4, ?4, ?4, ?1, 'queued')",
    )
    .run(id, hook, event, now, '{"target":"notify","method":"POST","path":"/jobs","headers":{},"body":null,"acceptStatus":[]}')
const hasSql = (sql: string) => (statements: Statement[]) => statements.some((s) => s.sql.includes(sql))

const AI_ORIGIN = "https://ai.example.com"
const AI_KEY = "sk-ai-0123456789"
const AI_ENV = {
  AI_SETTINGS: JSON.stringify({ provider: "anthropic", model: "claude-haiku-5-5", baseUrl: AI_ORIGIN, price: { inputPerMTok: 0.1, outputPerMTok: 0.5 }, limits: AI_LIMITS }),
  AI_API_KEY: AI_KEY,
}
const aiAnswer = (match: boolean) =>
  Response.json({ id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [{ type: "text", text: JSON.stringify({ match, reason: "理由" }) }], stop_reason: "end_turn", usage: { input_tokens: 500, output_tokens: 40 } })
/** 判定を待つ実行と、その判定の行 */
function addJudging(db: Database, id: string, hook: string, now: number, createdAt = now) {
  const data = { "event.after.title": TITLE }
  db.prepare(
    "INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, created_at, updated_at) VALUES (?1, ?2, 1, 1, 0, 'waiting', 0, 3, ?3, ?3, ?4, ?4)",
  ).run(id, hook, now + DAY, createdAt)
  db.prepare("INSERT INTO judgments (execution_id, hook_id, hook_version, event_id, state, input, request, attempts, due_at, created_at, updated_at) VALUES (?1, ?2, 1, 1, 'queued', ?3, ?4, 0, ?5, ?5, ?5)").run(
    id,
    hook,
    JSON.stringify({ question: "急ぎか", data, untrusted: [], truncated: [], bytes: promptBytes(data), prompt: "v1" }),
    '{"target":"notify","method":"POST","path":"/m","headers":{},"body":null,"acceptStatus":[]}',
    createdAt,
  )
}
const judged = definitionOf({ name: "判定", conditions: [{ path: "judgment.match", op: "eq", value: true, judge: { question: "急ぎか", fields: ["event.after.title"] } }] })

test("Cron は毎分で、ファイルの既定の export が tick を呼ぶ", async () => {
  const { db, env, clock } = world()
  expect(cronFile.cron).toBe("* * * * *")
  await (cronFile.default as unknown as (controller: unknown, env: HookEnv) => Promise<void>)({}, env())
  expect(tickJob(db)).toEqual({ updated_at: clock.now, last_error: null })
})

test("targets と sources の両方が空なら、ほかの設定がどうであっても D1 を1回も呼ばない", async () => {
  world()
  const DB = new Proxy({}, { get: (_, key) => { throw new Error(`D1 の ${String(key)} を呼んだ`) } }) as D1Database
  for (const HOOK_TARGETS of [undefined, "", "{}"])
    for (const SOURCES of [undefined, "", "[]"]) await tick({ DB, HOOK_TARGETS, HOOK_SECRETS: "{", WATCHES: watchesOf(1), SOURCES, DEV_SOURCE_ORIGIN: "https://x.example.com" }, Date.now())
})

test("有効な Hook が無ければ、動いた印を書いて Polling だけを動かす", async () => {
  const { db, env, clock, sent, batches } = world(() => new Response("{}"))
  await addHook(db, clock.now, definitionOf(), false)
  await tick(env(), clock.now)
  expect([batches.length, tickJob(db), sent.length]).toEqual([1, { updated_at: clock.now, last_error: null }, 0])
  await tick(env({ WATCHES: watchesOf(1) }), clock.now + 1)
  expect([batches.length, tickJob(db)?.updated_at, sent.map((s) => s.url)]).toEqual([5, clock.now + 1, ["https://notify.example.com/w0.json"]])
  expect(db.query("SELECT name FROM jobs ORDER BY name").all()).toEqual([{ name: "poll:watch:w0" }, { name: "tick" }])
})

test("届いた Event を、次の1回の tick で、秘密の値を差し込んで送る。同じ Event は2回送らない", async () => {
  const { db, env, clock, sent } = world()
  const hook = await addHook(db, clock.now, definitionOf())
  const event = addEvent(db, clock.now)
  await tick(env(), clock.now)
  clock.now += MINUTE
  await tick(env(), clock.now)
  expect(sent.map((s) => [s.url, s.headers.get("authorization"), s.headers.get("idempotency-key"), s.body])).toEqual([
    ["https://notify.example.com/m", `Bearer ${SECRET}`, `${hook}:${event}`, JSON.stringify({ text: TITLE })],
  ])
  expect(statuses(db)).toEqual(["sent"])
})

test("時刻の Hook を、時刻が来た tick で送る", async () => {
  const { db, env, clock, sent } = world()
  await addHook(db, clock.now, definitionOf({ trigger: { schedule: { cron: "*/5 * * * *", timezone: "UTC" } }, action: { ...(definitionOf().action as HttpAction), body: "{{event.payload.scheduledAt}}" } }))
  const { next_run_at } = db.query("SELECT next_run_at FROM hooks").get() as { next_run_at: number }
  clock.now = next_run_at - 1
  await tick(env(), clock.now)
  expect(sent.length).toBe(0)
  clock.now = next_run_at
  await tick(env(), clock.now)
  expect(sent.map((s) => s.body)).toEqual([JSON.stringify(new Date(next_run_at).toISOString())])
})

describe("頼んだ仕事の結果（Phase 3）", () => {
  const job = (state: string) => Response.json({ id: "j1", state, ask: "どちら" }, { status: 200 })

  test("頼んだ仕事を次の tick から読み、終わった tick のうちに、結果の Event で次の Hook が動く", async () => {
    let state = "running"
    const { db, env, clock, sent } = world(() => job(state))
    await addHook(db, clock.now, tracked)
    await addHook(db, clock.now, definitionOf({ trigger: { event: "execution.succeeded" }, action: { ...(definitionOf().action as HttpAction), path: "/next", body: { job: "{{event.after.runId}}" } } }))
    addEvent(db, clock.now)
    const paths: string[][] = []
    for (const next of ["running", "running", "done", "done"]) {
      state = next
      const from = sent.length
      await tick(env(), clock.now)
      paths.push(sent.slice(from).map((s) => s.url.slice("https://notify.example.com".length)))
      clock.now += MINUTE
    }
    expect(paths).toEqual([["/jobs"], ["/jobs/j1"], ["/jobs/j1", "/next"], []])
    expect(sent.at(-1)?.body).toBe('{"job":"j1"}')
    expect(typesOf(db, "execution")).toEqual(["execution.succeeded"])
  })

  test("有効な Hook が1つも無くなった後も、止めた Hook と消した Hook の仕事を読み終え、介入の期限が切れる", async () => {
    let state = "running"
    const { db, env, clock, sent } = world(() => job(state))
    const exec = sqliteExecutor(db)
    const stopped = await addHook(db, clock.now, tracked)
    const deleted = await addHook(db, clock.now, { ...tracked, action: { ...(tracked.action as HttpAction), path: "/builds", track: { ...TRACK, path: "/builds/{{run.id}}" } } })
    addEvent(db, clock.now)
    await tick(env(), clock.now)
    expect((await updateHook(exec, stopped, { version: 1, enabled: false, createdBy: null }, clock.now)).ok).toBe(true)
    expect(await deleteHook(exec, deleted, clock.now)).toBe(true)
    expect(db.query("SELECT count(*) AS n FROM hooks WHERE enabled = 1").get()).toEqual({ n: 0 })
    clock.now += MINUTE
    await tick(env(), clock.now)
    state = "asking"
    clock.now += MINUTE
    await tick(env(), clock.now)
    expect(sent.slice(2).map((s) => s.url.slice("https://notify.example.com".length)).sort()).toEqual(["/builds/j1", "/builds/j1", "/jobs/j1", "/jobs/j1"])
    expect(typesOf(db, "execution")).toEqual(["execution.needs_input", "execution.needs_input"])
    clock.now += ANSWER_WITHIN_MS - 1
    await tick(env(), clock.now)
    expect(db.query("SELECT DISTINCT status FROM interventions").all()).toEqual([{ status: "pending" }])
    clock.now += 1
    await tick(env(), clock.now)
    expect(db.query("SELECT DISTINCT status FROM interventions").all()).toEqual([{ status: "expired" }])
    expect(typesOf(db, "intervention")).toEqual(["intervention.requested", "intervention.requested", "intervention.expired", "intervention.expired"])
    expect(tickJob(db)?.last_error).toBe(null)
  })

  test("targets を空にしたら、読む時刻の来た実行があっても D1 を呼ばず、読まない", async () => {
    const { db, env, clock, sent, batches } = world(() => job("done"))
    addDueRun(db, "j1", await addHook(db, clock.now, tracked), clock.now)
    await tick(env({ HOOK_TARGETS: "" }), clock.now)
    expect([batches.length, sent.length]).toEqual([0, 0])
  })

  test("track の無い Hook だけなら、D1 の batch は、印の1回と、変える前と同じ段の回数だけ", async () => {
    const { db, env, clock, batches } = world()
    await addHook(db, clock.now, definitionOf())
    addEvent(db, clock.now)
    const counts: number[] = []
    for (let i = 0; i < 3; i++) {
      const from = batches.length
      await tick(env(), clock.now)
      counts.push(batches.length - from)
      clock.now += MINUTE
    }
    expect(batches.some(hasSql(SQL_OF.track))).toBe(false)
    // 読み取りの段を足す前の版（main の 876f080）で数えた値
    expect(counts).toEqual([13, 10, 10])
  })
})

describe("段の失敗", () => {
  test.each(STAGES)("%s が例外を投げても、ほかの段は動き、ログと last_error に段の名前と理由を残す", async (name, sql) => {
    const { db, env, clock, binding, batches, logs } = world(() => new Response("{}"))
    addJudging(db, "judging", await addHook(db, clock.now, definitionOf()), clock.now)
    addDueRun(db, "due", await addHook(db, clock.now, tracked, false), clock.now)
    const DB = failing(binding, hasSql(sql), () => new Error(`D1_ERROR: 落ちた ${SECRET}`))
    await tick(env({ DB, WATCHES: watchesOf(1) }), clock.now)
    const ran = STAGES.filter(([, other]) => batches.some(hasSql(other))).map(([stage]) => stage)
    expect(ran).toEqual(STAGES.map(([stage]) => stage).filter((stage) => stage !== name))
    expect(logs).toEqual([`tick ${name}: D1_ERROR: 落ちた ***`])
    expect(tickJob(db)?.last_error).toBe(`${name}: D1_ERROR: 落ちた ***`)
    await tick(env({ WATCHES: watchesOf(1) }), clock.now)
    expect(tickJob(db)?.last_error).toBe(null)
  })

  test("実行環境の作る例外の文は、Event の中身を含むことがあるので出さない。投げた場所は残す", async () => {
    const { db, env, clock, binding, logs } = world()
    await addHook(db, clock.now, definitionOf())
    const errors = [new SyntaxError(`Unexpected token, "{"title":"${TITLE}\n    at ${TITLE}" is not valid JSON`), new TypeError(`Cannot create property 'x' on string '${TITLE}'`), TITLE]
    for (const error of errors) await tick(env({ DB: failing(binding, hasSql(SQL_OF.dispatch), () => error) }), clock.now)
    expect(logs.length).toBe(3)
    expect(logs[0]).toMatch(/^tick dispatch: SyntaxError at .*tick\.test\.ts/)
    expect(logs[1]).toMatch(/^tick dispatch: TypeError at .*tick\.test\.ts/)
    expect(logs[2]).toBe("tick dispatch: Error でない値が投げられた")
    expect(logs.join() + tickJob(db)?.last_error).not.toContain(TITLE)
  })

  test("同じ失敗が続く間と、続けて動いている間は、last_error を書き直さない", async () => {
    const { db, env, clock, binding, batches } = world()
    await addHook(db, clock.now, definitionOf())
    const DB = failing(binding, hasSql(SQL_OF.dispatch), () => new Error("落ちた"))
    const writes = async (d1: D1Database) => {
      const from = batches.length
      await tick(env({ DB: d1 }), clock.now)
      return batches.slice(from).filter(hasSql("last_error = excluded.last_error")).length
    }
    expect([await writes(DB), await writes(DB), await writes(binding), await writes(binding)]).toEqual([1, 0, 1, 0])
    expect(tickJob(db)?.last_error).toBe(null)
  })

  test("HOOK_SECRETS の形が違えば、理由を残して失敗する。値は出さない。直せば次の tick から動く", async () => {
    const { db, env, clock, sent } = world()
    await addHook(db, clock.now, definitionOf())
    addEvent(db, clock.now)
    for (const HOOK_SECRETS of [`{"notify":"${SECRET}"}`, `{"notify":{"token":"${SECRET}"`]) {
      await expect(tick(env({ HOOK_SECRETS }), clock.now)).rejects.toThrow(/^HOOK_SECRETS は /)
      expect(tickJob(db)).toMatchObject({ updated_at: clock.now, last_error: expect.stringMatching(/^HOOK_SECRETS は /) })
      expect(tickJob(db)?.last_error).not.toContain(SECRET)
    }
    await tick(env(), clock.now)
    expect([sent.length, tickJob(db)?.last_error]).toEqual([1, null])
  })
})

// 設計8.2の表の、どの段も最も多く読み書きする1回の tick。判定の段の数は docs/design/phase-5-ai.md の12章
test("1回の tick の batch は、全部の段が上限まで動き、失敗も書くときに46回で、外への要求も50回に収まる", async () => {
  const { db, env: envOf, clock, binding, sent, logs } = world((url) =>
    url.startsWith(AI_ORIGIN) ? aiAnswer(true) : url.includes("/w") ? new Response(`{"n":${Math.random()}}`) : url.includes("/jobs/") ? Response.json({ state: "asking", ask: "どちら" }) : new Response("ok"),
  )
  const env = (over: Partial<HookEnv> = {}) => envOf({ ...AI_ENV, ...over })
  const start = clock.now
  const needsAll = { conditions: [{ path: "event.payload.issue.number", op: "exists" }, { path: "resource.state", op: "exists" }, { path: "resource.detail.labels", op: "contains", value: "bug" }] satisfies HookDefinition["conditions"] }
  await addHook(db, start, definitionOf(needsAll))
  const payloadBody = { ...(definitionOf().action as HttpAction), body: "{{event.payload.issue.title}}" }
  const delayed = await addHook(db, start, definitionOf({ ...needsAll, trigger: { event: "github.issue.created", delayMinutes: 1 }, action: payloadBody }))
  await addHook(db, start, definitionOf({ trigger: { schedule: { cron: "*/5 * * * *", timezone: "UTC" } } }))
  const over = await addHook(db, start, definitionOf({ name: "上限", trigger: { event: "none" }, policy: { maxPerHour: 1 } }))
  const crashed = await addHook(db, start, definitionOf({ name: "落ちた", trigger: { event: "none" } }))
  await tick(env({ WATCHES: watchesOf(3) }), start)

  const addExecution = (id: string, hook: string, event: number, status: string, due: number, lease: number | null, started: number | null) =>
    db
      .prepare(
        "INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, lease_until, request, created_at, updated_at, started_at) VALUES (?, ?, 1, ?, 0, ?, 3, 3, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, hook, event, status, due, start + DAY, lease, '{"target":"notify","method":"POST","path":"/m","headers":{},"body":null,"acceptStatus":[]}', start, start, started)
  const detailed = (number: number) => {
    const key = `example/app#${number}`
    db.prepare("INSERT INTO resources (id, source, type, external_id, title, url, state, data, created_at, updated_at, observed_at) VALUES (?, 'github', 'issue', ?, 't', 'u', 'open', '{}', 1, 1, 1)").run(`github:${key}`, key)
    db.prepare("INSERT INTO item_meta (key, labels, assignees, body, updated_at) VALUES (?, '[\"bug\"]', '[]', NULL, 'x')").run(key)
    const id = addEvent(db, clock.now, `github:${key}`)
    db.prepare(
      "INSERT INTO events (delivery_id, event, account, received_at, payload, payload_bytes) SELECT dedup_key, 'issues', 'example', received_at, ?, 1 FROM observation_events WHERE id = ?",
    ).run(JSON.stringify({ issue: { number, title: TITLE } }), id)
    return id
  }
  const spare = await addHook(db, start, definitionOf({ name: "ほか", trigger: { event: "none" } }))
  for (let i = 0; i < 10; i++) addExecution(`wait${i}`, delayed, detailed(1000 + i), "waiting", start, null, null)
  const before = (db.query("SELECT max(id) AS m FROM observation_events").get() as { m: number }).m
  db.prepare("UPDATE jobs SET position = ? WHERE name = 'dispatch'").run(String(before))
  clock.now = start + CATCH_UP_EVERY_MS
  for (let i = 0; i < 50; i++) detailed(i + 1)
  addExecution("lost", crashed, 1, "sending", start, start, start - DAY)
  addExecution("started", over, 1, "sent", start, null, start)
  addExecution("held", over, 1, "pending", start, null, null)
  for (let i = 0; i < 4; i++) addExecution(`spare${i}`, spare, 1, "pending", start, null, null)
  const asks = await addHook(db, start, { ...tracked, trigger: { event: "none" } })
  for (let i = 0; i <= CHECKS_PER_TICK; i++) addDueRun(db, `run${i}`, asks, start, 1)
  db.prepare("INSERT INTO interventions (id, execution_id, kind, status, created_at, expires_at) VALUES ('run0:review', 'run0', 'review', 'pending', ?1, ?1)").run(start)
  db.exec(`UPDATE hooks SET next_run_at = ${start} WHERE next_run_at IS NOT NULL`)
  const judging = await addHook(db, start, { ...judged, trigger: { event: "none" } })
  for (let i = 0; i <= JUDGMENTS_PER_TICK; i++) addJudging(db, `judging${i}`, judging, start)

  let results = 0
  const ran: Statement[][] = []
  const sentBefore = sent.length
  // Polling の結果と、最後の送信の結果を書く batch が通らないとき
  const DB = failing(
    binding,
    (statements) => {
      ran.push(statements)
      return hasSql("UPDATE jobs SET position = ?")(statements) || (hasSql("response_excerpt = ?3")(statements) && ++results === SENDS_PER_TICK)
    },
    () => new Error("落ちた"),
  )
  await tick(env({ DB, WATCHES: watchesOf(3) }), clock.now)

  expect(sent.filter((s) => s.url.endsWith("/m")).length).toBe(SENDS_PER_TICK)
  const starts = [...STAGES.map(([name, sql]) => [name, ran.findIndex(hasSql(sql))] as const), ["失敗", ran.findIndex(hasSql("last_error = excluded.last_error"))] as const]
  const counts = starts.map(([name, at], i) => [name, (starts[i + 1]?.[1] ?? ran.length) - at])
  expect(Object.fromEntries([["印", starts[0][1]], ...counts])).toEqual({ 印: 1, "catch-up": 2, schedule: 2, poll: 8, track: 2, dispatch: 9, waiting: 5, send: 14, judge: 2, 失敗: 1 })
  expect(ran.length).toBe(46)
  expect(sent.filter((s) => s.url.startsWith(AI_ORIGIN)).length).toBe(JUDGMENTS_PER_TICK)
  expect(statuses(db).filter((status) => status === "waiting").length).toBeGreaterThan(0)
  expect(logs.join()).not.toContain(AI_KEY)

  expect(sent.filter((s) => s.url.includes("/jobs/")).length).toBe(CHECKS_PER_TICK)
  expect(typesOf(db, "execution").length).toBe(CHECKS_PER_TICK)
  expect(typesOf(db, "intervention").filter((t) => t === "intervention.expired").length).toBe(1)
  expect(sent.length - sentBefore).toBe(3 + CHECKS_PER_TICK + SENDS_PER_TICK + JUDGMENTS_PER_TICK)
  // Polling の上限は、1回の tick で Poller が宣言できる要求の数の合計
  expect(POLL_REQUESTS_PER_TICK + CHECKS_PER_TICK + SENDS_PER_TICK + JUDGMENTS_PER_TICK).toBe(48)
})

describe("AI の判定（Phase 5）", () => {
  test("Event の届いた tick で判定待ちを作り、次の tick で AI に聞き、true ならその次の tick で送る。鍵は AI にだけ送り、ログと D1 に残さない", async () => {
    const { db, env, clock, sent, logs } = world((url) => (url.startsWith(AI_ORIGIN) ? aiAnswer(true) : new Response("ok")))
    await addHook(db, clock.now, judged)
    addEvent(db, clock.now)
    const urls: string[][] = []
    for (let i = 0; i < 3; i++) {
      const from = sent.length
      await tick(env(AI_ENV), clock.now)
      urls.push(sent.slice(from).map((s) => new URL(s.url).origin + new URL(s.url).pathname))
      clock.now += MINUTE
    }
    expect(urls).toEqual([[], [`${AI_ORIGIN}/v1/messages`], ["https://notify.example.com/m"]])
    const ai = sent.find((s) => s.url.startsWith(AI_ORIGIN))
    expect(ai?.headers.get("authorization") ?? ai?.headers.get("x-api-key")).toContain(AI_KEY)
    expect(JSON.parse(ai?.body ?? "{}").messages[0].content).toContain(TITLE)
    expect(sent.filter((s) => !s.url.startsWith(AI_ORIGIN)).some((s) => JSON.stringify(Object.fromEntries(s.headers as unknown as Iterable<[string, string]>)).includes(AI_KEY))).toBe(false)
    expect(db.query("SELECT state, outcome, model FROM judgments").all()).toEqual([{ state: "done", outcome: "yes", model: "claude-haiku-5-5" }])
    const everything = (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(({ name }) => JSON.stringify(db.query(`SELECT * FROM "${name}"`).all()))
    expect(everything.join() + logs.join()).not.toContain(AI_KEY)
  })

  test("唯一の Hook を止めた次の tick で、判定待ちを AI に聞かずに cancelled で閉じ、送る要求を消す", async () => {
    const { db, env, clock, sent } = world((url) => (url.startsWith(AI_ORIGIN) ? aiAnswer(true) : new Response("ok")))
    const hook = await addHook(db, clock.now, judged)
    addEvent(db, clock.now)
    await tick(env(AI_ENV), clock.now)
    expect(db.query("SELECT state FROM judgments").all()).toEqual([{ state: "queued" }])
    expect(await updateHook(sqliteExecutor(db), hook, { version: 1, enabled: false, createdBy: null }, clock.now)).toMatchObject({ ok: true })
    clock.now += MINUTE
    await tick(env(AI_ENV), clock.now)
    expect(db.query("SELECT state, outcome, request, cost_nusd FROM judgments").all()).toEqual([{ state: "done", outcome: "cancelled", request: null, cost_nusd: null }])
    expect(statuses(db)).toEqual(["cancelled"])
    expect(sent.filter((s) => s.url.startsWith(AI_ORIGIN))).toEqual([])
  })

  test("判定の記録の input と reason は30日で消える。AI の設定を外した導入先でも、30日と1時間を過ぎた次の tick で消し、その後の tick では判定の段は何も読まない", async () => {
    const { db, env, clock, batches } = world()
    const hook = await addHook(db, clock.now, definitionOf())
    addJudging(db, "old", hook, clock.now, clock.now - JUDGMENT_INPUT_KEPT_MS - 60 * MINUTE - 1)
    db.exec("UPDATE judgments SET state = 'done', outcome = 'no', reason = '理由', finished_at = created_at")
    db.exec("UPDATE executions SET status = 'skipped', error_code = 'judged_no'")
    await tick(env(), clock.now)
    expect(db.query("SELECT input, reason, outcome FROM judgments").all()).toEqual([{ input: null, reason: null, outcome: "no" }])
    const from = batches.length
    await tick(env(), clock.now + MINUTE)
    expect(batches.slice(from).some(hasSql(SQL_OF.judge))).toBe(false)
  })

  test("AI の判定を使わなくなった導入先でも、35日を過ぎた台帳の行を消し、その後の tick では判定の段は何も読まない", async () => {
    const { db, env, clock, batches } = world()
    await addHook(db, clock.now, definitionOf())
    db.run("INSERT INTO ai_calls (id, hook_id, at, cost_nusd, state) VALUES ('old', 'h_gone', ?, 1, 'done')", [clock.now - LEDGER_KEPT_MS - 60 * MINUTE - 1])
    await tick(env(), clock.now)
    expect(db.query("SELECT id FROM ai_calls").all()).toEqual([])
    const from = batches.length
    await tick(env(), clock.now + MINUTE)
    expect(batches.slice(from).some(hasSql(SQL_OF.judge))).toBe(false)
  })
})
