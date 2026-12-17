import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Hono } from "hono"
import type { CloudEnv } from "void"
import { POST } from "../../../routes/api/events"
import type { Statement } from "../../../src/core/types"
import type { Caller } from "../../../src/server/access"
import { checkPushEvent, normalizePush, PUSH_MAX_BYTES, pushAdapter, RESERVED_TYPE_HEADS, type PushAccepted } from "../../../src/sources/push/adapter"
import { migratedExecutor, sqliteExecutor } from "../../helpers/sqlite"

const CI: Caller = { kind: "token", id: "event.access", source: "ci" }
const PERSON: Caller = { kind: "person", id: "person@example.com", source: "manual" }
const NAMELESS: Caller = { kind: "token", id: "hook.access", source: null }
const JSON_TYPE = { "content-type": "application/json" }
const EXECUTION = "h_000000000001:7"

const minimal = { type: "ci.run.failed", deduplicationKey: "run-1234" }
const full = {
  type: "ci.run.failed",
  deduplicationKey: "run-1234",
  occurredAt: "2026-12-16T00:00:00Z",
  actor: "example",
  resource: { type: "run", externalId: "1234", title: "main", url: "https://ci.example.com/1234", state: "failed", data: { branch: "main" } },
  after: { state: "failed" },
  payload: { job: "test" },
  causedBy: EXECUTION,
}

const FORBIDDEN = { status: 403, body: { error: "forbidden: this caller cannot send events" } }
const UNSUPPORTED = { status: 415, body: { error: "content-type must be application/json" } }
const TOO_LARGE = { status: 413, body: { error: "too large" } }
const BAD_JSON = { status: 400, body: { error: "bad json" } }
const NO_CAUSE = { status: 400, body: { error: "invalid event", details: [{ path: "causedBy", message: "no such execution" }] } }
const STORED = { status: 200, body: { ok: true, stored: true } }
const DUPLICATE = { status: 200, body: { ok: true, stored: false, reason: "duplicate" } }

const problems = (value: unknown) => {
  const checked = checkPushEvent(value)
  return checked.ok ? [] : checked.problems
}
const paths = (value: unknown) => problems(value).map((p) => p.path)

function sqliteD1(db: Database): D1Database {
  const exec = sqliteExecutor(db)
  return {
    prepare: (sql: string) => ({ bind: (...params: Statement["params"]) => ({ sql, params }) }),
    batch: async (statements: Statement[]) => (await exec.batch(statements)).map((r) => ({ results: r.rows, meta: { changes: r.changes } })),
  } as unknown as D1Database
}

function addExecution(db: Database, id: string, depth: number, status = "sent") {
  db.query(
    "INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, created_at, updated_at) VALUES (?, 'h_000000000001', 1, 1, ?, ?, 1, 3, 0, 0, 0, 0)",
  ).run(id, depth, status)
}

function setup(caller: Caller | null = CI) {
  const { db } = migratedExecutor()
  const app = new Hono<CloudEnv>()
  app.use(async (c, next) => {
    if (caller) c.set("caller", caller)
    await next()
  })
  app.post("/api/events", async (c) => (await POST(c)) as Response)
  const send = async (headers: Record<string, string>, body: BodyInit | null) => {
    const res = await app.request(new Request("http://localhost/api/events", { method: "POST", headers, body, duplex: "half" } as RequestInit), undefined, { DB: sqliteD1(db) })
    return { status: res.status, body: await res.json() }
  }
  const rows = () => db.query("SELECT source, type, dedup_key, resource_id, actor, occurred_at, before, after, payload, cause_execution_id, depth FROM observation_events ORDER BY id").all()
  return { db, send, rows }
}

function unreadable() {
  const state = { pulled: false }
  const body = new ReadableStream(
    {
      pull() {
        state.pulled = true
        throw new Error("本文を読んだ")
      },
    },
    { highWaterMark: 0 },
  )
  return { body, state }
}

function endless() {
  const state = { pulls: 0 }
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulls++
        controller.enqueue(new Uint8Array(64 * 1024).fill(0x7b))
      },
    },
    { highWaterMark: 0 },
  )
  return { body, state }
}

const padded = (bytes: number) => {
  const base = JSON.stringify({ ...minimal, payload: { pad: "" } })
  return JSON.stringify({ ...minimal, payload: { pad: "a".repeat(bytes - base.length) } })
}

describe("POST /api/events が断る順", () => {
  const over = String(PUSH_MAX_BYTES + 1)
  const cases: { name: string; caller?: Caller; headers: Record<string, string>; body: string; expect: { status: number; body: unknown } }[] = [
    { name: "source の無い呼び手は、ほかが全部違っても 403", caller: NAMELESS, headers: { "content-type": "text/plain", "content-length": over }, body: "{", expect: FORBIDDEN },
    { name: "content-type が違えば、大きすぎても 415", headers: { "content-type": "text/plain", "content-length": over }, body: "{", expect: UNSUPPORTED },
    { name: "content-type が無ければ 415", headers: {}, body: JSON.stringify(minimal), expect: UNSUPPORTED },
    { name: "application/json に似た別の型は 415", headers: { "content-type": "application/jsonp" }, body: JSON.stringify(minimal), expect: UNSUPPORTED },
    { name: "content-length が上限を超えれば、JSON でなくても 413", headers: { ...JSON_TYPE, "content-length": over }, body: "{", expect: TOO_LARGE },
    { name: "本文が上限を1バイト超えれば、形が正しくても 413", headers: JSON_TYPE, body: padded(PUSH_MAX_BYTES + 1), expect: TOO_LARGE },
    { name: "JSON でなければ 400", headers: JSON_TYPE, body: "{", expect: BAD_JSON },
    { name: "本文が空なら 400", headers: JSON_TYPE, body: "", expect: BAD_JSON },
    {
      name: "形が違えば、無い実行を名乗っていても形の誤りを返す",
      headers: JSON_TYPE,
      body: JSON.stringify({ ...minimal, type: "hook.stopped", causedBy: "h_000000000001:999" }),
      expect: { status: 400, body: { error: "invalid event", details: [{ path: "type", message: 'the "hook." prefix is reserved for events the Worker writes' }] } },
    },
    { name: "無い実行を名乗れば 400", headers: JSON_TYPE, body: JSON.stringify({ ...minimal, causedBy: "h_000000000001:999" }), expect: NO_CAUSE },
    { name: "上限ちょうどの本文は受ける", headers: JSON_TYPE, body: padded(PUSH_MAX_BYTES), expect: STORED },
    { name: "charset の付いた application/json は受ける", headers: { "content-type": "Application/JSON; charset=utf-8" }, body: JSON.stringify(minimal), expect: STORED },
  ]
  for (const c of cases) {
    test(c.name, async () => {
      const { send, rows } = setup(c.caller)
      expect(await send(c.headers, c.body)).toEqual(c.expect)
      expect(rows().length).toBe(c.expect.status === 200 ? 1 : 0)
    })
  }

  test("上限ちょうどの本文は、ちょうど上限のバイト数である", () => {
    expect(Buffer.byteLength(padded(PUSH_MAX_BYTES))).toBe(PUSH_MAX_BYTES)
  })

  test("caller が無ければ 403", async () => {
    const { send } = setup(null)
    expect(await send(JSON_TYPE, JSON.stringify(minimal))).toEqual(FORBIDDEN)
  })

  test("content-length が上限を超えれば、本文を読まない", async () => {
    const { send } = setup()
    const { body, state } = unreadable()
    expect(await send({ ...JSON_TYPE, "content-length": String(PUSH_MAX_BYTES + 1) }, body)).toEqual(TOO_LARGE)
    expect(state.pulled).toBe(false)
  })

  test("content-type が違えば、本文を読まない", async () => {
    const { send } = setup()
    const { body, state } = unreadable()
    expect(await send({ "content-type": "text/plain" }, body)).toEqual(UNSUPPORTED)
    expect(state.pulled).toBe(false)
  })

  test("content-length の無い終わらない本文は、上限を超えたところで読むのをやめる", async () => {
    const { send } = setup()
    const { body, state } = endless()
    expect(await send(JSON_TYPE, body)).toEqual(TOO_LARGE)
    expect(state.pulls).toBeLessThanOrEqual(PUSH_MAX_BYTES / (64 * 1024) + 2)
  })
})

describe("POST /api/events が書く行", () => {
  test("全部のキーを書いた Event は、呼び手の source で Event と Resource になり、深さは名乗った実行に1を足す", async () => {
    const { db, send, rows } = setup()
    addExecution(db, EXECUTION, 4)
    expect(await send(JSON_TYPE, JSON.stringify(full))).toEqual(STORED)
    expect(rows()).toEqual([
      {
        source: "ci",
        type: "ci.run.failed",
        dedup_key: "run-1234",
        resource_id: "ci:1234",
        actor: "example",
        occurred_at: Date.parse("2026-12-16T00:00:00Z"),
        before: null,
        after: '{"state":"failed"}',
        payload: '{"job":"test"}',
        cause_execution_id: EXECUTION,
        depth: 5,
      },
    ])
    expect(db.query("SELECT id, source, type, external_id, title, url, state, data, created_at, updated_at FROM resources").all()).toEqual([
      {
        id: "ci:1234",
        source: "ci",
        type: "run",
        external_id: "1234",
        title: "main",
        url: "https://ci.example.com/1234",
        state: "failed",
        data: '{"branch":"main"}',
        created_at: null,
        updated_at: Date.parse("2026-12-16T00:00:00Z"),
      },
    ])
  })

  test("同じ鍵で2回送っても Event は1つで、2回目は重複と返す。重複でも前の行は変わらない", async () => {
    const { db, send, rows } = setup()
    addExecution(db, EXECUTION, 1)
    addExecution(db, "h_000000000001:8", 3)
    expect(await send(JSON_TYPE, JSON.stringify(full))).toEqual(STORED)
    expect(await send(JSON_TYPE, JSON.stringify({ ...full, causedBy: "h_000000000001:8", after: { state: "passed" } }))).toEqual(DUPLICATE)
    expect(rows()).toMatchObject([{ dedup_key: "run-1234", after: '{"state":"failed"}', cause_execution_id: EXECUTION, depth: 2 }])
  })

  test("重複でも、本文の resource は Phase 1 の ingest と同じく、時刻が古くなければ書く", async () => {
    const { db, send, rows } = setup()
    const run = (state: string) => JSON.stringify({ ...minimal, occurredAt: "2026-12-16T00:00:00Z", resource: { type: "run", externalId: "1234", state } })
    expect(await send(JSON_TYPE, run("failed"))).toEqual(STORED)
    expect(await send(JSON_TYPE, run("passed"))).toEqual(DUPLICATE)
    expect(rows().length).toBe(1)
    expect(db.query("SELECT state FROM resources WHERE id = 'ci:1234'").get()).toEqual({ state: "passed" })
  })

  test("source が違えば、同じ鍵でも別の Event になる", async () => {
    const ci = setup(CI)
    expect(await ci.send(JSON_TYPE, JSON.stringify(minimal))).toEqual(STORED)
    const deploy = await setup({ ...CI, source: "deploy" }).send(JSON_TYPE, JSON.stringify(minimal))
    expect(deploy).toEqual(STORED)
  })

  test("人が送った Event は manual になり、causedBy の無い Event の2列は NULL", async () => {
    const { send, rows } = setup(PERSON)
    expect(await send(JSON_TYPE, JSON.stringify(minimal))).toEqual(STORED)
    expect(rows()).toMatchObject([{ source: "manual", type: "ci.run.failed", resource_id: null, cause_execution_id: null, depth: null, payload: null, after: null }])
  })

  test("関連を足した、外したという Event は、トークンからも人からも送れない。ほかの manual. は送れる", async () => {
    for (const caller of [CI, PERSON]) {
      const { send, rows } = setup(caller)
      for (const type of ["manual.relation.added", "manual.relation.removed"])
        expect(await send(JSON_TYPE, JSON.stringify({ ...minimal, type }))).toEqual({
          status: 400,
          body: { error: "invalid event", details: [{ path: "type", message: 'the "manual.relation." prefix is reserved for events the Worker writes' }] },
        })
      expect(rows()).toEqual([])
      expect(await send(JSON_TYPE, JSON.stringify({ ...minimal, type: "manual.note" }))).toEqual(STORED)
      expect(rows()).toMatchObject([{ type: "manual.note" }])
    }
  })

  test("本文の source と depth は、断って何も書かない", async () => {
    const { db, send, rows } = setup()
    addExecution(db, EXECUTION, 4)
    expect(await send(JSON_TYPE, JSON.stringify({ ...full, source: "github", depth: 0 }))).toEqual({
      status: 400,
      body: {
        error: "invalid event",
        details: [
          { path: "source", message: "source is set by the service token, not by the body" },
          { path: "depth", message: "unknown key" },
        ],
      },
    })
    expect(rows()).toEqual([])
  })

  test("終わった実行と、止めた実行も名乗れる", async () => {
    const { db, send, rows } = setup()
    for (const [i, status] of ["sent", "failed", "cancelled", "expired", "skipped"].entries()) {
      addExecution(db, `h_000000000001:${i}`, i, status)
      expect(await send(JSON_TYPE, JSON.stringify({ ...minimal, deduplicationKey: `k-${i}`, causedBy: `h_000000000001:${i}` }))).toEqual(STORED)
    }
    expect(rows().map((r: any) => r.depth)).toEqual([1, 2, 3, 4, 5])
  })

  test("形の違う causedBy は、DB を引かずに断る", async () => {
    const { send, rows } = setup()
    for (const causedBy of [7, "", {}, [EXECUTION], true])
      expect(await send(JSON_TYPE, JSON.stringify({ ...minimal, causedBy }))).toEqual({
        status: 400,
        body: { error: "invalid event", details: [{ path: "causedBy", message: "must be an execution id string or null" }] },
      })
    expect(await send(JSON_TYPE, JSON.stringify({ ...minimal, causedBy: null }))).toEqual(STORED)
    expect(rows()).toMatchObject([{ cause_execution_id: null, depth: null }])
  })
})

describe("checkPushEvent", () => {
  test("Worker が自分で書く type の頭は、大文字と小文字を問わず断る", () => {
    expect(RESERVED_TYPE_HEADS).toEqual(["github", "schedule", "watch", "hook", "execution", "intervention", "judgment", "gmail", "gcal", "meeting", "slack", "freee", "source", "manual.relation."])
    const fromSources = ["gmail.thread.received", "GCal.event.created", "meeting.transcript.ready", "slack.message.posted", "freee.deal.settled", "source.stopped", "Source"]
    for (const type of ["github.issue.opened", "github", "GitHub.issue.opened", "hook.stopped", "HOOK.stopped", "hook", "schedule.triggered", "watch.changed", "watch.", "execution.succeeded", "Execution.failed", "execution", "intervention.resolved", "INTERVENTION.requested", "intervention", "manual.relation.added", "manual.relation.removed", "Manual.Relation.added", ...fromSources])
      expect({ type, paths: paths({ ...minimal, type }) }).toEqual({ type, paths: ["type"] })
  })

  test("予約の名前で始まるだけの別の頭は通す", () => {
    for (const type of ["ci.run.failed", "githubx.issue.opened", "github-ci.run", "hooks.stopped", "executions.done", "ci.execution.succeeded", "interventions.resolved", "manual.note", "manual", "manual.relation", "manual.relations.added", "ci.manual.relation.added", "watcher.changed", "ci.github.opened", "deploy", "sources.changed", "slacker.posted", "ci.slack.posted"]) expect({ type, paths: paths({ ...minimal, type }) }).toEqual({ type, paths: [] })
  })

  test("必ず要るのは type と deduplicationKey で、空の文字列と文字列でない値は断る", () => {
    expect(checkPushEvent(minimal)).toEqual({
      ok: true,
      value: { type: "ci.run.failed", deduplicationKey: "run-1234", occurredAt: null, actor: null, resource: null, after: null, payload: null, causedBy: null },
    })
    expect(problems({})).toEqual([
      { path: "type", message: "is required" },
      { path: "deduplicationKey", message: "is required" },
    ])
    expect(problems({ type: "", deduplicationKey: 1234 })).toEqual([
      { path: "type", message: "must be a non-empty string" },
      { path: "deduplicationKey", message: "must be a non-empty string" },
    ])
  })

  test("本文は JSON の object", () => {
    for (const value of [null, [], "ci.run.failed", 1]) expect(problems(value)).toEqual([{ path: "", message: "must be a JSON object" }])
  })

  test("知らないキーは、本文でも resource でも断る", () => {
    expect(paths({ ...minimal, before: { state: "open" }, id: 1, source: "ci", resource: { type: "run", externalId: "1", source: "ci" } })).toEqual(["before", "id", "source", "resource.source"])
    expect(problems({ ...minimal, resource: { type: "run", externalId: "1", source: "ci" } })).toEqual([{ path: "resource.source", message: "unknown key" }])
  })

  test("occurredAt は時差の付いた ISO 8601 だけを受ける", () => {
    expect((checkPushEvent({ ...minimal, occurredAt: "2026-12-16T09:00:00+09:00" }) as { value: PushAccepted }).value.occurredAt).toBe(Date.parse("2026-12-16T00:00:00Z"))
    expect((checkPushEvent({ ...minimal, occurredAt: "2026-12-16T00:00:00.123Z" }) as { value: PushAccepted }).value.occurredAt).toBe(Date.parse("2026-12-16T00:00:00Z") + 123)
    expect((checkPushEvent({ ...minimal, occurredAt: null }) as { value: PushAccepted }).value.occurredAt).toBeNull()
    for (const occurredAt of ["2026-12-16", "2026-12-16T00:00:00", "Dec 16 2026", "2026-13-40T00:00:00Z", "2026-12-16T00:00:00.1234Z", 1_765_843_200_000, ""])
      expect({ occurredAt, paths: paths({ ...minimal, occurredAt }) }).toEqual({ occurredAt, paths: ["occurredAt"] })
  })

  test("resource は type と externalId が要り、url は http か https だけ、data は object", () => {
    expect(paths({ ...minimal, resource: {} })).toEqual(["resource.type", "resource.externalId"])
    expect(paths({ ...minimal, resource: "run" })).toEqual(["resource"])
    expect(paths({ ...minimal, resource: { type: "run", externalId: "1", url: "javascript:alert(1)" } })).toEqual(["resource.url"])
    expect(paths({ ...minimal, resource: { type: "run", externalId: "1", url: "/runs/1" } })).toEqual(["resource.url"])
    expect(paths({ ...minimal, resource: { type: "run", externalId: "1", data: [1] } })).toEqual(["resource.data"])
    expect(paths({ ...minimal, resource: { type: "run", externalId: "1", title: 1, state: false } })).toEqual(["resource.title", "resource.state"])
    expect((checkPushEvent({ ...minimal, resource: { type: "run", externalId: "1" } }) as { value: PushAccepted }).value.resource).toEqual({
      type: "run",
      externalId: "1",
      title: null,
      url: null,
      state: null,
      data: {},
    })
  })

  test("after と payload は object か null、actor は文字列か null", () => {
    expect(paths({ ...minimal, after: ["failed"], payload: "test", actor: 1 })).toEqual(["actor", "after", "payload"])
    expect(paths({ ...minimal, after: null, payload: null, actor: null })).toEqual([])
  })

  test("誤りは全部を一度に返す", () => {
    expect(paths({ type: "github.push", occurredAt: "yesterday", resource: { type: "run" }, after: 1, causedBy: 2, depth: 0 })).toEqual([
      "depth",
      "type",
      "deduplicationKey",
      "occurredAt",
      "resource.externalId",
      "after",
      "causedBy",
    ])
  })
})

describe("pushAdapter", () => {
  test("accept は route と同じ順で断り、source を本文から取らない", async () => {
    const adapter = pushAdapter("ci")
    const accept = (headers: Record<string, string>, body: string) => adapter.accept({ headers: new Headers(headers), body }, undefined)
    expect(await accept({}, "{")).toEqual({ ok: false, rejection: UNSUPPORTED })
    expect(await accept(JSON_TYPE, padded(PUSH_MAX_BYTES + 1))).toEqual({ ok: false, rejection: TOO_LARGE })
    expect(await accept(JSON_TYPE, "{")).toEqual({ ok: false, rejection: BAD_JSON })
    expect(adapter.id).toBe("ci")
    expect(adapter.statesKeptOnTie).toBeUndefined()
  })

  test("normalize は occurredAt が無ければ受けた時刻にし、Resource の更新時刻を Event の時刻にする", () => {
    const value = (checkPushEvent({ ...full, occurredAt: undefined, causedBy: undefined }) as { value: PushAccepted }).value
    const observation = normalizePush(value, 9_000)
    expect(observation.events).toEqual([
      { type: "ci.run.failed", dedupKey: "run-1234", resourceExternalId: "1234", actor: "example", occurredAt: 9_000, before: null, after: { state: "failed" }, payload: '{"job":"test"}' },
    ])
    expect("causedBy" in observation.events[0]).toBe(false)
    expect(observation.resources).toEqual([
      { type: "run", externalId: "1234", title: "main", url: "https://ci.example.com/1234", state: "failed", data: { branch: "main" }, createdAt: null, updatedAt: 9_000 },
    ])
  })

  test("遅れて届いた古い Event は、Resource の新しい状態を上書きしない", async () => {
    const { db, send } = setup()
    const at = (occurredAt: string, state: string, key: string) => JSON.stringify({ ...minimal, deduplicationKey: key, occurredAt, resource: { type: "run", externalId: "1234", state } })
    expect(await send(JSON_TYPE, at("2026-12-16T00:05:00Z", "passed", "k-2"))).toEqual(STORED)
    expect(await send(JSON_TYPE, at("2026-12-16T00:00:00Z", "failed", "k-1"))).toEqual(STORED)
    expect(db.query("SELECT state FROM resources WHERE id = 'ci:1234'").get()).toEqual({ state: "passed" })
  })
})
