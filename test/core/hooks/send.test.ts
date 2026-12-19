import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { dispatch } from "../../../src/core/hooks/dispatch"
import {
  deliver,
  EXCERPT_CHARS,
  HOURLY_TOTAL,
  LEASE_MS,
  RESPONSE_READ_BYTES,
  RELEASE_PER_TICK,
  RETRY_DELAYS_MS,
  SENDS_PER_TICK,
  sendDue,
  START_WITHIN_MS,
} from "../../../src/core/hooks/send"
import { masker } from "../../../src/core/hooks/template"
import type { HookDefinition, HookDeps, PreparedRequest } from "../../../src/core/hooks/types"
import type { Executor, Json, Statement } from "../../../src/core/types"
import { showAll } from "../../helpers/boundaries"
import { migratedDatabase, migratedExecutor, sqliteExecutor } from "../../helpers/sqlite"

const NOW = Date.parse("2026-12-17T00:00:00Z")
const SECOND = 1000
const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000
const SECRET = "tok-S3CRET-0123456789"
const OTHER_SECRET = "other\"S3CRET/value"
const ORIGIN = "https://notify.example.com"

type Clock = { t: number }
type Call = { url: string; method: string; headers: Record<string, string>; body: string | undefined; redirect: string | undefined }
type Respond = (call: Call, n: number) => Response | Promise<Response>

function fakeFetch(respond: Respond = () => new Response("ok")): { fetch: HookDeps["fetch"]; calls: Call[] } {
  const calls: Call[] = []
  const fetch: HookDeps["fetch"] = async (input, init) => {
    const call: Call = {
      url: input,
      method: init.method ?? "GET",
      headers: Object.fromEntries([...(new Headers(init.headers) as unknown as Iterable<[string, string]>)]),
      body: typeof init.body === "string" ? init.body : undefined,
      redirect: init.redirect,
    }
    calls.push(call)
    return respond(call, calls.length)
  }
  return { fetch, calls }
}

function depsOf(clock: Clock, fetch: HookDeps["fetch"], over: Partial<HookDeps> = {}): HookDeps & { lines: string[] } {
  const lines: string[] = []
  return {
    targets: { notify: { origin: ORIGIN }, other: { origin: "https://other.example.com" } },
    secrets: { notify: { token: SECRET }, other: { token: OTHER_SECRET } },
    readers: {},
    boundaries: showAll(["test", "hook"]),
    fetch,
    now: () => clock.t,
    log: (line) => lines.push(line),
    lines,
    ...over,
  }
}

type HookRow = { id?: string; enabled?: number; failures?: number; paused?: number | null; reason?: string | null; stoppedAt?: number | null; maxPerHour?: number; name?: string }

function addHook(db: Database, { id = "h_1", enabled = 1, failures = 0, paused = null, reason = null, stoppedAt = null, maxPerHour, name = "example" }: HookRow = {}): void {
  db.prepare(
    "INSERT INTO hooks (id, version, enabled, after_event_id, active_since, consecutive_failures, paused_until, stopped_reason, stopped_at, created_at, updated_at) VALUES (?, 2, ?, 0, 0, ?, ?, ?, ?, 0, 0)",
  ).run(id, enabled, failures, paused, reason, stoppedAt)
  const definition = { name, trigger: { event: "test.thing.updated" }, conditions: [], action: { type: "http", target: "notify", method: "POST", path: "/messages" }, ...(maxPerHour ? { policy: { maxPerHour } } : {}) }
  db.prepare("INSERT INTO hook_versions (hook_id, version, definition, created_at) VALUES (?, 2, ?, 0)").run(id, JSON.stringify(definition))
}

const requestOf = (over: Partial<PreparedRequest> = {}): string =>
  JSON.stringify({ target: "notify", method: "POST", path: "/messages", headers: { authorization: "Bearer {{secret.token}}" }, body: { text: "題" }, acceptStatus: [], ...over })

type ExecutionRow = {
  id: string
  hook?: string
  status?: string
  attempts?: number
  max?: number
  due?: number
  expires?: number
  lease?: number | null
  started?: number | null
  request?: string | null
  errorCode?: string | null
  error?: string | null
  event?: number
}

let events = 0
function addExecution(db: Database, { id, hook = "h_1", status = "pending", attempts = 0, max = 3, due = NOW, expires = NOW + DAY, lease = null, started = null, request = requestOf(), errorCode = null, error = null, event = ++events }: ExecutionRow): void {
  db.prepare(
    "INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, lease_until, request, error_code, error, created_at, updated_at, started_at) VALUES (?, ?, 2, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)",
  ).run(id, hook, event, status, attempts, max, due, expires, lease, request, errorCode, error, started)
}

type Row = Record<string, unknown>
const rowOf = (db: Database, id: string) => db.query("SELECT * FROM executions WHERE id = ?").get(id) as Row
const hookOf = (db: Database, id = "h_1") =>
  db.query("SELECT enabled, consecutive_failures AS failures, paused_until AS paused, stopped_reason AS reason, stopped_at AS stoppedAt FROM hooks WHERE id = ?").get(id) as Row
const stoppedEvents = (db: Database) => db.query("SELECT * FROM observation_events WHERE source = 'hook' ORDER BY id").all() as Row[]
const statusesOf = (db: Database) => Object.fromEntries((db.query("SELECT id, status FROM executions ORDER BY id").all() as { id: string; status: string }[]).map((r) => [r.id, r.status]))
const snapshot = (db: Database) => JSON.stringify([db.query("SELECT * FROM executions ORDER BY id").all(), db.query("SELECT * FROM hooks ORDER BY id").all(), stoppedEvents(db)])

function counting(inner: Executor): { exec: Executor; batches: Statement[][] } {
  const batches: Statement[][] = []
  return { batches, exec: { batch: (statements) => (batches.push(statements), inner.batch(statements)) } }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !condition(); i++) await new Promise((r) => setTimeout(r, 0))
  if (!condition()) throw new Error("待った条件にならなかった")
}

const reply = (status: number, headers: Record<string, string> = {}, body = "") => () => new Response(status === 204 || status === 304 ? null : body, { status, headers })

async function sendOnce(o: { respond?: Respond; rows?: ExecutionRow[]; hooks?: HookRow[]; clock?: Clock; over?: Partial<HookDeps> } = {}) {
  const { db, exec } = migratedExecutor()
  for (const hook of o.hooks ?? [{}]) addHook(db, hook)
  for (const row of o.rows ?? [{ id: "h_1:1" }]) addExecution(db, row)
  const clock = o.clock ?? { t: NOW }
  const { fetch, calls } = fakeFetch(o.respond)
  const deps = depsOf(clock, fetch, o.over)
  await sendDue(exec, deps)
  return { db, exec, deps, calls, clock }
}

describe("7.1の表", () => {
  test("2xx は sent。応答の状態と先頭を残し、連続の失敗を0に戻す", async () => {
    const { db, calls } = await sendOnce({ hooks: [{ failures: 2 }], respond: reply(202, {}, "受け付けた") })
    expect(calls.length).toBe(1)
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "sent", attempts: 1, response_status: 202, response_excerpt: "受け付けた", error_code: null, error: null, lease_until: null, started_at: NOW, finished_at: NOW, updated_at: NOW })
    expect(hookOf(db)).toMatchObject({ enabled: 1, failures: 0 })
  })

  test("acceptStatus にある 409 は sent。無ければ rejected で1回で failed", async () => {
    const accepted = await sendOnce({ rows: [{ id: "h_1:1", request: requestOf({ acceptStatus: [409] }) }], respond: reply(409) })
    expect(rowOf(accepted.db, "h_1:1")).toMatchObject({ status: "sent", response_status: 409 })
    const refused = await sendOnce({ respond: reply(409) })
    expect(rowOf(refused.db, "h_1:1")).toMatchObject({ status: "failed", error_code: "rejected", attempts: 1, response_status: 409, finished_at: NOW })
    expect(hookOf(refused.db)).toMatchObject({ enabled: 1, failures: 1 })
  })

  test("3xx は追わずに rejected。fetch は redirect: manual で1回だけ", async () => {
    const { db, calls } = await sendOnce({ respond: reply(302, { location: "https://elsewhere.example.net/steal" }) })
    expect(calls.map((c) => [c.url, c.redirect])).toEqual([[`${ORIGIN}/messages`, "manual"]])
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "failed", error_code: "rejected", response_status: 302 })
  })

  test.each([400, 401, 404, 422])("%d は rejected", async (status) => {
    const { db } = await sendOnce({ respond: reply(status) })
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "failed", error_code: "rejected", response_status: status })
  })

  test("429 は時刻まで Hook ごと止め、その実行は回数を減らして pending に戻す。失敗に数えない", async () => {
    const { db } = await sendOnce({ hooks: [{ failures: 2 }], respond: reply(429, { "retry-after": "600" }) })
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "pending", error_code: "limited", attempts: 0, due_at: NOW + 600_000, response_status: 429, lease_until: null, finished_at: null, started_at: NOW })
    expect(hookOf(db)).toMatchObject({ enabled: 1, failures: 2, paused: NOW + 600_000 })
  })

  test("Retry-After の付いた 403 は limited。付いていなければ rejected", async () => {
    const limited = await sendOnce({ respond: reply(403, { "retry-after": "Thu, 17 Dec 2026 01:00:00 GMT" }) })
    expect(rowOf(limited.db, "h_1:1")).toMatchObject({ status: "pending", error_code: "limited", due_at: NOW + HOUR })
    expect(hookOf(limited.db)).toMatchObject({ paused: NOW + HOUR })
    const refused = await sendOnce({ respond: reply(403) })
    expect(rowOf(refused.db, "h_1:1")).toMatchObject({ status: "failed", error_code: "rejected" })
  })

  test.each([
    ["502", reply(502)],
    ["503", reply(503)],
    ["408", reply(408)],
    ["つながらない", () => Promise.reject(new TypeError("fetch failed"))],
  ] as [string, Respond][])("%s は transient。1分後、その5分後に送り、3回目で failed", async (_, respond) => {
    const { db, exec } = migratedExecutor()
    addHook(db)
    addExecution(db, { id: "h_1:1" })
    const clock = { t: NOW }
    const { fetch, calls } = fakeFetch(respond)
    const deps = depsOf(clock, fetch)
    await sendDue(exec, deps)
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "pending", error_code: "transient", attempts: 1, due_at: NOW + MINUTE, finished_at: null })
    expect(hookOf(db)).toMatchObject({ failures: 0 })
    clock.t = NOW + MINUTE - 1
    await sendDue(exec, deps)
    expect(calls.length).toBe(1)
    clock.t = NOW + MINUTE
    await sendDue(exec, deps)
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "pending", attempts: 2, due_at: NOW + MINUTE + 5 * MINUTE, started_at: NOW })
    clock.t = NOW + 6 * MINUTE
    await sendDue(exec, deps)
    expect(calls.length).toBe(3)
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "failed", error_code: "transient", attempts: 3, finished_at: NOW + 6 * MINUTE })
    expect(hookOf(db)).toMatchObject({ failures: 1, enabled: 1 })
    expect(RETRY_DELAYS_MS).toEqual([MINUTE, 5 * MINUTE])
  })

  test("transient の Retry-After がやり直しの間隔より遅ければ、それに従う", async () => {
    const { db } = await sendOnce({ respond: reply(503, { "retry-after": "900" }) })
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "pending", error_code: "transient", due_at: NOW + 900_000 })
    const short = await sendOnce({ respond: reply(503, { "retry-after": "5" }) })
    expect(rowOf(short.db, "h_1:1")).toMatchObject({ due_at: NOW + MINUTE })
  })

  test("maxAttempts が1なら、つながらなくても1回で failed", async () => {
    const { db, calls } = await sendOnce({ rows: [{ id: "h_1:1", max: 1 }], respond: () => Promise.reject(new TypeError("fetch failed")) })
    expect(calls.length).toBe(1)
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "failed", error_code: "transient", attempts: 1, error: "TypeError: fetch failed" })
  })

  test("request が null の行は送らずに template で failed にし、理由を消さず、失敗に数える", async () => {
    const { db, calls } = await sendOnce({ hooks: [{ failures: 1 }], rows: [{ id: "h_1:1", request: null, errorCode: "template", error: "event.after.title の値が無い" }] })
    expect(calls.length).toBe(0)
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "failed", error_code: "template", error: "event.after.title の値が無い", attempts: 1, finished_at: NOW })
    expect(hookOf(db)).toMatchObject({ failures: 2 })
  })

  test("宛先、秘密の値が無い行と、組み立てた URL の origin が違う行は、送らずに config で failed", async () => {
    const requests = [
      requestOf({ target: "gone" }),
      requestOf({ headers: { authorization: "Bearer {{secret.missing}}" } }),
      requestOf({ path: "//other.example.com/steal" }),
      requestOf({ path: "/\\other.example.com/steal" }),
      "{",
    ]
    const { db, calls } = await sendOnce({ hooks: requests.map((_, i) => ({ id: `h_${i}` })), rows: requests.map((request, i) => ({ id: `h_${i}:1`, hook: `h_${i}`, request })) })
    expect(calls.length).toBe(0)
    const rows = requests.map((_, i) => rowOf(db, `h_${i}:1`))
    expect(rows.map((r) => [r.status, r.error_code])).toEqual(Array(5).fill(["failed", "config"]))
    expect(rows.map((r) => r.error)).toEqual([
      "宛先 gone が設定に無い",
      "HOOK_SECRETS の notify に missing が無い",
      "組み立てた URL の origin が宛先 notify と違う",
      "組み立てた URL の origin が宛先 notify と違う",
      "request を読めない",
    ])
  })

  test("送っている途中で落ち、回数が残っていない実行は lost で failed。回数が残っていれば同じ鍵で送り直す", async () => {
    const { db, calls } = await sendOnce({
      hooks: [{ id: "h_1" }, { id: "h_2" }],
      rows: [
        { id: "h_1:1", status: "sending", attempts: 1, max: 1, due: NOW - MINUTE, lease: NOW - 1, started: NOW - MINUTE },
        { id: "h_2:1", hook: "h_2", status: "sending", attempts: 1, due: NOW - MINUTE, lease: NOW - 1, started: NOW - MINUTE },
      ],
    })
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "failed", error_code: "lost", finished_at: NOW })
    expect(hookOf(db, "h_1")).toMatchObject({ failures: 1 })
    expect(calls.map((c) => c.headers["idempotency-key"])).toEqual(["h_2:1"])
    expect(rowOf(db, "h_2:1")).toMatchObject({ status: "sent", attempts: 2, started_at: NOW - MINUTE })
  })

  test("持ち時間の残っている送信中の行は、lost にも取り直しにもしない", async () => {
    const { db, calls } = await sendOnce({ rows: [{ id: "h_1:1", status: "sending", attempts: 3, due: NOW - MINUTE, lease: NOW, started: NOW - MINUTE }] })
    expect(calls.length).toBe(0)
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "sending" })
  })

  test("期限を過ぎた行は送らずに expired にする。送る時刻の前の行と、持ち時間の残る送信中の行は触らない", async () => {
    const { db, calls } = await sendOnce({
      hooks: [{ id: "h_1" }, { id: "h_2" }],
      rows: [
        { id: "h_1:1", due: NOW - 1, expires: NOW },
        { id: "h_1:2", due: NOW + 1, expires: NOW - 1 },
        { id: "h_2:1", hook: "h_2", status: "sending", attempts: 1, due: NOW - 1, expires: NOW - 1, lease: NOW + 1, started: NOW - 1 },
      ],
    })
    expect(calls.length).toBe(0)
    expect(statusesOf(db)).toEqual({ "h_1:1": "expired", "h_1:2": "pending", "h_2:1": "sending" })
    expect(rowOf(db, "h_1:1")).toMatchObject({ finished_at: NOW, attempts: 0 })
  })
})

describe("送る要求（6.4）", () => {
  test("既定の4つの header を付け、Hook の header は大文字と小文字を区別せずに上書きする。秘密の値は送る直前に差し込む", async () => {
    const { calls } = await sendOnce({
      rows: [{ id: "h_1:1", request: requestOf({ path: "/messages?x=1", headers: { authorization: "Bearer {{secret.token}}", "User-Agent": "acme", "Idempotency-Key": "issue-7" } }) }],
    })
    expect(calls).toEqual([
      {
        url: `${ORIGIN}/messages?x=1`,
        method: "POST",
        headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json", "idempotency-key": "issue-7", "user-agent": "acme", "x-observation-execution": "h_1:1" },
        body: JSON.stringify({ text: "題" }),
        redirect: "manual",
      },
    ])
  })

  test("未信頼の値を差し込んだ位置があれば、x-observation-untrusted を付ける。前に作られた Hook の同じ名前の header より優先する", async () => {
    const { calls } = await sendOnce({
      rows: [
        { id: "h_1:1", event: 1, request: requestOf({ untrusted: ["/text", "/本文/0"], headers: { "X-Observation-Untrusted": "" } }) },
        { id: "h_1:2", event: 2, request: requestOf({ untrusted: [""] }) },
        { id: "h_1:3", event: 3, request: requestOf({ untrusted: [] }) },
        { id: "h_1:4", event: 4, request: requestOf() },
      ],
    })
    expect(calls.map((c) => c.headers["x-observation-untrusted"] ?? "無い")).toEqual(["/text,/%E6%9C%AC%E6%96%87/0", "", "無い", "無い"])
    expect(new Set(calls.map((c) => c.body))).toEqual(new Set(['{"text":"題"}']))
  })

  test("body が null なら本文を付けない。数や配列は JSON の型のまま送る", async () => {
    const { calls } = await sendOnce({
      rows: [
        { id: "h_1:1", request: requestOf({ method: "GET", body: null, headers: {} }), event: 1 },
        { id: "h_1:2", request: requestOf({ body: { n: 12, list: [1, "a"] } }), event: 2 },
      ],
    })
    expect(calls.map((c) => [c.method, c.body])).toEqual([
      ["GET", undefined],
      ["POST", '{"n":12,"list":[1,"a"]}'],
    ])
  })

  test("やり直しでも同じ鍵と同じ本文を送る", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db)
    addExecution(db, { id: "h_1:1" })
    const clock = { t: NOW }
    const { fetch, calls } = fakeFetch((_, n) => (n === 1 ? new Response("", { status: 503 }) : new Response("ok")))
    const deps = depsOf(clock, fetch)
    await sendDue(exec, deps)
    clock.t += MINUTE
    await sendDue(exec, deps)
    expect(calls.length).toBe(2)
    expect(calls[1]).toEqual(calls[0])
  })

  test("本文は64KBまで読み、先頭の2,000文字を残す", async () => {
    let pulled = 0
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1
        controller.enqueue(new TextEncoder().encode("あ".repeat(1000)))
      },
    })
    const { db } = await sendOnce({ respond: () => new Response(endless, { status: 200 }) })
    const excerpt = rowOf(db, "h_1:1").response_excerpt as string
    expect(Array.from(excerpt).length).toBe(EXCERPT_CHARS)
    expect(pulled * 3000).toBeLessThan(RESPONSE_READ_BYTES + 3 * 3000)
  })

  test("応答が10秒で終わらなければ、本文の途中でも切って transient にする", async () => {
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("途中"))
      },
    })
    const request = JSON.parse(requestOf()) as PreparedRequest
    const deps = { targets: { notify: { origin: ORIGIN } }, secrets: { notify: { token: SECRET } } }
    const slowBody = await deliver(request, "h_1:1", { ...deps, fetch: async () => new Response(stalled) }, 20)
    expect(slowBody).toEqual({ kind: "failure", error: "TimeoutError: 20 ミリ秒で応答が終わらなかった" })
    const noAnswer = await deliver(request, "h_1:1", { ...deps, fetch: () => new Promise(() => {}) }, 20)
    expect(noAnswer).toEqual({ kind: "failure", error: "TimeoutError: 20 ミリ秒で応答が終わらなかった" })
  })
})

describe("秘密の値（6.2）", () => {
  const echo: Respond = (call) => new Response(JSON.stringify({ youSent: call.headers, url: call.url }), { status: 400 })

  test("宛先が要求の header をそのまま返しても、executions、hooks、Event、ログのどこにも残らない", async () => {
    const { db, deps } = await sendOnce({ hooks: [{ failures: 2 }], respond: echo })
    const row = rowOf(db, "h_1:1")
    expect(row.response_excerpt).toContain('"authorization":"Bearer ***"')
    const everything = snapshot(db) + JSON.stringify(db.query("SELECT * FROM jobs").all()) + deps.lines.join("\n")
    expect(stoppedEvents(db).length).toBe(1)
    for (const value of [SECRET, OTHER_SECRET, JSON.stringify(OTHER_SECRET).slice(1, -1), encodeURIComponent(OTHER_SECRET)]) expect(everything).not.toContain(value)
    for (const part of [SECRET.slice(0, 12), SECRET.slice(-12)]) expect(everything).not.toContain(part)
  })

  test("2,000文字目をまたぐ値も、chunk の境目で割れた値も、伏せてから切る", async () => {
    const pad = "x".repeat(EXCERPT_CHARS - 5)
    const chunks = [`${pad}${SECRET.slice(0, 4)}`, SECRET.slice(4, 9), `${SECRET.slice(9)}tail`]
    const split = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const c of chunks) controller.enqueue(new TextEncoder().encode(c))
            controller.close()
          },
        }),
        { status: 500 },
      )
    const { db } = await sendOnce({ respond: split })
    const excerpt = rowOf(db, "h_1:1").response_excerpt as string
    expect(excerpt).toBe(`${pad}***ta`)
    expect(excerpt).not.toContain(SECRET.slice(0, 4))
  })

  test("別の宛先の値と、JSON と URL に書いた形も伏せる", () => {
    const mask = masker({ notify: { token: SECRET }, other: { token: OTHER_SECRET, short: "S3CRET" } })
    expect(mask(`${SECRET} ${OTHER_SECRET} ${JSON.stringify(OTHER_SECRET)} ${encodeURIComponent(OTHER_SECRET)} S3CRET`)).toBe('*** *** "***" *** ***')
  })

  test("例外の文に値が入っていても、error には伏せて残す", async () => {
    const { db } = await sendOnce({ rows: [{ id: "h_1:1", max: 1 }], respond: (call) => Promise.reject(new Error(`refused ${call.headers.authorization}`)) })
    expect(rowOf(db, "h_1:1").error).toBe("Error: refused Bearer ***")
  })

  test("request の列には {{secret.<名前>}} の文字のまま残る", async () => {
    const { db } = await sendOnce()
    expect(rowOf(db, "h_1:1").request).toBe(requestOf())
  })
})

describe("path の秘密の値（6.2）", () => {
  const TOKEN = "tok_PATH-S3CRET_0123456789"
  const ID = "998877665544332211"
  const secrets = { notify: { token: SECRET, room: ID, path_token: TOKEN, broken: "a/../../b", spaced: "a b" }, other: { token: OTHER_SECRET } }
  const path = "/api/webhooks/{{secret.room}}/{{secret.path_token}}?wait=true"
  const request = requestOf({ path })
  const URL_SENT = `${ORIGIN}/api/webhooks/${ID}/${TOKEN}?wait=true`
  const everywhere = (db: Database, lines: string[]) => {
    const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(({ name }) => name)
    return JSON.stringify(tables.map((name) => db.query(`SELECT * FROM "${name}"`).all())) + lines.join("\n")
  }
  const expectNoSecret = (text: string) => {
    for (const value of [TOKEN, TOKEN.slice(0, 10), TOKEN.slice(-10), ID, SECRET]) expect(text).not.toContain(value)
  }

  test("送る直前に値を入れて1回送り、request の列には目印のまま残す", async () => {
    const { db, calls, deps } = await sendOnce({ rows: [{ id: "h_1:1", request }], over: { secrets } })
    expect(calls.map((c) => [c.url, c.headers.authorization])).toEqual([[URL_SENT, `Bearer ${SECRET}`]])
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "sent", request, attempts: 1 })
    expectNoSecret(everywhere(db, deps.lines))
  })

  test("fetch の例外の文に URL が入っていても、値は目印に戻して残す", async () => {
    const { db, deps } = await sendOnce({
      hooks: [{ failures: 2 }],
      rows: [{ id: "h_1:1", request, max: 1 }],
      over: { secrets },
      respond: (call) => Promise.reject(new TypeError(`fetch failed: ${call.url} (${encodeURIComponent(call.url)}) ${call.headers.authorization}`)),
    })
    const row = rowOf(db, "h_1:1")
    expect(row).toMatchObject({ status: "failed", error_code: "transient", request })
    expect(row.error).toBe(`TypeError: fetch failed: ${ORIGIN}${path} (${encodeURIComponent(`${ORIGIN}/api/webhooks/`)}{{secret.room}}%2F{{secret.path_token}}%3Fwait%3Dtrue) Bearer ***`)
    expect(stoppedEvents(db).length).toBe(1)
    expectNoSecret(everywhere(db, deps.lines))
  })

  test("相手が URL をそのまま返しても、値は目印に戻して残す。header の値は今までどおり *** にする", async () => {
    const { db, deps } = await sendOnce({
      rows: [{ id: "h_1:1", request }],
      over: { secrets },
      respond: (call) => new Response(JSON.stringify({ url: call.url, path: new URL(call.url).pathname, auth: call.headers.authorization }), { status: 404, statusText: call.url }),
    })
    const row = rowOf(db, "h_1:1")
    expect(JSON.parse(row.response_excerpt as string)).toEqual({ url: `${ORIGIN}${path}`, path: "/api/webhooks/{{secret.room}}/{{secret.path_token}}", auth: "Bearer ***" })
    expectNoSecret(everywhere(db, deps.lines))
  })

  test("path と header に同じ値を使うと、どちらも目印に戻す。別の秘密の値の一部になる短い値でも、残りを出さない", async () => {
    const short = { notify: { a: "S3CRET", b: "xxS3CRETyy" } }
    const { db } = await sendOnce({
      rows: [{ id: "h_1:1", request: requestOf({ path: "/{{secret.a}}", headers: { authorization: "{{secret.a}} {{secret.b}}" } }) }],
      over: { secrets: short },
      respond: (call) => new Response(`${call.url} ${call.headers.authorization}`, { status: 400 }),
    })
    expect(rowOf(db, "h_1:1").response_excerpt).toBe(`${ORIGIN}/{{secret.a}} {{secret.a}} ***`)
  })

  test("path の形を変える値と、無い値は、送らずに config で failed。文に値を出さない", async () => {
    const requests = [
      requestOf({ path: "/hooks/{{secret.broken}}/{{secret.spaced}}" }),
      requestOf({ path: "/hooks/{{secret.gone}}", headers: { authorization: "Bearer {{secret.missing}} {{secret.gone}}" } }),
      requestOf({ path: "/hooks/{{secret.constructor}}" }),
    ]
    const { db, calls, deps } = await sendOnce({
      hooks: requests.map((_, i) => ({ id: `h_${i}`, failures: 2 })),
      rows: requests.map((r, i) => ({ id: `h_${i}:1`, hook: `h_${i}`, request: r })),
      over: { secrets },
    })
    expect(calls.length).toBe(0)
    const rows = requests.map((_, i) => rowOf(db, `h_${i}:1`))
    expect(rows.map((r) => [r.status, r.error_code, r.error])).toEqual([
      ["failed", "config", "HOOK_SECRETS の notify の broken, spaced は path に入れられない。使える文字は、英数字と . _ ~ : - だけで、.. は使えない"],
      ["failed", "config", "HOOK_SECRETS の notify に gone, missing が無い"],
      ["failed", "config", "HOOK_SECRETS の notify に constructor が無い"],
    ])
    expect(everywhere(db, deps.lines)).not.toContain("a/../../b")
  })

  test("どの値を入れても、設定の targets の origin のほかへは送らない", async () => {
    const values = ["//other.example.com", "/other.example.com", "\\\\other.example.com", "@other.example.com", ":80", "x:y", "https:other.example.com", "other.example.com", "..", ".", "a\tb"]
    const paths = ["/{{secret.x}}", "/{{secret.x}}/{{secret.x}}", "/a{{secret.x}}"]
    const sent: string[] = []
    for (const x of values)
      for (const at of paths) {
        const { calls } = await sendOnce({ rows: [{ id: "h_1:1", request: requestOf({ path: at, headers: {} }) }], over: { secrets: { notify: { x } } } })
        for (const call of calls) expect([x, at, new URL(call.url).origin]).toEqual([x, at, ORIGIN])
        sent.push(...calls.map((call) => new URL(call.url).pathname))
      }
    expect(sent).toEqual([
      ...["/:80", "/:80/:80", "/a:80", "/x:y", "/x:y/x:y", "/ax:y"],
      ...["/https:other.example.com", "/https:other.example.com/https:other.example.com", "/ahttps:other.example.com"],
      ...["/other.example.com", "/other.example.com/other.example.com", "/aother.example.com", "/a."],
    ])
  })

  test("別の宛先の値は入らない", async () => {
    const { db, calls } = await sendOnce({ rows: [{ id: "h_1:1", request: requestOf({ path: "/{{secret.only}}", headers: {} }) }], over: { secrets: { notify: {}, other: { only: "abc" } } } })
    expect(calls.length).toBe(0)
    expect(rowOf(db, "h_1:1").error).toBe("HOOK_SECRETS の notify に only が無い")
  })
})

describe("Hook の自動停止と、止まったことの Event（7.3、7.4）", () => {
  test("3件続けて失敗したら止め、待っている実行を取り消し、Event を1行書く", async () => {
    const { db, deps } = await sendOnce({
      hooks: [{ failures: 2, name: "知らせる" }],
      rows: [
        { id: "h_1:1", event: 1 },
        { id: "h_1:2", event: 2, due: NOW + MINUTE },
        { id: "h_1:3", event: 3, status: "waiting", due: NOW + HOUR },
      ],
      respond: reply(401),
    })
    expect(hookOf(db)).toEqual({ enabled: 0, failures: 3, paused: null, reason: "consecutive_failures", stoppedAt: NOW })
    expect(statusesOf(db)).toEqual({ "h_1:1": "failed", "h_1:2": "cancelled", "h_1:3": "cancelled" })
    expect(rowOf(db, "h_1:2")).toMatchObject({ error_code: "hook_stopped", finished_at: NOW })
    const [event, ...rest] = stoppedEvents(db)
    expect(rest).toEqual([])
    expect(event).toMatchObject({ source: "hook", type: "hook.stopped", dedup_key: `h_1:${NOW}`, resource_id: "hook:h_1", actor: null, occurred_at: NOW, received_at: NOW, before: null, payload: null, cause_execution_id: null, depth: null })
    expect(JSON.parse(event.after as string)).toEqual({ hookId: "h_1", name: "知らせる", version: 2, reason: "consecutive_failures", consecutiveFailures: 3, executionId: "h_1:1", errorCode: "rejected" })
    expect(deps.lines).toEqual(["hook h_1 を止めた: consecutive_failures"])
  })

  test("2件目までの失敗では止めず、成功で0に戻る", async () => {
    const { db } = await sendOnce({ hooks: [{ failures: 1 }], respond: reply(401) })
    expect(hookOf(db)).toMatchObject({ enabled: 1, failures: 2, reason: null })
    expect(stoppedEvents(db)).toEqual([])
  })

  test("lost で終えた3件目の失敗でも止め、Event を1行書く", async () => {
    const { db, deps } = await sendOnce({
      hooks: [{ failures: 2 }],
      rows: [
        { id: "h_1:1", status: "sending", attempts: 3, due: NOW - MINUTE, lease: NOW - 1, started: NOW - MINUTE, event: 1 },
        { id: "h_1:2", event: 2 },
      ],
    })
    expect(hookOf(db)).toMatchObject({ enabled: 0, failures: 3, reason: "consecutive_failures", stoppedAt: NOW })
    expect(statusesOf(db)).toEqual({ "h_1:1": "failed", "h_1:2": "cancelled" })
    expect(stoppedEvents(db).map((e) => JSON.parse(e.after as string))).toEqual([
      { hookId: "h_1", name: "example", version: 2, reason: "consecutive_failures", consecutiveFailures: 3, executionId: "h_1:1", errorCode: "lost" },
    ])
    expect(deps.lines).toEqual(["hook h_1 を止めた: consecutive_failures"])
  })

  test("人が止めた後に送信中の実行が失敗で終わっても、理由と時刻を書かず、Event も書かない", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db)
    addExecution(db, { id: "h_1:1" })
    const gate = deferred<Response>()
    const { fetch, calls } = fakeFetch(() => gate.promise)
    const tick = sendDue(exec, depsOf({ t: NOW }, fetch))
    await until(() => calls.length === 1)
    db.run("UPDATE hooks SET enabled = 0, consecutive_failures = 2 WHERE id = 'h_1'")
    gate.resolve(new Response("", { status: 401 }))
    await tick
    expect(hookOf(db)).toEqual({ enabled: 0, failures: 3, paused: null, reason: null, stoppedAt: null })
    expect(stoppedEvents(db)).toEqual([])
  })

  test("もう自動で止まっていた Hook では、理由と時刻を書き換えず、Event を足さない", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db, { failures: 2 })
    addExecution(db, { id: "h_1:1" })
    const gate = deferred<Response>()
    const { fetch, calls } = fakeFetch(() => gate.promise)
    const clock = { t: NOW }
    const tick = sendDue(exec, depsOf(clock, fetch))
    await until(() => calls.length === 1)
    db.run(`UPDATE hooks SET enabled = 0, consecutive_failures = 3, stopped_reason = 'hourly_limit', stopped_at = ${NOW - 5} WHERE id = 'h_1'`)
    clock.t = NOW + SECOND
    gate.resolve(new Response("", { status: 500 }))
    await tick
    expect(hookOf(db)).toMatchObject({ enabled: 0, reason: "hourly_limit", stoppedAt: NOW - 5 })
    expect(stoppedEvents(db)).toEqual([])
  })

  test("同じ停止の Event をもう一度書いても1行のまま", async () => {
    const { db, exec } = await sendOnce({ hooks: [{ failures: 2 }], respond: reply(500), rows: [{ id: "h_1:1", max: 1 }] })
    expect(stoppedEvents(db).length).toBe(1)
    db.run("UPDATE hooks SET enabled = 1 WHERE id = 'h_1'")
    addExecution(db, { id: "h_1:9", status: "sending", attempts: 3, due: NOW - 1, lease: NOW - 1, started: NOW - 1 })
    await sendDue(exec, depsOf({ t: NOW }, fakeFetch().fetch))
    expect(hookOf(db)).toMatchObject({ enabled: 0, stoppedAt: NOW })
    expect(stoppedEvents(db).length).toBe(1)
  })
})

describe("取り直された実行と、遅れて戻った結果", () => {
  async function lateResult(o: { first: Response; second: Response; failures?: number; extra?: ExecutionRow[]; afterSecond?: (db: Database) => void }) {
    const { db, exec } = migratedExecutor()
    addHook(db, { failures: o.failures ?? 2 })
    addExecution(db, { id: "h_1:1", event: 1 })
    for (const row of o.extra ?? []) addExecution(db, row)
    const gate = deferred<Response>()
    const clock = { t: NOW }
    const { fetch, calls } = fakeFetch((_, n) => (n === 1 ? gate.promise : o.second))
    const slow = sendDue(exec, depsOf(clock, fetch))
    await until(() => calls.length === 1)
    clock.t = NOW + LEASE_MS + 1
    await sendDue(exec, depsOf(clock, fetch))
    o.afterSecond?.(db)
    const before = snapshot(db)
    gate.resolve(o.first)
    await slow
    return { db, before, calls }
  }

  test("持ち時間が切れた実行は別の tick が同じ鍵で取り直し、遅れて戻った失敗は状態も失敗の数も変えない（時刻が同じでも）", async () => {
    const { db, before, calls } = await lateResult({ first: new Response("", { status: 401 }), second: new Response("ok") })
    expect(calls.map((c) => c.headers["idempotency-key"])).toEqual(["h_1:1", "h_1:1"])
    expect(snapshot(db)).toBe(before)
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "sent", attempts: 2 })
    expect(hookOf(db)).toMatchObject({ enabled: 1, failures: 0 })
  })

  test("遅れて戻った 3件目の失敗で Hook を止めない", async () => {
    const { db, before } = await lateResult({ first: new Response("", { status: 401 }), second: new Response("", { status: 503 }) })
    expect(snapshot(db)).toBe(before)
    expect(hookOf(db)).toMatchObject({ enabled: 1, failures: 2 })
    expect(stoppedEvents(db)).toEqual([])
  })

  test("両方が同じ失敗で終わっても、数えるのは取り直した側の1回だけ", async () => {
    const { db, before } = await lateResult({ failures: 0, first: new Response("", { status: 401 }), second: new Response("", { status: 401 }) })
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "failed", attempts: 2 })
    expect(hookOf(db)).toMatchObject({ failures: 1 })
    expect(snapshot(db)).toBe(before)
  })

  test("retry で attempts が戻った後に取り直された行は、遅れて戻った結果で書き換えない", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db)
    addExecution(db, { id: "h_1:1" })
    const gate = deferred<Response>()
    const { fetch, calls } = fakeFetch(() => gate.promise)
    const clock = { t: NOW }
    const slow = sendDue(exec, depsOf(clock, fetch))
    await until(() => calls.length === 1)
    clock.t = NOW + DAY + HOUR
    db.run(`UPDATE executions SET status = 'sending', attempts = 1, lease_until = ${clock.t + LEASE_MS}, expires_at = ${clock.t + DAY} WHERE id = 'h_1:1'`)
    const before = snapshot(db)
    gate.resolve(new Response("", { status: 401 }))
    await slow
    expect(snapshot(db)).toBe(before)
  })

  test("遅れて戻った 429 は、Hook を止めず、同じ Hook の pending も動かさない", async () => {
    const { db, before } = await lateResult({
      first: new Response("", { status: 429, headers: { "retry-after": "3600" } }),
      second: new Response("ok"),
      extra: [{ id: "h_1:2", event: 2, due: NOW + 2 * MINUTE }],
    })
    expect(snapshot(db)).toBe(before)
    expect(hookOf(db)).toMatchObject({ paused: null })
    expect(rowOf(db, "h_1:2")).toMatchObject({ due_at: NOW + 2 * MINUTE })
  })

  test("取り直した側も同じ日付の 429 を受けたとき、遅れて戻った 429 は後から入った pending を動かさない", async () => {
    const date = "Thu, 17 Dec 2026 02:00:00 GMT"
    const { db, before } = await lateResult({
      first: new Response("", { status: 429, headers: { "retry-after": date } }),
      second: new Response("", { status: 429, headers: { "retry-after": date } }),
      afterSecond: (db) => addExecution(db, { id: "h_1:3", event: 3, due: NOW }),
    })
    expect(hookOf(db)).toMatchObject({ paused: NOW + 2 * HOUR })
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "pending", attempts: 1, due_at: NOW + 2 * HOUR })
    expect(snapshot(db)).toBe(before)
    expect(rowOf(db, "h_1:3")).toMatchObject({ due_at: NOW })
  })
})

describe("2本の tick の重なり", () => {
  test("同じ実行を2回送らず、同じ Hook の実行は1件ずつ送る", async () => {
    const { db, exec } = migratedExecutor()
    for (const hook of ["h_1", "h_2", "h_3"]) {
      addHook(db, { id: hook })
      for (let i = 1; i <= 3; i++) addExecution(db, { id: `${hook}:${i}`, hook, due: NOW - 10 + i })
    }
    const inFlight = new Set<string>()
    const overlaps: string[] = []
    const { fetch, calls } = fakeFetch(async (call) => {
      const hook = call.headers["idempotency-key"].split(":")[0]
      if (inFlight.has(hook)) overlaps.push(call.headers["idempotency-key"])
      inFlight.add(hook)
      await new Promise((r) => setTimeout(r, 1))
      inFlight.delete(hook)
      return new Response("ok")
    })
    const deps = depsOf({ t: NOW }, fetch)
    await Promise.all([sendDue(exec, deps), sendDue(exec, deps), sendDue(exec, deps)])
    // 1本の上限の8件を超えた分は、次の tick が送る
    await sendDue(exec, deps)
    expect(overlaps).toEqual([])
    expect(calls.map((c) => c.headers["idempotency-key"]).sort()).toEqual(["h_1:1", "h_1:2", "h_1:3", "h_2:1", "h_2:2", "h_2:3", "h_3:1", "h_3:2", "h_3:3"])
    expect(new Set(Object.values(statusesOf(db)))).toEqual(new Set(["sent"]))
  })
})

describe("429 と利用上限（7.2）", () => {
  test("429 を受けた行は止めた時刻に送り、同じ Hook のほかの pending は期限の時刻に止め置く。waiting とほかの Hook の行は動かさない", async () => {
    const until = NOW + 10 * MINUTE
    const { db, exec, calls } = await sendOnce({
      hooks: [{ id: "h_1" }, { id: "h_2" }],
      respond: (call) => (call.headers["idempotency-key"] === "h_1:1" ? new Response("", { status: 429, headers: { "retry-after": "600" } }) : new Response("ok")),
      rows: [
        { id: "h_1:1", due: NOW - 3, event: 1 },
        { id: "h_1:2", due: NOW - 2, event: 2 },
        { id: "h_1:3", due: NOW + MINUTE, event: 3 },
        { id: "h_1:4", due: NOW + HOUR, event: 4, status: "waiting" },
        { id: "h_2:1", hook: "h_2", due: NOW + MINUTE, event: 5 },
      ],
    })
    const dues = Object.fromEntries((db.query("SELECT id, status, due_at FROM executions ORDER BY id").all() as Row[]).map((r) => [r.id, [r.status, (r.due_at as number) - NOW]]))
    expect(dues).toEqual({ "h_1:1": ["pending", until - NOW], "h_1:2": ["pending", DAY], "h_1:3": ["pending", DAY], "h_1:4": ["waiting", HOUR], "h_2:1": ["pending", MINUTE] })
    expect(calls.length).toBe(1)
    const later = fakeFetch()
    await sendDue(exec, depsOf({ t: until - 1 }, later.fetch))
    expect(later.calls.map((c) => c.headers["idempotency-key"])).toEqual(["h_2:1"])
    expect(statusesOf(db)["h_1:1"]).toBe("pending")
  })

  test("時刻が過ぎたら 429 を受けた1件だけを先に送る。通れば次の tick で止め置いた行を戻し、また 429 ならその1件で再び止まり、残りをまた止め置く", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db)
    for (let i = 1; i <= 3; i++) addExecution(db, { id: `h_1:${i}`, event: i })
    const clock = { t: NOW }
    const { fetch, calls } = fakeFetch((_, n) => (n === 1 || n === 3 ? new Response("", { status: 429, headers: { "retry-after": "300" } }) : new Response("ok")))
    const deps = depsOf(clock, fetch)
    await sendDue(exec, deps)
    expect(calls.length).toBe(1)
    clock.t = NOW + 5 * MINUTE
    await sendDue(exec, deps)
    expect(calls.map((c) => c.headers["idempotency-key"])).toEqual(["h_1:1", "h_1:1"])
    expect([rowOf(db, "h_1:2").due_at, rowOf(db, "h_1:3").due_at]).toEqual([NOW + DAY, NOW + DAY])
    clock.t = NOW + 6 * MINUTE
    await sendDue(exec, deps)
    expect(calls.map((c) => c.headers["idempotency-key"])).toEqual(["h_1:1", "h_1:1", "h_1:2"])
    expect(statusesOf(db)).toEqual({ "h_1:1": "sent", "h_1:2": "pending", "h_1:3": "pending" })
    expect(hookOf(db)).toMatchObject({ paused: NOW + 11 * MINUTE })
    expect([rowOf(db, "h_1:2").due_at, rowOf(db, "h_1:3").due_at]).toEqual([NOW + 11 * MINUTE, NOW + DAY])
  })

  // 次に止める時刻が止め置いた行の期限より先でも、書き換えない。書き換えると、429 のたびに全部を書く形に戻る
  for (const after of [10 * MINUTE, 2 * DAY])
    test(`止めた時刻に送った1件がまた 429 なら、止め置いた行は書き換えない（Retry-After ${after / MINUTE} 分）`, async () => {
      const { db, exec } = migratedExecutor()
      addHook(db, { paused: NOW })
      addExecution(db, { id: "h_1:1", due: NOW, errorCode: "limited", started: NOW - HOUR, event: 1 })
      for (let i = 2; i <= 4; i++) addExecution(db, { id: `h_1:${i}`, due: NOW + DAY, event: i })
      const held = () => db.query("SELECT id, due_at, updated_at FROM executions WHERE id <> 'h_1:1' ORDER BY id").all()
      const before = JSON.stringify(held())
      const { exec: counted, batches } = counting(exec)
      const { fetch, calls } = fakeFetch(reply(429, { "retry-after": String(after / 1000) }))
      await sendDue(counted, depsOf({ t: NOW }, fetch))
      expect(calls.map((c) => c.headers["idempotency-key"])).toEqual(["h_1:1"])
      expect([hookOf(db).paused, rowOf(db, "h_1:1").due_at]).toEqual([NOW + after, NOW + after])
      expect(JSON.stringify(held())).toBe(before)
      expect(batches.flat().filter((s) => s.sql.startsWith("UPDATE executions SET due_at = expires_at")).length).toBe(1)
    })

  test(`止め置いた行は、429 を受けた行が送れた後に、送られずに残る数が ${RELEASE_PER_TICK} 件未満のときだけ ${RELEASE_PER_TICK} 件ずつ止めた時刻へ戻し、Event の順に送る`, async () => {
    const { db, exec } = migratedExecutor()
    const resumed = NOW - MINUTE
    addHook(db, { id: "h_1", paused: resumed, maxPerHour: 300 })
    addHook(db, { id: "h_2", paused: NOW + HOUR })
    addHook(db, { id: "h_3", enabled: 0, paused: resumed })
    addExecution(db, { id: "h_1:00", due: resumed, errorCode: "limited", event: 1 })
    const count = 6 * RELEASE_PER_TICK
    const id = (i: number) => `h_1:${String(i).padStart(2, "0")}`
    for (let i = 1; i <= count; i++) addExecution(db, { id: id(i), due: NOW + DAY, event: 10 + i })
    addExecution(db, { id: "h_2:1", hook: "h_2", due: NOW + DAY, event: 100 })
    addExecution(db, { id: "h_3:1", hook: "h_3", due: NOW + DAY, event: 101 })
    const clock = { t: NOW }
    const { fetch, calls } = fakeFetch()
    const deps = depsOf(clock, fetch)
    const held = () => (db.query("SELECT count(*) AS n FROM executions WHERE hook_id = 'h_1' AND status = 'pending' AND due_at = expires_at").get() as { n: number }).n
    const left = () => (db.query(`SELECT count(*) AS n FROM executions WHERE hook_id = 'h_1' AND status = 'pending' AND due_at <= ${resumed}`).get() as { n: number }).n
    await sendDue(exec, deps)
    expect([calls.length, held()]).toEqual([1, count])
    const seen: number[] = []
    for (let i = 0; i < 2 * count && held() + left() > 0; i++) {
      clock.t += MINUTE
      const [heldBefore, leftBefore] = [held(), left()]
      await sendDue(exec, deps)
      expect(heldBefore - held()).toBe(leftBefore < RELEASE_PER_TICK ? Math.min(RELEASE_PER_TICK, heldBefore) : 0)
      expect(calls.length - 1 + left() + held()).toBe(count)
      seen.push(leftBefore)
    }
    expect([held(), left(), seen.some((n) => n >= RELEASE_PER_TICK), Math.max(...seen) < 2 * RELEASE_PER_TICK]).toEqual([0, 0, true, true])
    expect(calls.map((c) => c.headers["idempotency-key"])).toEqual(["h_1:00", ...Array.from({ length: count }, (_, i) => id(i + 1))])
    expect([rowOf(db, "h_2:1").due_at, rowOf(db, "h_3:1").due_at]).toEqual([NOW + DAY, NOW + DAY])
  })

  test("止めた時刻を読んだ後に別の tick がまた止めていたら、止め置いた行を戻さない", async () => {
    const { db, exec } = migratedExecutor()
    const resumed = NOW - MINUTE
    addHook(db, { paused: resumed, maxPerHour: 300 })
    for (let i = 1; i <= RELEASE_PER_TICK; i++) addExecution(db, { id: `h_1:${i}`, due: NOW + DAY, event: i })
    const raced: Executor = {
      batch: (statements) => {
        if (statements.some((st) => st.sql.startsWith("UPDATE executions SET due_at = ?2")))
          db.query("UPDATE hooks SET paused_until = ? WHERE id = 'h_1'").run(NOW + 10 * MINUTE)
        return exec.batch(statements)
      },
    }
    const { fetch, calls } = fakeFetch()
    await sendDue(raced, depsOf({ t: NOW }, fetch))
    expect(calls).toEqual([])
    expect(db.query("SELECT DISTINCT due_at FROM executions").all()).toEqual([{ due_at: NOW + DAY }])
  })

  test("429 が明けた Hook が2つあれば、どちらの止め置いた行も同じ tick に戻して送る", async () => {
    const { db, exec } = migratedExecutor()
    for (const hook of ["h_1", "h_2"]) {
      addHook(db, { id: hook, paused: NOW - MINUTE, maxPerHour: 300 })
      for (let i = 1; i <= RELEASE_PER_TICK; i++) addExecution(db, { id: `${hook}:${i}`, hook, due: NOW + DAY, event: (hook === "h_1" ? 0 : 100) + i })
    }
    const { fetch, calls } = fakeFetch()
    await sendDue(exec, depsOf({ t: NOW }, fetch))
    const held = db.query("SELECT hook_id, count(*) AS n FROM executions WHERE status = 'pending' AND due_at = expires_at GROUP BY hook_id").all()
    expect(held).toEqual([])
    expect(new Set(calls.map((c) => c.headers["idempotency-key"].split(":")[0]))).toEqual(new Set(["h_1", "h_2"]))
  })

  test("止めた時刻に送る行が期限で無くなっていても、止め置いた行を戻す", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db, { paused: NOW - MINUTE })
    addExecution(db, { id: "h_1:0", due: NOW - MINUTE, expires: NOW - MINUTE, errorCode: "limited", event: 1 })
    addExecution(db, { id: "h_1:1", due: NOW + DAY, event: 2 })
    const { fetch, calls } = fakeFetch()
    await sendDue(exec, depsOf({ t: NOW }, fetch))
    expect(statusesOf(db)).toEqual({ "h_1:0": "expired", "h_1:1": "sent" })
    expect(calls.map((c) => c.headers["idempotency-key"])).toEqual(["h_1:1"])
  })

  test("止めている間に24時間を過ぎた実行は送らず、時刻が来た後に expired にする", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db, { paused: NOW + 2 * HOUR })
    addExecution(db, { id: "h_1:1", due: NOW + 2 * HOUR, expires: NOW + HOUR })
    const { fetch, calls } = fakeFetch()
    await sendDue(exec, depsOf({ t: NOW + 90 * MINUTE }, fetch))
    expect(statusesOf(db)).toEqual({ "h_1:1": "pending" })
    await sendDue(exec, depsOf({ t: NOW + 2 * HOUR }, fetch))
    expect(statusesOf(db)).toEqual({ "h_1:1": "expired" })
    expect(calls.length).toBe(0)
  })
})

describe("回数の上限（8.1）", () => {
  const started = (hook: string, count: number, at = NOW - 10 * MINUTE): ExecutionRow[] =>
    Array.from({ length: count }, (_, i) => ({ id: `${hook}:s${i}`, hook, status: "sent", attempts: 1, started: at, event: 1000 + i }))

  test("上限に達した Hook に送る時刻の来た新しい実行があれば止め、残りを取り消し、Event を1行書く", async () => {
    const { db, calls, deps } = await sendOnce({
      hooks: [{ maxPerHour: 2 }],
      rows: [...started("h_1", 2), { id: "h_1:1", event: 1 }, { id: "h_1:2", event: 2, status: "waiting", due: NOW + HOUR }],
    })
    expect(calls.length).toBe(0)
    expect(hookOf(db)).toMatchObject({ enabled: 0, reason: "hourly_limit", stoppedAt: NOW, failures: 0 })
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "cancelled", error_code: "hourly_limit" })
    expect(rowOf(db, "h_1:2")).toMatchObject({ status: "cancelled", error_code: "hourly_limit" })
    expect(stoppedEvents(db).map((e) => JSON.parse(e.after as string))).toEqual([
      { hookId: "h_1", name: "example", version: 2, reason: "hourly_limit", consecutiveFailures: 0, executionId: null, errorCode: null },
    ])
    expect(deps.lines).toEqual(["hook h_1 を止めた: hourly_limit"])
  })

  test("1時間より前に始めた実行は数えない。既定は20", async () => {
    const { db, calls } = await sendOnce({ rows: [...started("h_1", 19), ...started("h_1", 30, NOW - HOUR).map((r) => ({ ...r, id: `${r.id}-old` })), { id: "h_1:1", event: 1 }] })
    expect(calls.length).toBe(1)
    expect(hookOf(db)).toMatchObject({ enabled: 1 })
  })

  test("やり直しは1件に数え、上限に達した Hook でも送る。止めもしない", async () => {
    const { db, calls } = await sendOnce({
      hooks: [{ maxPerHour: 1 }],
      rows: [{ id: "h_1:1", event: 1, attempts: 1, started: NOW - MINUTE, errorCode: "transient" }],
    })
    expect(calls.length).toBe(1)
    expect(rowOf(db, "h_1:1")).toMatchObject({ status: "sent", attempts: 2, started_at: NOW - MINUTE })
    expect(hookOf(db)).toMatchObject({ enabled: 1 })
  })

  test("片づけの後に人が止めた Hook は、上限に達していても理由と時刻を書かず、Event も書かない", async () => {
    const { db, exec: inner } = migratedExecutor()
    addHook(db, { maxPerHour: 1 })
    for (const row of [...started("h_1", 1), { id: "h_1:1", event: 1 }]) addExecution(db, row)
    let batches = 0
    const exec: Executor = {
      batch: async (statements) => {
        const results = await inner.batch(statements)
        // 4.7 の PATCH は pending を取り消すが、判定の batch と重なると、止めた後に書かれた pending が残る
        if (++batches === 1) db.run("UPDATE hooks SET enabled = 0 WHERE id = 'h_1'")
        return results
      },
    }
    const { fetch, calls } = fakeFetch()
    const deps = depsOf({ t: NOW }, fetch)
    await sendDue(exec, deps)
    expect(batches).toBeGreaterThan(1)
    expect(calls.length).toBe(0)
    expect(hookOf(db)).toEqual({ enabled: 0, failures: 0, paused: null, reason: null, stoppedAt: null })
    expect(stoppedEvents(db)).toEqual([])
    expect(deps.lines).toEqual([])
  })

  test("人が止めた Hook のやり直しは送らない", async () => {
    const { calls } = await sendOnce({ hooks: [{ enabled: 0 }], rows: [{ id: "h_1:1", attempts: 1, started: NOW - MINUTE }] })
    expect(calls.length).toBe(0)
  })

  test("1回の tick の中でも数え、上限に達したら新しい実行を始めない。止めるのは次の tick", async () => {
    const { db, exec, calls } = await sendOnce({ hooks: [{ maxPerHour: 2 }], rows: [1, 2, 3, 4].map((i) => ({ id: `h_1:${i}`, event: i })) })
    expect(calls.length).toBe(2)
    expect(statusesOf(db)).toEqual({ "h_1:1": "sent", "h_1:2": "sent", "h_1:3": "pending", "h_1:4": "pending" })
    await sendDue(exec, depsOf({ t: NOW + MINUTE }, fakeFetch().fetch))
    expect(statusesOf(db)).toEqual({ "h_1:1": "sent", "h_1:2": "sent", "h_1:3": "cancelled", "h_1:4": "cancelled" })
    expect(hookOf(db)).toMatchObject({ reason: "hourly_limit" })
  })

  test(`全体で1時間に${HOURLY_TOTAL}件に達したら、どの Hook も送らず、止めもしない`, async () => {
    const hooks = ["h_1", "h_2", "h_3", "h_4", "h_5", "h_6"].map((id) => ({ id, maxPerHour: 300 }))
    const rows = [...hooks.flatMap((h) => started(h.id, 50)), ...hooks.map((h, i) => ({ id: `${h.id}:1`, hook: h.id, event: i + 1 }))]
    const full = await sendOnce({ hooks, rows })
    expect(full.calls.length).toBe(0)
    expect(hooks.map((h) => hookOf(full.db, h.id).enabled)).toEqual(Array(6).fill(1))
    const retry = await sendOnce({ hooks, rows: rows.map((r) => (r.id === "h_1:1" ? { ...r, attempts: 1, started: NOW - MINUTE } : r)) })
    expect(retry.calls.length).toBe(0)
    const almost = await sendOnce({ hooks, rows: rows.filter((r) => r.id !== "h_1:s0") })
    expect(almost.calls.length).toBe(1)
  })
})

describe("1回の tick の量", () => {
  test(`送るのは ${SENDS_PER_TICK} 件まで。D1 の問い合わせは、片づけ1、止める1、取る${SENDS_PER_TICK}、結果${SENDS_PER_TICK}の${2 + 2 * SENDS_PER_TICK}回まで`, async () => {
    const { db, exec } = migratedExecutor()
    const hooks = Array.from({ length: 12 }, (_, i) => `h_${i}`)
    for (const id of hooks) {
      addHook(db, { id, maxPerHour: id === "h_0" ? 1 : 20 })
      addExecution(db, { id: `${id}:1`, hook: id })
      addExecution(db, { id: `${id}:lost`, hook: id, status: "sending", attempts: 3, due: NOW - MINUTE, lease: NOW - 1, started: NOW - 2 * HOUR })
    }
    addExecution(db, { id: "h_0:s", hook: "h_0", status: "sent", attempts: 1, started: NOW - MINUTE })
    const { exec: counted, batches } = counting(exec)
    const { fetch, calls } = fakeFetch()
    await sendDue(counted, depsOf({ t: NOW }, fetch))
    expect(SENDS_PER_TICK).toBe(6)
    expect(calls.length).toBe(SENDS_PER_TICK)
    expect(batches.length).toBe(14)
    expect(statusesOf(db)["h_0:1"]).toBe("cancelled")
  })

  test(`始めてから${START_WITHIN_MS / SECOND}秒を過ぎたら、新しい送信を始めない`, async () => {
    const clock = { t: NOW }
    const { calls } = await sendOnce({
      clock,
      hooks: [{ id: "h_1" }],
      rows: [1, 2, 3, 4, 5].map((i) => ({ id: `h_1:${i}`, event: i })),
      respond: () => ((clock.t += 15 * SECOND), new Response("ok")),
    })
    expect(calls.length).toBe(3)
  })

  test("送るものが無ければ、片づけの1回と、並べた数だけの空の取る文", async () => {
    const { exec } = migratedExecutor()
    const { exec: counted, batches } = counting(exec)
    await sendDue(counted, depsOf({ t: NOW }, fakeFetch().fetch))
    expect(batches.length).toBe(1 + 3)
    expect(batches.slice(1).every((b) => b.length === 1 && b[0].sql.startsWith("UPDATE executions SET status = 'sending'"))).toBe(true)
  })
})

describe("判定から送信まで", () => {
  const definitionOf = (action: Partial<HookDefinition["action"]>): HookDefinition => ({
    name: "example",
    trigger: { event: "test.thing.updated" },
    conditions: [],
    action: { type: "http", target: "notify", method: "POST", path: "/messages/{{event.after.number}}", headers: { authorization: "Bearer {{secret.token}}" }, body: { title: "{{event.after.title}}" }, ...action },
  })

  test("dispatch が書いた行を送り、組み立てられなかった行は理由を残して template で failed にする", async () => {
    const { db, exec } = migratedExecutor()
    for (const [id, action] of [
      ["h_ok", {}],
      ["h_broken", { body: { title: "{{event.after.missing}}" } }],
    ] as const) {
      db.prepare("INSERT INTO hooks (id, version, enabled, after_event_id, active_since, created_at, updated_at) VALUES (?, 1, 1, 0, 0, 0, 0)").run(id)
      db.prepare("INSERT INTO hook_versions (hook_id, version, definition, created_at) VALUES (?, 1, ?, 0)").run(id, JSON.stringify(definitionOf(action)))
    }
    const event = Number(
      db.prepare("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, after) VALUES ('test', 'test.thing.updated', 'k1', ?, ?, ?)").run(NOW, NOW, JSON.stringify({ title: "題 \"引用\"", number: 7 })).lastInsertRowid,
    )
    const { fetch, calls } = fakeFetch()
    const deps = depsOf({ t: NOW }, fetch)
    await dispatch(exec, deps)
    await sendDue(exec, deps)
    expect(calls).toEqual([
      {
        url: `${ORIGIN}/messages/7`,
        method: "POST",
        headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json", "idempotency-key": `h_ok:${event}`, "user-agent": "observation", "x-observation-execution": `h_ok:${event}` },
        body: JSON.stringify({ title: "題 \"引用\"" }),
        redirect: "manual",
      },
    ])
    expect(rowOf(db, `h_ok:${event}`)).toMatchObject({ status: "sent" })
    const broken = rowOf(db, `h_broken:${event}`)
    expect(broken).toMatchObject({ status: "failed", error_code: "template", request: null })
    expect(broken.error).toContain("event.after.missing")
    expect(snapshot(db)).not.toContain(SECRET)
  })
})

describe("止まったことの Event から知らせを送る（7.4）", () => {
  test("sendDue が止めた Hook の Event を dispatch が読み、知らせの Hook が1回だけ送る", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db, { id: "h_bad", failures: 2 })
    addExecution(db, { id: "h_bad:1", hook: "h_bad" })
    const watcher: HookDefinition = {
      name: "Hookが止まったら知らせる",
      trigger: { event: "hook.stopped" },
      conditions: [],
      action: {
        type: "http",
        target: "notify",
        method: "POST",
        path: "/messages",
        headers: { authorization: "Bearer {{secret.token}}" },
        body: { text: "Hookが止まった: {{event.after.name}}（{{event.after.reason}}）", hookId: "{{event.after.hookId}}" },
      },
      policy: { maxPerHour: 50 },
    }
    db.prepare("INSERT INTO hooks (id, version, enabled, after_event_id, active_since, created_at, updated_at) VALUES ('h_watch', 1, 1, 0, 0, 0, 0)").run()
    db.prepare("INSERT INTO hook_versions (hook_id, version, definition, created_at) VALUES ('h_watch', 1, ?, 0)").run(JSON.stringify(watcher))
    const clock = { t: NOW }
    const { fetch, calls } = fakeFetch((call) => new Response("", { status: call.url.endsWith("/messages") && call.body?.includes("Hookが止まった") ? 200 : 401 }))
    const deps = depsOf(clock, fetch)
    await sendDue(exec, deps)
    expect(hookOf(db, "h_bad")).toMatchObject({ enabled: 0, reason: "consecutive_failures" })
    for (const minutes of [1, 2, 3]) {
      clock.t = NOW + minutes * MINUTE
      await dispatch(exec, deps)
      await sendDue(exec, deps)
    }
    expect(calls.map((c) => c.body)).toEqual([JSON.stringify({ text: "題" }), JSON.stringify({ text: "Hookが止まった: example（consecutive_failures）", hookId: "h_bad" })])
    expect(hookOf(db, "h_watch")).toMatchObject({ enabled: 1, failures: 0 })
  })
})

// 計画と量の試験（docs/design/phase-2-hooks.md の8.3、14.1）。動かした sendDue が流した文をそのまま使う
const WAITING = 100_000

function filledDatabase(analyze: boolean): Database {
  const db = migratedDatabase()
  addHook(db, { id: "h_delayed", failures: 2 })
  addHook(db, { id: "h_other" })
  addHook(db, { id: "h_full", maxPerHour: 1 })
  addHook(db, { id: "h_off", enabled: 0 })
  const numbers = (count: number) => `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})`
  db.exec(`${numbers(50_000)} INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at) SELECT 'test', 'test.thing.updated', 'e' || i, i, i FROM n`)
  const insert = (prefix: string, hook: string, status: string, count: number, dueAt: string, more: { lease?: string; started?: string; attempts?: number } = {}) =>
    db.exec(`${numbers(count)} INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, lease_until, request, created_at, updated_at, started_at)
      SELECT '${prefix}' || i, '${hook}', 2, i, 0, '${status}', ${more.attempts ?? 0}, 3, ${dueAt}, ${NOW + 2 * DAY}, ${more.lease ?? "NULL"}, '${requestOf()}', i, i, ${more.started ?? "NULL"} FROM n`)
  insert("w", "h_delayed", "waiting", WAITING, `${NOW} + i`)
  insert("p", "h_delayed", "pending", 1, `${NOW} - 1`)
  insert("q", "h_other", "pending", 7, `${NOW} - i`)
  insert("s", "h_other", "sending", 1, `${NOW} - 100`, { lease: `${NOW} - 1`, started: `${NOW} - 100`, attempts: 3 })
  insert("f", "h_other", "sent", 5_000, "i", { started: "i", attempts: 1 })
  insert("g", "h_full", "sent", 1, "i", { started: `${NOW} - 1`, attempts: 1 })
  insert("r", "h_full", "pending", 2, `${NOW} - i`)
  insert("x", "h_off", "pending", 3, `${NOW} - i`)
  if (analyze) db.exec("ANALYZE")
  return db
}

/** sendDue を流し、流れた文を記録してから元に戻す。何度呼んでも同じデータで計画を見るため */
async function statementsOf(db: Database, respond: Respond): Promise<Statement[]> {
  const live = sqliteExecutor(db)
  const seen: Statement[] = []
  db.exec("SAVEPOINT look")
  try {
    await sendDue({ batch: (statements) => (seen.push(...statements), live.batch(statements)) }, depsOf({ t: NOW }, fakeFetch(respond).fetch))
  } finally {
    db.exec("ROLLBACK TO look; RELEASE look")
  }
  return seen
}

function planOf(db: Database, s: Statement): string[] {
  const statement = db.prepare(`EXPLAIN QUERY PLAN ${s.sql}`)
  const rows = statement.all(...(s.params as (string | number | null)[])) as { detail: string }[]
  statement.finalize()
  return rows.map((r) => r.detail)
}

describe.each([
  ["ANALYZE なし", false],
  ["ANALYZE あり", true],
])("waiting が10万行あるときに sendDue が流す文（%s）", (_, analyze) => {
  const db = filledDatabase(analyze)

  // 429 が明けた Hook がある tick。止め置いた行を戻す文は、その Hook があるときだけ流れる
  const releasing = async () => {
    db.exec("SAVEPOINT resumed")
    try {
      addHook(db, { id: "h_resumed", paused: NOW - MINUTE })
      return await statementsOf(db, reply(200))
    } finally {
      db.exec("ROLLBACK TO resumed; RELEASE resumed")
    }
  }
  const flowing = async () => [...(await statementsOf(db, reply(401))), ...(await statementsOf(db, reply(429, { "retry-after": "600" }))), ...(await releasing())]
  const first = (seen: Statement[], start: string) => {
    const hit = seen.find((s) => s.sql.startsWith(start))
    if (!hit) throw new Error(`流れていない: ${start}`)
    return hit
  }
  const KINDS = [
    "UPDATE executions SET status = 'failed', error_code = 'lost'",
    "UPDATE executions SET status = 'expired'",
    "SELECT hook_id FROM executions",
    "SELECT h.id, json_extract",
    "UPDATE hooks SET\n  consecutive_failures",
    "INSERT INTO observation_events",
    "UPDATE executions SET status = 'cancelled'",
    "UPDATE hooks SET enabled = 0, stopped_reason = 'hourly_limit'",
    "UPDATE executions SET status = 'sending'",
    "UPDATE executions SET status = ?1",
    "UPDATE executions SET due_at = expires_at",
    "UPDATE executions SET due_at = ?2",
  ]

  test("どの文も executions と observation_events を SCAN しない", async () => {
    const seen = await flowing()
    for (const kind of KINDS) first(seen, kind)
    for (const s of seen) expect([s.sql.slice(0, 60), planOf(db, s).filter((d) => /^SCAN (executions|observation_events|e|b)\b/.test(d))]).toEqual([s.sql.slice(0, 60), []])
  })

  test("取る文は、同じ Hook の送信中の行を status で直接引き、送る行は送る時刻の範囲で引く。取り消しはその Hook の動いている行だけを引く", async () => {
    const seen = await flowing()
    const plan = planOf(db, first(seen, "UPDATE executions SET status = 'sending'"))
    const busy = plan.filter((d) => d.startsWith("SEARCH b "))
    expect(busy.length).toBe(1)
    expect(busy[0]).toContain("INDEX executions_hook_active_idx (hook_id=? AND status=?")
    // ANALYZE があると、Hook ごとに executions_hook_active_idx で引く計画に変わる。どちらでも送る時刻の範囲で引く
    const due = plan.filter((d) => d.startsWith("SEARCH e "))
    expect(due.length).toBe(1)
    expect(due[0]).toMatch(/USING INDEX executions_(active_idx|hook_active_idx) \(.*due_at<\?\)$/)
    for (const start of ["UPDATE executions SET status = 'cancelled'", "UPDATE executions SET due_at = expires_at"]) {
      const steps = planOf(db, first(seen, start)).filter((d) => d.startsWith("SEARCH executions ") && d.includes("hook"))
      expect(steps.length).toBe(1)
      expect(steps[0]).toContain("INDEX executions_hook_active_idx (hook_id=?")
    }
  })

  test("期限切れの Event を書く文は、期限の来た行を送る時刻の範囲で引き、元の Event と版は主キーで引く", async () => {
    const plan = planOf(db, first(await flowing(), "INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth)\nSELECT 'execution', 'execution.expired'"))
    expect(plan.filter((d) => d.startsWith("SCAN "))).toEqual([])
    expect(plan.find((d) => d.startsWith("SEARCH e "))).toMatch(/USING INDEX executions_(active_idx|hook_active_idx) \(.*due_at<\?\)$/)
  })

  test("止め置いた行を戻す文は、その Hook の行を送る時刻の範囲で引き、並べ替えない", async () => {
    const plan = planOf(db, first(await releasing(), "UPDATE executions SET due_at = ?2"))
    expect(plan.filter((d) => d.startsWith("SEARCH") || d.includes("TEMP B-TREE"))).toEqual([
      "SEARCH executions USING COVERING INDEX sqlite_autoindex_executions_1 (id=?)",
      "SEARCH hooks EXISTS USING INDEX sqlite_autoindex_hooks_1 (id=?)",
      "SEARCH b USING INDEX executions_hook_active_idx (hook_id=? AND status=? AND due_at<?)",
      "SEARCH b USING COVERING INDEX executions_hook_active_idx (hook_id=? AND status=? AND due_at<?)",
      "SEARCH executions USING INDEX executions_hook_active_idx (hook_id=? AND status=? AND due_at>?)",
    ])
  })
})

describe("送れない pending が溜まったとき", () => {
  const BLOCKED = 10_000

  async function timeOf(db: Database, statements: Statement[]): Promise<number> {
    const prepared = statements.map((s) => ({ statement: db.prepare(s.sql), params: s.params as (string | number | null)[] }))
    // 2乗に増えたときに試験が長く止まらないよう、2秒で測るのをやめる
    const times: number[] = []
    for (let total = 0; times.length < 30 && total < 2000; total += times[times.length - 1]) {
      db.exec("SAVEPOINT t")
      const from = performance.now()
      for (const p of prepared) p.statement.all(...p.params)
      times.push(performance.now() - from)
      db.exec("ROLLBACK TO t; RELEASE t")
    }
    for (const p of prepared) p.statement.finalize()
    return Math.min(...times)
  }

  async function pausedDatabase(count: number): Promise<{ db: Database; statements: Statement[]; due: number }> {
    const { db, exec } = migratedExecutor()
    addHook(db, { id: "h_limited" })
    addHook(db, { id: "h_other" })
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
      INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, request, created_at, updated_at)
      SELECT 'p' || i, 'h_limited', 2, i, 0, 'pending', 0, 3, ${NOW} - ${count} + i, ${NOW + DAY}, '${requestOf()}', i, i FROM n`)
    await sendDue(exec, depsOf({ t: NOW }, fakeFetch(reply(429, { "retry-after": "3600" })).fetch))
    addExecution(db, { id: "h_other:1", hook: "h_other", due: NOW + MINUTE, event: count + 1 })
    const later = NOW + 2 * MINUTE
    const seen: Statement[] = []
    const recording: Executor = { batch: (s) => (seen.push(...s), sqliteExecutor(db).batch(s)) }
    db.exec("SAVEPOINT look")
    await sendDue(recording, depsOf({ t: later }, fakeFetch().fetch))
    db.exec("ROLLBACK TO look; RELEASE look")
    return { db, statements: seen, due: (db.query(`SELECT count(*) AS n FROM executions WHERE status IN ('waiting', 'pending', 'sending') AND due_at <= ${later}`).get() as { n: number }).n }
  }

  test(`429 で止めた Hook の pending が ${BLOCKED} 行あっても、片づけと取る文の時間は、100行のときの10倍にならない`, async () => {
    const big = await pausedDatabase(BLOCKED)
    const small = await pausedDatabase(100)
    expect([big.due, small.due]).toEqual([1, 1])
    expect(big.statements.length).toBeGreaterThanOrEqual(5)
    expect((await timeOf(big.db, big.statements)) / (await timeOf(small.db, small.statements))).toBeLessThan(10)
  })

  test(`送信中の Hook に送る時刻の来た pending が ${BLOCKED} 行あっても、取る文の時間は行の数の2乗で増えない`, async () => {
    const takeFor = async (count: number) => {
      const db = migratedDatabase()
      addHook(db, { id: "h_busy" })
      addHook(db, { id: "h_other" })
      db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
        INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, request, created_at, updated_at)
        SELECT 'p' || i, 'h_busy', 2, i, 0, 'pending', 0, 3, ${NOW - 10 * MINUTE} + i, ${NOW + DAY}, '${requestOf()}', i, i FROM n`)
      addExecution(db, { id: "h_busy:sending", hook: "h_busy", status: "sending", attempts: 1, due: NOW - 1, lease: NOW + LEASE_MS, started: NOW - 1, event: count + 1 })
      addExecution(db, { id: "h_other:1", hook: "h_other", due: NOW, event: count + 2 })
      const seen: Statement[] = []
      const recording: Executor = { batch: (s) => (seen.push(...s), sqliteExecutor(db).batch(s)) }
      db.exec("SAVEPOINT look")
      await sendDue(recording, depsOf({ t: NOW }, fakeFetch().fetch))
      const sent = db.query("SELECT id FROM executions WHERE status = 'sent'").all()
      db.exec("ROLLBACK TO look; RELEASE look")
      const take = seen.find((s) => s.sql.startsWith("UPDATE executions SET status = 'sending'"))!
      return { db, take, sent }
    }
    const big = await takeFor(BLOCKED)
    const small = await takeFor(BLOCKED / 10)
    expect([big.sent, small.sent]).toEqual([[{ id: "h_other:1" }], [{ id: "h_other:1" }]])
    const ratio = (await timeOf(big.db, [big.take])) / (await timeOf(small.db, [small.take]))
    expect(ratio).toBeLessThan(40)
  })
})
