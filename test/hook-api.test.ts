import type { Database } from "bun:sqlite"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Hono, type Handler } from "hono"
import * as execution from "../routes/api/executions/[id]"
import * as executionRetry from "../routes/api/executions/[id]/retry"
import * as executions from "../routes/api/executions/index"
import * as hook from "../routes/api/hooks/[id]"
import * as hookRun from "../routes/api/hooks/[id]/run"
import * as hookTest from "../routes/api/hooks/[id]/test"
import * as hooks from "../routes/api/hooks/index"
import type { HookDefinition } from "../src/core/hooks/types"
import { JUDGE_UNCONFIGURED } from "../src/server/hook-api"
import { AI_LIMITS } from "../src/judges/settings"
import { migratedDatabase, sqliteD1 } from "./helpers/sqlite"

const SECRET = "s3cr3t-value"
const definition: HookDefinition = {
  name: "example",
  trigger: { event: "test.thing.updated" },
  conditions: [{ path: "event.after.title", op: "eq", value: "合う" }],
  action: { type: "http", target: "notify", method: "POST", path: "/messages", headers: { authorization: "Bearer {{secret.token}}" }, body: { text: "{{event.after.title}}" } },
}

const ROUTES = {
  "/api/hooks": hooks,
  "/api/hooks/:id": hook,
  "/api/hooks/:id/test": hookTest,
  "/api/hooks/:id/run": hookRun,
  "/api/executions": executions,
  "/api/executions/:id": execution,
  "/api/executions/:id/retry": executionRetry,
}

function api(env: Record<string, string> = {}) {
  const db = migratedDatabase()
  const { binding, batches } = sqliteD1(db)
  const app = new Hono()
  app.use(async (c, next) => {
    c.set("caller" as never, { kind: "person", id: "someone@example.com", source: "manual" } as never)
    await next()
  })
  for (const [path, handlers] of Object.entries(ROUTES)) for (const [method, handler] of Object.entries(handlers)) app.on(method, path, handler as unknown as Handler)
  const bindings = { DB: binding, HOOK_TARGETS: '{"notify":{"origin":"https://notify.example.com"}}', HOOK_SECRETS: JSON.stringify({ notify: { token: SECRET } }), ACCESS_EVENT_CLIENTS: "a.access=test", ...env }
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await app.request(`/api${path}`, { method, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }, bindings)
    const text = await response.text()
    expect(text).not.toContain(SECRET)
    return { status: response.status, body: JSON.parse(text) as any }
  }
  return { db, batches, call }
}

function addEvent(db: Database, title = "合う"): number {
  return Number(
    db.prepare("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, after) VALUES ('test', 'test.thing.updated', ?, 0, ?, ?)").run(crypto.randomUUID(), Date.now(), JSON.stringify({ title })).lastInsertRowid,
  )
}

const rowCounts = (db: Database) => ["hooks", "hook_versions", "executions", "jobs"].map((t) => (db.query(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n)

test("作る、試す、有効にする、動かす、実行を読む、送り直す、止める、消すまで", async () => {
  const { db, call } = api()
  const event = addEvent(db)
  const made = await call("POST", "/hooks", { definition })
  expect(made).toMatchObject({ status: 201, body: { hook: { version: 1, enabled: false, definition, afterEventId: event, nextRunAt: null, stoppedAt: null } } })
  expect(new Date(made.body.hook.activeSince).toISOString()).toBe(made.body.hook.activeSince)
  const { id } = made.body.hook

  const before = rowCounts(db)
  const tried = await call("POST", `/hooks/${id}/test`)
  expect(tried).toMatchObject({
    status: 200,
    body: { results: [{ eventId: event, evaluation: { matched: true }, error: null, request: { target: "notify", path: "/messages", headers: { authorization: "Bearer {{secret.token}}" }, body: { text: "合う" } } }] },
  })
  expect(rowCounts(db)).toEqual(before)

  expect(await call("PATCH", `/hooks/${id}`, { version: 1, enabled: true })).toMatchObject({ status: 200, body: { hook: { version: 1, enabled: true } } })
  const run = await call("POST", `/hooks/${id}/run`, { eventId: event })
  expect(run).toMatchObject({ status: 201, body: { execution: { hookId: id, eventId: event, status: "pending", request: { headers: { authorization: "Bearer {{secret.token}}" } }, startedAt: null } } })
  const execution = run.body.execution
  for (const path of [execution.id, encodeURIComponent(execution.id)]) expect(await call("GET", `/executions/${path}`)).toEqual({ status: 200, body: { execution } })
  const { request, responseExcerpt, ...summary } = execution
  expect(await call("GET", `/executions?hook=${id}&status=pending&limit=1`)).toEqual({ status: 200, body: { executions: [summary] } })

  expect(await call("PATCH", `/hooks/${id}`, { version: 1, enabled: false })).toMatchObject({ status: 200, body: { hook: { enabled: false } } })
  expect((await call("POST", `/executions/${execution.id}/retry`)).status).toBe(409)
  await call("PATCH", `/hooks/${id}`, { version: 1, enabled: true, definition: { ...definition, name: "直した" } })
  expect(await call("POST", `/executions/${execution.id}/retry`)).toMatchObject({ status: 200, body: { execution: { id: execution.id, status: "pending", attempts: 0 } } })
  expect(await call("GET", `/hooks/${id}`)).toMatchObject({ status: 200, body: { hook: { version: 2 }, versions: [{ version: 2, createdBy: "someone@example.com" }, { version: 1, createdBy: "someone@example.com" }] } })
  expect(await call("DELETE", `/hooks/${id}`)).toEqual({ status: 200, body: { ok: true } })
  expect(await call("GET", "/hooks")).toEqual({ status: 200, body: { hooks: [], tick: null, polls: [] } })
})

test("一覧に、毎分の処理と Polling の状態を入れる", async () => {
  const { db, call } = api()
  db.exec("INSERT INTO jobs (name, position, next_at, failures, last_error, updated_at, last_success_at) VALUES ('tick', NULL, NULL, 0, 'dispatch: だめ', 1000, 500), ('poll:watch:status', '{}', 2000, 1, '500', 1000, NULL), ('dispatch', '3', NULL, 0, NULL, 0, NULL)")
  expect((await call("GET", "/hooks")).body).toEqual({
    hooks: [],
    tick: { lastRunAt: "1970-01-01T00:00:01.000Z", lastCompletedAt: "1970-01-01T00:00:00.500Z", lastError: "dispatch: だめ" },
    polls: [{ name: "watch:status", nextAt: "1970-01-01T00:00:02.000Z", failures: 1, lastError: "500", updatedAt: "1970-01-01T00:00:01.000Z" }],
  })
})

describe("止めたときに取り消した実行の数（#85）", () => {
  const statusOf = (db: Database, hookId: string) => db.query("SELECT status FROM executions WHERE hook_id = ? ORDER BY id").all(hookId).map((r) => (r as { status: string }).status)
  const enabledHook = async (call: ReturnType<typeof api>["call"]) => (await call("POST", "/hooks", { definition, enabled: true })).body.hook.id as string

  test("送る前の実行が2件ある Hook を止めると、応答の数が2で、2件が cancelled になる", async () => {
    const { db, call } = api()
    const id = await enabledHook(call)
    const event = addEvent(db)
    for (let i = 0; i < 2; i += 1) expect((await call("POST", `/hooks/${id}/run`, { eventId: event })).status).toBe(201)
    expect(statusOf(db, id)).toEqual(["pending", "pending"])
    const stopped = await call("PATCH", `/hooks/${id}`, { version: 1, enabled: false })
    expect(stopped).toMatchObject({ status: 200, body: { hook: { enabled: false }, cancelled: 2 } })
    expect(statusOf(db, id)).toEqual(["cancelled", "cancelled"])
  })

  test("送っている途中の実行は数えない。止めない変更と、有効にするときは0", async () => {
    const { db, call } = api()
    const id = await enabledHook(call)
    const event = addEvent(db)
    await call("POST", `/hooks/${id}/run`, { eventId: event })
    db.prepare("UPDATE executions SET status = 'sending', lease_until = ? WHERE hook_id = ?").run(Date.now() + 60_000, id)
    expect((await call("PATCH", `/hooks/${id}`, { version: 1, definition: { ...definition, name: "直した" } })).body.cancelled).toBe(0)
    expect((await call("PATCH", `/hooks/${id}`, { version: 2, enabled: false })).body.cancelled).toBe(0)
    expect((await call("PATCH", `/hooks/${id}`, { version: 2, enabled: true })).body.cancelled).toBe(0)
    expect(statusOf(db, id)).toEqual(["sending"])
  })
})

test("版の違う PATCH は409で、いまの版を返す", async () => {
  const { call } = api()
  const { id } = (await call("POST", "/hooks", { definition })).body.hook
  await call("PATCH", `/hooks/${id}`, { version: 1, definition: { ...definition, name: "先" } })
  const late = await call("PATCH", `/hooks/${id}`, { version: 1, definition: { ...definition, name: "後" }, enabled: true })
  expect(late).toEqual({ status: 409, body: { error: "版が違う。いまの版は 2。読み直してから変える" } })
  expect((await call("GET", `/hooks/${id}`)).body.hook).toMatchObject({ version: 2, enabled: false, definition: { name: "先" } })
})

describe("形の違う要求", () => {
  test("400で、誤りの全部を、本文の中の場所と一緒に返す。何も書かない", async () => {
    const { db, call } = api()
    const { id } = (await call("POST", "/hooks", { definition })).body.hook
    const before = rowCounts(db)
    const paths = async (method: string, path: string, body?: unknown) => {
      const reply = await call(method, path, body)
      expect([reply.status, typeof reply.body.error]).toEqual([400, "string"])
      return (reply.body.details as { path: string; message: string }[] | undefined)?.map((d) => d.path) ?? null
    }
    const broken = { ...definition, extra: 1, action: { ...definition.action, target: "nowhere" } }
    expect(await paths("POST", "/hooks", { definition: broken, enable: true, enabled: "yes" })).toEqual(["enable", "enabled", "definition.extra", "definition.action.target"])
    expect(await paths("POST", "/hooks", {})).toEqual(["definition"])
    for (const body of [null, [], "1"]) expect((await paths("POST", "/hooks", body === "1" ? "1" : JSON.stringify(body)))?.[0]).toBe("")
    expect(await paths("POST", "/hooks", "{")).toBe(null)
    expect(await paths("PATCH", `/hooks/${id}`, { version: 1, enable: false })).toEqual(["enable"])
    expect(await paths("PATCH", `/hooks/${id}`, { version: 1 })).toEqual([""])
    expect(await paths("PATCH", `/hooks/${id}`, { enabled: true })).toEqual(["version"])
    expect(await paths("PATCH", `/hooks/${id}`, { version: "1", definition: null })).toEqual(["version", "definition"])
    expect(await paths("PATCH", `/hooks/${id}`, "null")).toEqual([""])
    expect(await paths("POST", `/hooks/${id}/test`, { eventId: "1" })).toEqual(["eventId"])
    expect(await paths("POST", `/hooks/${id}/run`)).toEqual(["eventId"])
    for (const limit of ["0", "201", "1.5", "x", ""]) expect(await paths("GET", `/executions?limit=${limit}&status=done`)).toEqual(["limit", "status"])
    expect(rowCounts(db)).toEqual(before)
  })

  test("無い id は404", async () => {
    const { db, call } = api()
    const { id } = (await call("POST", "/hooks", { definition })).body.hook
    addEvent(db)
    const calls: [string, string, unknown?][] = [
      ["GET", "/hooks/h_none"],
      ["PATCH", "/hooks/h_none", { version: 1, enabled: true }],
      ["DELETE", "/hooks/h_none"],
      ["POST", "/hooks/h_none/test"],
      ["POST", "/hooks/h_none/run", { eventId: 1 }],
      ["POST", `/hooks/${id}/test`, { eventId: 999 }],
      ["GET", "/executions/none"],
      ["POST", "/executions/none/retry"],
    ]
    for (const [method, path, body] of calls) expect([method, path, (await call(method, path, body)).status]).toEqual([method, path, 404])
  })
})

test("宛先が1つも無ければ、Hook を作れない", async () => {
  const { call } = api({ HOOK_TARGETS: "" })
  expect(await call("POST", "/hooks", { definition })).toMatchObject({ status: 400, body: { details: [{ path: "definition.action.target" }] } })
})

test("HOOK_SECRETS の形が違っても、Hook を読んで止められる", async () => {
  const { call } = api({ HOOK_SECRETS: `{"notify":"${SECRET}"}` })
  const { id } = (await call("POST", "/hooks", { definition, enabled: true })).body.hook
  expect((await call("PATCH", `/hooks/${id}`, { version: 1, enabled: false })).body.hook.enabled).toBe(false)
})

test("試すときも明示して動かすときも、設定の sources と eventClients の決まりを使う", async () => {
  const source = { id: "mail", kind: "gmail", credential: "default", labels: ["INBOX"], everyMinutes: 5, retentionDays: 90, expose: [] as string[] }
  const make = async (expose: string[]) => {
    const { db, call } = api({ SOURCES: JSON.stringify([{ ...source, expose }]) })
    const { lastInsertRowid } = db
      .prepare("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, payload) VALUES ('mail', 'gmail.thread.received', 'm1', 0, ?, ?)")
      .run(Date.now(), JSON.stringify({ messageId: "m1", subject: "ひみつの件名" }))
    const { id } = (await call("POST", "/hooks", { definition: { ...definition, trigger: { event: "gmail.thread.received" }, conditions: [], action: { ...definition.action, body: { text: "{{event.payload.subject}}" } } }, enabled: true })).body.hook
    const eventId = Number(lastInsertRowid)
    return { tried: (await call("POST", `/hooks/${id}/test`, { eventId })).body.results[0], ran: await call("POST", `/hooks/${id}/run`, { eventId }) }
  }
  const reason = "event.payload.subject は、source mail の決まりで出さない。出すなら、設定の sources の expose に書く"
  const hidden = await make([])
  expect([hidden.tried.request, hidden.tried.error]).toEqual([null, reason])
  expect(hidden.ran).toEqual({ status: 409, body: { error: `要求を組み立てられない: ${reason}` } })
  const shown = await make(["event.payload.subject"])
  expect(shown.tried.request).toMatchObject({ body: { text: "ひみつの件名" }, untrusted: ["/text"] })
  expect(shown.ran).toMatchObject({ status: 201, body: { execution: { request: { untrusted: ["/text"] } } } })
})

describe("AI の判定（Phase 5）", () => {
  const AI_ORIGIN = "https://ai.example.com"
  const AI_KEY = "sk-ai-0123456789"
  const AI_ENV = {
    AI_SETTINGS: JSON.stringify({ provider: "anthropic", model: "claude-haiku-5-5", baseUrl: AI_ORIGIN, price: { inputPerMTok: 0.1, outputPerMTok: 0.5 }, limits: AI_LIMITS }),
    AI_API_KEY: AI_KEY,
  }
  const judged: HookDefinition = { ...definition, conditions: [...definition.conditions, { path: "judgment.match", op: "eq", value: true, judge: { question: "急ぎか", fields: ["event.after.title"] } }] }
  const spies: { mockRestore: () => void }[] = []
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore()
  })
  function fakeAi(match: boolean) {
    const asked: string[] = []
    spies.push(
      spyOn(globalThis, "fetch").mockImplementation((async (input: string, init: RequestInit) => {
        asked.push(String(init.body))
        if (!input.startsWith(AI_ORIGIN)) throw new Error(`AI のほかに送った: ${input}`)
        return Response.json({ id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: JSON.stringify({ match, reason: "急いでいる" }) }], stop_reason: "end_turn", usage: { input_tokens: 500, output_tokens: 40 } })
      }) as unknown as typeof fetch),
    )
    return asked
  }
  const counts = (db: Database) => ["hooks", "executions", "judgments", "ai_calls"].map((t) => (db.query(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n)

  test("設定の ai か鍵の無い導入先では、判定の条件のある定義を、作るときも変えるときも400で断り、何も書かない", async () => {
    for (const env of [{}, { AI_SETTINGS: AI_ENV.AI_SETTINGS }, { AI_API_KEY: AI_KEY }] as Record<string, string>[]) {
      const { db, call } = api(env)
      const problem = { status: 400, body: { details: [{ path: "definition.conditions.1.judge", message: JUDGE_UNCONFIGURED }] } }
      expect(await call("POST", "/hooks", { definition: judged })).toMatchObject(problem)
      const { id } = (await call("POST", "/hooks", { definition })).body.hook
      expect(await call("PATCH", `/hooks/${id}`, { version: 1, definition: judged })).toMatchObject(problem)
      expect(counts(db)).toEqual([1, 0, 0, 0])
    }
  })

  test("/test は既定で AI を呼ばずに未判定を返し、judge: true なら当たった最初の1件で1回だけ呼ぶ。実行と判定の行は書かない", async () => {
    const asked = fakeAi(true)
    const { db, call } = api(AI_ENV)
    addEvent(db, "合わない")
    const event = addEvent(db)
    const { id } = (await call("POST", "/hooks", { definition: judged })).body.hook
    const tried = await call("POST", `/hooks/${id}/test`)
    expect(tried.body.results.map((r: { eventId: number; judgment: unknown }) => [r.eventId, r.judgment])).toEqual([
      [event, { state: "unjudged" }],
      [event - 1, { state: "unjudged" }],
    ])
    expect(asked).toEqual([])
    const judgedOnce = await call("POST", `/hooks/${id}/test`, { judge: true })
    expect(judgedOnce.body.results[0]).toMatchObject({ eventId: event, evaluation: { matched: true }, judgment: { state: "judged", outcome: "yes", reason: "急いでいる", error: null, costUsd: (500 * 0.1 + 40 * 0.5) / 1e6 } })
    expect(judgedOnce.body.results[1].judgment).toEqual({ state: "unjudged" })
    expect(asked).toHaveLength(1)
    expect(counts(db)).toEqual([1, 0, 0, 1])
    expect(await call("POST", `/hooks/${id}/test`, { judge: "yes" })).toMatchObject({ status: 400, body: { details: [{ path: "judge" }] } })
  })

  test("実行の1件は、判定の条件のある Hook の実行にだけ judgment と、外の人の書いた値の印を足す。日時は ISO の文字列", async () => {
    fakeAi(true)
    const { db, call } = api(AI_ENV)
    const event = addEvent(db)
    const { id } = (await call("POST", "/hooks", { definition: judged, enabled: true })).body.hook
    const executionId = `${id}:${event}`
    const data = { "event.after.title": "合う" }
    db.prepare(
      "INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, error_code, created_at, updated_at, finished_at) VALUES (?1, ?2, 1, ?3, 0, 'skipped', 0, 3, 0, 0, 'judged_no', 0, 0, 0)",
    ).run(executionId, id, event)
    db.prepare(
      "INSERT INTO judgments (execution_id, hook_id, hook_version, event_id, state, outcome, input, reason, model, attempts, cost_nusd, due_at, created_at, updated_at, finished_at) VALUES (?1, ?2, 1, ?3, 'done', 'no', ?4, '急いでいない', 'claude-haiku-5-5', 1, 70000, 0, 0, 0, 1000)",
    ).run(executionId, id, event, JSON.stringify({ question: "急ぎか", data, untrusted: [], truncated: [], bytes: 30, prompt: "v1" }))
    const read = await call("GET", `/executions/${encodeURIComponent(executionId)}`)
    expect(read.body.execution).toMatchObject({
      status: "skipped",
      errorCode: "judged_no",
      judgment: { outcome: "no", reason: "急いでいない", question: "急ぎか", fields: ["event.after.title"], input: { data, untrusted: [], truncated: [] }, model: "claude-haiku-5-5", attempts: 1, costUsd: 0.00007, decidedAt: "1970-01-01T00:00:01.000Z" },
      untrusted: ["judgment.reason", "judgment.input.data"],
    })
    const plain = (await call("POST", "/hooks", { definition, enabled: true })).body.hook
    const ran = await call("POST", `/hooks/${plain.id}/run`, { eventId: event })
    const again = await call("GET", `/executions/${encodeURIComponent(ran.body.execution.id)}`)
    expect(Object.keys(again.body.execution)).not.toContain("judgment")
    expect(Object.keys(again.body.execution)).not.toContain("untrusted")
  })
})
