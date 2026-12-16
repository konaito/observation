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
import * as intervention from "../routes/api/interventions/[id]"
import * as interventionRespond from "../routes/api/interventions/[id]/respond"
import * as interventions from "../routes/api/interventions/index"
import type { HookDefinition, Track } from "../src/core/hooks/types"
import { ANSWER_WITHIN_MS } from "../src/core/interventions"
import { purgeExpired } from "../src/core/retention"
import type { Caller } from "../src/server/access"
import { tick } from "../src/server/tick"
import { migratedDatabase, sqliteD1, sqliteExecutor } from "./helpers/sqlite"

const SECRET = "s3cr3t-value"
const DAY = 24 * 60 * 60_000
const FIRST: Caller = { kind: "person", id: "first@example.com", source: "manual" }
const SECOND: Caller = { kind: "person", id: "second@example.com", source: "manual" }
const TOKEN: Caller = { kind: "token", id: "example.access", source: null }
const DECISIONS = ["approve", "reject", "answer", "dismiss"]

const guarded: HookDefinition["action"] = {
  type: "http",
  target: "guarded",
  method: "POST",
  path: "/runs",
  headers: { authorization: "Bearer {{secret.token}}" },
  body: { text: "{{event.after.title}}" },
}
const open: HookDefinition["action"] = { ...guarded, target: "open" }
const track: Track = { id: "id", path: "/runs/{{run.id}}", state: "state", states: { running: ["running"], needs_input: ["asking"], succeeded: ["done"], failed: ["failed"] }, url: "url", artifactUrls: ["pr"], question: "ask" }
const definition: HookDefinition = { name: "example", trigger: { event: "test.thing.updated" }, conditions: [], action: guarded }

const ROUTES = {
  "/api/hooks": hooks,
  "/api/hooks/:id": hook,
  "/api/hooks/:id/test": hookTest,
  "/api/hooks/:id/run": hookRun,
  "/api/executions": executions,
  "/api/executions/:id": execution,
  "/api/executions/:id/retry": executionRetry,
  "/api/interventions": interventions,
  "/api/interventions/:id": intervention,
  "/api/interventions/:id/respond": interventionRespond,
}

const spies: { mockRestore: () => void }[] = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

function addEvent(db: Database, { resourceId = null, depth = 0, title = "例" }: { resourceId?: string | null; depth?: number; title?: string } = {}): number {
  return Number(
    db
      .prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at, after, depth) VALUES ('test', 'test.thing.updated', ?, ?, 0, ?, ?, ?)")
      .run(crypto.randomUUID(), resourceId, Date.now(), JSON.stringify({ title }), depth).lastInsertRowid,
  )
}

function api(more: Record<string, string> = {}) {
  const db = migratedDatabase()
  const { binding, batches } = sqliteD1(db)
  const bindings = {
    ...more,
    DB: binding,
    HOOK_TARGETS: JSON.stringify({ guarded: { origin: "https://guarded.example.com", approval: true }, open: { origin: "https://open.example.com" } }),
    HOOK_SECRETS: JSON.stringify({ guarded: { token: SECRET }, open: { token: SECRET } }),
    ACCESS_EVENT_CLIENTS: "a.access=test",
  }
  const appFor = (caller: Caller) => {
    const app = new Hono()
    app.use(async (c, next) => {
      c.set("caller" as never, caller as never)
      await next()
    })
    for (const [path, handlers] of Object.entries(ROUTES)) for (const [method, handler] of Object.entries(handlers)) app.on(method, path, handler as unknown as Handler)
    return app
  }
  const call = async (method: string, path: string, body?: unknown, caller: Caller = FIRST) => {
    const response = await appFor(caller).request(`/api${path}`, { method, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }, bindings)
    const text = await response.text()
    expect(text).not.toContain(SECRET)
    return { status: response.status, body: JSON.parse(text) as any }
  }
  const respond = (id: string, body: unknown, caller?: Caller) => call("POST", `/interventions/${id}/respond`, body, caller)
  const makeHook = async (changes: Partial<HookDefinition> = {}): Promise<string> => (await call("POST", "/hooks", { definition: { ...definition, ...changes }, enabled: true })).body.hook.id
  const run = (hookId: string, event?: Parameters<typeof addEvent>[1], caller?: Caller) => call("POST", `/hooks/${hookId}/run`, { eventId: addEvent(db, event) }, caller)
  const askApproval = async (changes?: Partial<HookDefinition>, event?: Parameters<typeof addEvent>[1]) => {
    const hookId = await makeHook(changes)
    const executionId: string = (await run(hookId, event)).body.execution.id
    return { hookId, executionId, id: `${executionId}:approval` }
  }
  /** 頼んだ仕事が state のときの tick。返すのは、宛先に届いた要求 */
  const tickWith = async (state: string): Promise<{ method: string; url: string; body: unknown }[]> => {
    const sent: { method: string; url: string; body: unknown }[] = []
    const answer = { state, url: "https://open.example.com/t/7", pr: "https://open.example.com/pr/1", ...(state === "asking" && { ask: "どちらにするか" }) }
    const fake = async (url: string, { method = "GET", body }: RequestInit) => {
      sent.push({ method, url, body: body ? JSON.parse(String(body)) : null })
      return method === "GET" ? Response.json(answer) : Response.json({ id: "7" }, { status: 202 })
    }
    const spy = spyOn(globalThis, "fetch").mockImplementation(fake as unknown as typeof fetch)
    try {
      await tick(bindings, Date.now())
    } finally {
      spy.mockRestore()
    }
    expect(db.query("SELECT last_error FROM jobs WHERE name = 'tick'").get()).toEqual({ last_error: null })
    return sent
  }
  let asked = 0
  const askAfterResult = async (kind: "question" | "review", event?: Parameters<typeof addEvent>[1]) => {
    // 同じ宛先の同じ path の結果は1つの Event になるので、頼むたびに path を変える
    const path = `/asks/${++asked}/{{run.id}}`
    const hookId = await makeHook({ action: { ...open, track: { ...track, path } }, policy: { review: true } })
    const executionId: string = (await run(hookId, event)).body.execution.id
    // run に渡した Event を、次の tick の判定がもう一度拾わないようにする
    db.exec("UPDATE hooks SET after_event_id = (SELECT max(id) FROM observation_events)")
    await tickWith("running")
    db.prepare("UPDATE executions SET check_at = 1 WHERE id = ?").run(executionId)
    await tickWith(kind === "question" ? "asking" : "done")
    return { hookId, executionId, id: `${executionId}:${kind}` }
  }
  return { db, batches, call, respond, makeHook, run, askApproval, askAfterResult, tickWith }
}

const rowsOf = (db: Database) => Object.fromEntries(["interventions", "executions", "observation_events"].map((table) => [table, db.query(`SELECT * FROM ${table} ORDER BY rowid`).all()]))
const eventsOf = (db: Database, type: string) =>
  (db.query("SELECT resource_id, actor, after, cause_execution_id, depth FROM observation_events WHERE source = 'intervention' AND type = ? ORDER BY id").all(type) as { after: string; cause_execution_id: string }[]).map((e) => ({ ...e, after: JSON.parse(e.after) }))
const idsIn = (reply: { status: number; body: any }) => {
  expect(reply.status).toBe(200)
  return (reply.body.interventions as { id: string }[]).map((i) => i.id)
}
const pathsIn = (reply: { status: number; body: any }) => {
  expect([reply.status, typeof reply.body.error]).toEqual([400, "string"])
  return (reply.body.details as { path: string }[]).map((d) => d.path)
}

describe("GET /api/interventions", () => {
  test("既定は pending を、作った順でなく期限の近い順に返す", async () => {
    const { db, call, askApproval } = api()
    const [late, soon, middle] = [await askApproval(), await askApproval(), await askApproval()]
    for (const [{ id }, days] of [[late, 6], [soon, 1], [middle, 3]] as const) db.prepare("UPDATE interventions SET expires_at = ? WHERE id = ?").run(Date.now() + days * DAY, id)
    expect(idsIn(await call("GET", "/interventions"))).toEqual([soon.id, middle.id, late.id])
    expect(idsIn(await call("GET", "/interventions?status=pending"))).toEqual([soon.id, middle.id, late.id])
    expect(idsIn(await call("GET", "/interventions?limit=2"))).toEqual([soon.id, middle.id])
  })

  test("status で絞り、作った時刻の新しい順に返す。表の行がまだ pending でも、期限切れと取り消しを見分ける", async () => {
    const { db, call, respond, askApproval } = api()
    const asked = { approved: await askApproval(), expired: await askApproval(), waiting: await askApproval(), cancelled: await askApproval(), rejected: await askApproval() }
    await respond(asked.approved.id, { decision: "approve" })
    await respond(asked.rejected.id, { decision: "reject" })
    await call("PATCH", `/hooks/${asked.cancelled.hookId}`, { version: 1, enabled: false })
    db.prepare("UPDATE interventions SET expires_at = ? WHERE id = ?").run(Date.now() - 1, asked.expired.id)
    const newestFirst = [asked.approved, asked.waiting, asked.rejected, asked.expired, asked.cancelled].map((a) => a.id)
    newestFirst.forEach((id, i) => db.prepare("UPDATE interventions SET created_at = ? WHERE id = ?").run(Date.now() - i * 1_000, id))
    expect(db.query("SELECT DISTINCT status FROM interventions WHERE id IN (?, ?)").all(asked.expired.id, asked.cancelled.id)).toEqual([{ status: "pending" }])

    expect(idsIn(await call("GET", "/interventions"))).toEqual([asked.waiting.id])
    expect(idsIn(await call("GET", "/interventions?status=resolved"))).toEqual([asked.approved.id, asked.rejected.id])
    expect(idsIn(await call("GET", "/interventions?status=expired"))).toEqual([asked.expired.id])
    expect(idsIn(await call("GET", "/interventions?status=cancelled"))).toEqual([asked.cancelled.id])
    expect(idsIn(await call("GET", "/interventions?status=all"))).toEqual(newestFirst)
    expect(idsIn(await call("GET", "/interventions?status=all&limit=2"))).toEqual(newestFirst.slice(0, 2))
    for (const status of ["expired", "cancelled"] as const) expect((await call("GET", `/interventions/${asked[status].id}`)).body.intervention).toMatchObject({ status, decision: null, respondedAt: null })
  })

  test("limit は既定50、最大200。範囲の外と、知らない status は400", async () => {
    const { db, call, askAfterResult } = api()
    const { executionId } = await askAfterResult("question")
    db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 210)
      INSERT INTO interventions (id, execution_id, kind, status, created_at, expires_at) SELECT 'x' || i, ?, 'question', 'pending', ?, ? + i FROM n`).run(executionId, Date.now(), Date.now() + DAY)
    for (const status of ["pending", "all"]) {
      expect(idsIn(await call("GET", `/interventions?status=${status}`))).toHaveLength(50)
      expect(idsIn(await call("GET", `/interventions?status=${status}&limit=200`))).toHaveLength(200)
      expect(idsIn(await call("GET", `/interventions?status=${status}&limit=1`))).toHaveLength(1)
    }
    for (const limit of ["0", "201", "-1", "1.5", "x", ""]) expect([limit, pathsIn(await call("GET", `/interventions?limit=${limit}`))]).toEqual([limit, ["limit"]])
    for (const status of ["done", "PENDING", ""]) expect([status, pathsIn(await call("GET", `/interventions?status=${status}`))]).toEqual([status, ["status"]])
    expect(pathsIn(await call("GET", "/interventions?status=done&limit=0"))).toEqual(["limit", "status"])
  })
})

describe("GET /api/interventions/:id", () => {
  test("承認は、送る要求、Resource、作った版といまの版を返す。id の : を %3A にした path でも引け、トークンも読める", async () => {
    const { db, call, askApproval } = api()
    db.exec("INSERT INTO resources (id, source, type, external_id, title, url, state, data, created_at, updated_at, observed_at) VALUES ('test:acme/app#12', 'test', 'thing', 'acme/app#12', '例の題', 'https://example.com/12', 'open', '{}', 1, 1, 1)")
    const { hookId, executionId, id } = await askApproval({}, { resourceId: "test:acme/app#12", title: "例の中身" })
    const row = db.query("SELECT created_at, expires_at FROM interventions").get() as { created_at: number; expires_at: number }
    expect(row.expires_at - row.created_at).toBe(7 * DAY)
    const expected = {
      id: `${executionId}:approval`,
      kind: "approval",
      status: "pending",
      title: "example: 例の題",
      question: null,
      executionId,
      hook: { id: hookId, name: "example", version: 1, currentVersion: 1 },
      resource: { id: "test:acme/app#12", source: "test", title: "例の題", url: "https://example.com/12" },
      request: { target: "guarded", method: "POST", path: "/runs", headers: { authorization: "Bearer {{secret.token}}" }, body: { text: "例の中身" }, acceptStatus: [], untrusted: ["/text"] },
      runId: null,
      runState: null,
      sessionUrl: null,
      artifactUrls: [],
      createdAt: new Date(row.created_at).toISOString(),
      expiresAt: new Date(row.expires_at).toISOString(),
      decision: null,
      text: null,
      respondedBy: null,
      respondedAt: null,
    }
    for (const path of [id, encodeURIComponent(id)]) for (const caller of [FIRST, TOKEN]) expect(await call("GET", `/interventions/${path}`, undefined, caller)).toEqual({ status: 200, body: { intervention: expected } })
    expect(await call("GET", "/interventions", undefined, TOKEN)).toEqual({ status: 200, body: { interventions: [expected] } })

    await call("PATCH", `/hooks/${hookId}`, { version: 1, definition: { ...definition, name: "直した", action: { ...guarded, path: "/other" } } })
    expect((await call("GET", `/interventions/${id}`)).body.intervention).toEqual({ ...expected, hook: { ...expected.hook, currentVersion: 2 } })
    await call("DELETE", `/hooks/${hookId}`)
    expect((await call("GET", `/interventions/${id}`)).body.intervention).toEqual({ ...expected, status: "cancelled", hook: { ...expected.hook, currentVersion: null } })
  })

  test("Resource の題が無ければ、title は Hook の名前だけにする", async () => {
    const { call, askApproval } = api()
    const alone = await askApproval()
    const unread = await askApproval({}, { resourceId: "test:acme/app#13" })
    expect((await call("GET", `/interventions/${alone.id}`)).body.intervention).toMatchObject({ title: "example", resource: null })
    expect((await call("GET", `/interventions/${unread.id}`)).body.intervention).toMatchObject({ title: "example", resource: { id: "test:acme/app#13", title: null, url: null } })
  })

  test("質問と確認は request を返さず、頼んだ仕事の id、状態、URL を返す", async () => {
    const { call, askAfterResult } = api()
    const run = { request: null, runId: "7", sessionUrl: "https://open.example.com/t/7", artifactUrls: ["https://open.example.com/pr/1"] }
    const question = await askAfterResult("question")
    expect((await call("GET", `/interventions/${question.id}`)).body.intervention).toMatchObject({ ...run, kind: "question", question: "どちらにするか", runState: "needs_input" })
    const review = await askAfterResult("review")
    expect((await call("GET", `/interventions/${review.id}`)).body.intervention).toMatchObject({ ...run, kind: "review", question: null, runState: "succeeded" })
    expect((await call("GET", `/executions/${question.executionId}`)).body.execution.request).toMatchObject({ target: "open" })
  })

  test("無い id は404", async () => {
    const { call, askApproval } = api()
    const { executionId } = await askApproval()
    for (const id of ["none", executionId, `${executionId}:question`]) expect([id, (await call("GET", `/interventions/${id}`)).status]).toEqual([id, 404])
  })
})

describe("POST /api/interventions/:id/respond", () => {
  test("人が approve すると、実行は承認済みの pending になり、送る期限が答えた時刻の24時間後になる", async () => {
    const { call, respond, askApproval } = api()
    const { executionId, id } = await askApproval()
    const waiting = (await call("GET", `/executions/${executionId}`)).body.execution
    const reply = await respond(id, { decision: "approve" })
    expect(reply).toMatchObject({ status: 200, body: { intervention: { id, status: "resolved", decision: "approve", text: null, respondedBy: "first@example.com" } } })
    const { respondedAt } = reply.body.intervention
    expect(new Date(respondedAt).toISOString()).toBe(respondedAt)
    expect(await call("GET", `/interventions/${id}`)).toEqual(reply)
    expect((await call("GET", `/executions/${executionId}`)).body.execution).toEqual({
      ...waiting,
      status: "pending",
      approval: "approved",
      dueAt: respondedAt,
      expiresAt: new Date(Date.parse(respondedAt) + DAY).toISOString(),
      updatedAt: respondedAt,
    })
  })

  test("人が reject すると、実行は rejected_by_person で取り消される", async () => {
    const { call, respond, askApproval } = api()
    const { executionId, id } = await askApproval()
    const reply = await respond(id, { decision: "reject", text: null })
    expect(reply).toMatchObject({ status: 200, body: { intervention: { status: "resolved", decision: "reject", respondedBy: "first@example.com" } } })
    expect((await call("GET", `/executions/${executionId}`)).body.execution).toMatchObject({ status: "cancelled", approval: "rejected", errorCode: "rejected_by_person", finishedAt: reply.body.intervention.respondedAt })
  })

  test("トークンは、どの種類のどの decision でも403で、何も書かない", async () => {
    const { db, respond, askApproval, askAfterResult } = api()
    const asked = [await askApproval(), await askAfterResult("question"), await askAfterResult("review")]
    const before = rowsOf(db)
    for (const { id } of asked) {
      for (const decision of DECISIONS) {
        const reply = await respond(id, { decision, text: "答え" }, TOKEN)
        expect([id, decision, reply.status, Object.keys(reply.body)]).toEqual([id, decision, 403, ["error"]])
      }
    }
    expect(rowsOf(db)).toEqual(before)
  })

  test("形の違う本文と、種類に合わない decision は400で、場所を返し、何も書かない", async () => {
    const { db, respond, askApproval, askAfterResult } = api()
    const ids = { approval: (await askApproval()).id, question: (await askAfterResult("question")).id, review: (await askAfterResult("review")).id }
    const before = rowsOf(db)
    const cases: [kind: keyof typeof ids, body: unknown, paths: string[]][] = [
      ["approval", { decision: "approve", comment: "x" }, ["comment"]],
      ["approval", {}, ["decision"]],
      ["approval", { decision: "approved" }, ["decision"]],
      ["approval", { decision: ["approve"] }, ["decision"]],
      ["approval", { decision: "approve", text: 1 }, ["text"]],
      ["approval", { decision: "approve", text: "𠮷".repeat(10_001) }, ["text"]],
      ["approval", { decision: "yes", text: 1, by: "x" }, ["by", "decision", "text"]],
      ["approval", "null", [""]],
      ["approval", [], [""]],
      ["approval", { decision: "answer", text: "答え" }, ["decision"]],
      ["approval", { decision: "dismiss" }, ["decision"]],
      ["review", { decision: "answer", text: "答え" }, ["decision"]],
      ["question", { decision: "approve" }, ["decision"]],
      ["question", { decision: "reject" }, ["decision"]],
      ["question", { decision: "answer" }, ["text"]],
      ["question", { decision: "answer", text: null }, ["text"]],
      ["question", { decision: "answer", text: " \n" }, ["text"]],
      ["question", { decision: "answer", text: "𠮷".repeat(10_001) }, ["text"]],
    ]
    for (const [kind, body, paths] of cases) expect([kind, body, pathsIn(await respond(ids[kind], body))]).toEqual([kind, body, paths])
    expect((await respond(ids.approval, "{")).status).toBe(400)
    expect(rowsOf(db)).toEqual(before)
  })

  test("text は10,000文字まで通り、dismiss には要らない", async () => {
    const { db, respond, askApproval, askAfterResult } = api()
    const longest = "𠮷".repeat(10_000)
    for (const [{ id }, decision] of [[await askApproval(), "approve"], [await askAfterResult("question"), "answer"]] as const) {
      expect((await respond(id, { decision, text: longest })).status).toBe(200)
      expect(db.query("SELECT text FROM interventions WHERE id = ?").get(id)).toEqual({ text: longest })
    }
    expect(await respond((await askAfterResult("question")).id, { decision: "dismiss" })).toMatchObject({ status: 200, body: { intervention: { decision: "dismiss", text: null } } })
  })

  test("無い id は404で、何も書かない", async () => {
    const { db, respond, askApproval } = api()
    const { executionId } = await askApproval()
    const before = rowsOf(db)
    for (const id of ["none", executionId, `${executionId}:review`]) expect([id, (await respond(id, { decision: "approve" })).status]).toEqual([id, 404])
    expect(rowsOf(db)).toEqual(before)
  })

  for (const [first, second] of [["approve", "reject"], ["reject", "approve"], ["approve", "approve"]]) {
    test(`先の人が ${first} した後の ${second} は409で、先の人の答えを返し、何も書かない`, async () => {
      const { db, respond, askApproval } = api()
      const { id } = await askApproval()
      const accepted = await respond(id, { decision: first, text: "先の答え" }, FIRST)
      expect(accepted.status).toBe(200)
      const before = rowsOf(db)
      const late = await respond(id, { decision: second, text: "後の答え" }, SECOND)
      expect(late).toEqual({ status: 409, body: { error: expect.any(String), intervention: accepted.body.intervention } })
      expect(late.body.intervention).toMatchObject({ decision: first, text: "先の答え", respondedBy: "first@example.com" })
      expect(rowsOf(db)).toEqual(before)
    })
  }

  for (const decisions of [["approve", "reject"], ["reject", "approve"], ["approve", "approve"]]) {
    test(`2人が同時に ${decisions.join(" と ")} を送っても、通るのは1人だけで、実行と Event はその答えに合う`, async () => {
      const { db, batches, call, respond, askApproval } = api()
      const { executionId, id } = await askApproval()
      batches.length = 0
      const replies = await Promise.all([respond(id, { decision: decisions[0] }, FIRST), respond(id, { decision: decisions[1] }, SECOND)])
      const bothReadBeforeWriting = batches.map((statements) => statements.some(({ sql }) => sql.startsWith("UPDATE")))
      expect(bothReadBeforeWriting).toEqual([false, false, true, true])
      expect(replies.map((r) => r.status).sort()).toEqual([200, 409])

      const accepted = replies.find((r) => r.status === 200)!.body.intervention
      const winner = replies[0].status === 200 ? { decision: decisions[0], by: "first@example.com" } : { decision: decisions[1], by: "second@example.com" }
      expect(accepted).toMatchObject({ decision: winner.decision, respondedBy: winner.by })
      expect(replies.find((r) => r.status === 409)!.body.intervention).toEqual(accepted)
      expect((await call("GET", `/executions/${executionId}`)).body.execution).toMatchObject(winner.decision === "approve" ? { status: "pending", approval: "approved" } : { status: "cancelled", approval: "rejected" })
      expect(eventsOf(db, "intervention.resolved")).toMatchObject([{ actor: winner.by, after: { decision: winner.decision } }])
    })
  }

  test("質問も、先に答えた1人だけが通る", async () => {
    const { db, respond, askAfterResult } = api()
    const { id } = await askAfterResult("question")
    expect((await respond(id, { decision: "answer", text: "左" }, FIRST)).status).toBe(200)
    const before = rowsOf(db)
    expect(await respond(id, { decision: "dismiss" }, SECOND)).toMatchObject({ status: 409, body: { intervention: { decision: "answer", text: "左", respondedBy: "first@example.com" } } })
    expect(rowsOf(db)).toEqual(before)
  })

  test("Hook を止めるか消すかした後の承認は409で、実行は取り消されたまま", async () => {
    const { db, call, respond, askApproval } = api()
    for (const close of [(hookId: string) => call("PATCH", `/hooks/${hookId}`, { version: 1, enabled: false }), (hookId: string) => call("DELETE", `/hooks/${hookId}`)]) {
      const { hookId, executionId, id } = await askApproval()
      expect((await close(hookId)).status).toBe(200)
      const before = rowsOf(db)
      expect(await respond(id, { decision: "approve" })).toMatchObject({ status: 409, body: { error: expect.any(String), intervention: { id, status: "cancelled", decision: null } } })
      expect(rowsOf(db)).toEqual(before)
      expect((await call("GET", `/executions/${executionId}`)).body.execution).toMatchObject({ status: "cancelled", approval: "pending", errorCode: "hook_stopped" })
    }
    expect(eventsOf(db, "intervention.resolved")).toEqual([])
  })

  test("実行が承認待ちのまま残っていても、Hook が止まっていれば承認は409", async () => {
    const { db, respond, askApproval } = api()
    const { hookId, id } = await askApproval()
    db.prepare("UPDATE hooks SET enabled = 0 WHERE id = ?").run(hookId)
    const before = rowsOf(db)
    for (const decision of ["approve", "reject"]) expect(await respond(id, { decision })).toMatchObject({ status: 409, body: { intervention: { status: "pending", decision: null } } })
    expect(rowsOf(db)).toEqual(before)
  })

  test("期限の切れた介入への答えは、種類によらず409", async () => {
    const { db, respond, askApproval, askAfterResult } = api()
    const asked = [[await askApproval(), { decision: "approve" }], [await askAfterResult("review"), { decision: "approve" }], [await askAfterResult("question"), { decision: "answer", text: "左" }]] as const
    db.prepare("UPDATE interventions SET expires_at = ?").run(Date.now() - 1)
    const before = rowsOf(db)
    for (const [{ id }, body] of asked) expect(await respond(id, body)).toMatchObject({ status: 409, body: { intervention: { id, status: "expired", decision: null } } })
    expect(rowsOf(db)).toEqual(before)
  })

  test("答えは intervention.resolved の Event になり、深さは元の Event によらず0になる", async () => {
    const { db, respond, askApproval, askAfterResult } = api()
    const event = { depth: 2, resourceId: "test:acme/app#12" }
    const approval = await askApproval({}, event)
    const question = await askAfterResult("question", event)
    expect(eventsOf(db, "intervention.requested")).toMatchObject([{ depth: 3, after: { kind: "approval" } }, { depth: 3, after: { kind: "question" } }])
    await respond(approval.id, { decision: "approve", text: "よい" }, SECOND)
    await respond(question.id, { decision: "answer", text: "左" }, FIRST)
    const resolved = (asked: typeof approval, actor: string, after: Record<string, unknown>) => ({
      resource_id: event.resourceId,
      actor,
      cause_execution_id: asked.executionId,
      depth: 0,
      after: { interventionId: asked.id, executionId: asked.executionId, hookId: asked.hookId, hookName: "example", ...after },
    })
    expect(eventsOf(db, "intervention.resolved")).toEqual([
      resolved(approval, "second@example.com", { kind: "approval", question: null, runId: null, url: null, artifactUrls: [], decision: "approve", text: "よい" }),
      resolved(question, "first@example.com", { kind: "question", question: "どちらにするか", runId: "7", url: "https://open.example.com/t/7", artifactUrls: ["https://open.example.com/pr/1"], decision: "answer", text: "左" }),
    ])
  })
})

describe.each([
  ["残っている", false],
  ["保持期間を過ぎて消えた", true],
])("API で作った Hook の仕事が終わってから、人が答えて次の Hook が動くまで。きっかけの Event が%sとき", (_, purged) => {
  const MINUTE = 60_000
  const RESOURCE = purged ? null : "test:acme/app#12"
  const ORIGIN = "https://open.example.com"

  /** 頼んで、running を1回読んだところまで進める */
  async function asked() {
    const a = api()
    const clock = { now: Date.now() }
    spies.push(spyOn(Date, "now").mockImplementation(() => clock.now))
    const worker = await a.makeHook({ name: "頼む", action: { ...open, track }, policy: { review: true } })
    const asking = { kind: "{{event.after.kind}}", run: "{{event.after.runId}}" }
    const bodies = { "intervention.requested": asking, "intervention.expired": asking, "intervention.resolved": { ...asking, decision: "{{event.after.decision}}", text: "{{event.after.text}}" } }
    for (const [type, body] of Object.entries(bodies)) await a.makeHook({ name: type, trigger: { event: type }, action: { ...open, path: `/${type}`, body } })
    addEvent(a.db, { resourceId: "test:acme/app#12" })
    const next = async (state: string, after = MINUTE) => {
      clock.now += after
      return (await a.tickWith(state)).map(({ method, url, body }) => [method, url.slice(ORIGIN.length), body])
    }
    expect(await next("running", 0)).toEqual([["POST", "/runs", { text: "例" }]])
    expect(await next("running")).toEqual([["GET", "/runs/7", null]])
    if (purged) {
      a.db.exec("UPDATE observation_events SET received_at = 0 WHERE source = 'test'")
      await purgeExpired(sqliteExecutor(a.db), [{ source: "test", retentionDays: 1 }], clock.now)
    }
    expect(a.db.query("SELECT count(*) AS n FROM observation_events WHERE source = 'test'").get()).toEqual({ n: purged ? 0 : 1 })
    const executionId = (a.db.query("SELECT id FROM executions WHERE hook_id = ?").get(worker) as { id: string }).id
    return { ...a, clock, next, executionId }
  }
  test.each([
    ["question", "asking", "answer", "左"],
    ["review", "done", "approve", null],
  ])("%s: 一覧に出て、答えると intervention.resolved で次の Hook が1回だけ動く", async (kind, state, decision, text) => {
    const { db, call, respond, next, executionId } = await asked()
    const id = `${executionId}:${kind}`
    expect(await next(state, 2 * MINUTE)).toEqual([["GET", "/runs/7", null], ["POST", "/intervention.requested", { kind, run: "7" }]])
    expect(idsIn(await call("GET", "/interventions"))).toEqual([id])
    expect((await call("GET", `/interventions/${id}`)).body.intervention).toMatchObject({ kind, status: "pending", executionId, runId: "7", resource: RESOURCE && { id: RESOURCE } })

    expect(await respond(id, { decision, text }, FIRST)).toMatchObject({ status: 200, body: { intervention: { id, status: "resolved", decision, text, respondedBy: "first@example.com" } } })
    expect((await respond(id, { decision, text }, SECOND)).status).toBe(409)
    expect(await next(state)).toEqual([["POST", "/intervention.resolved", { kind, run: "7", decision, text }]])
    expect(await next(state)).toEqual([])
    expect(idsIn(await call("GET", "/interventions?status=resolved"))).toEqual([id])
    for (const type of ["intervention.requested", "intervention.resolved"]) expect(eventsOf(db, type)).toMatchObject([{ resource_id: RESOURCE, cause_execution_id: executionId }])
    expect(eventsOf(db, "intervention.expired")).toEqual([])
  })

  test.each([
    ["question", "asking", { decision: "answer", text: "左" }],
    ["review", "done", { decision: "approve" }],
  ])("%s: 期限が来ると tick が閉じて intervention.expired を1つ書き、後の答えは409", async (kind, state, answer) => {
    const { db, call, respond, next, executionId } = await asked()
    const id = `${executionId}:${kind}`
    await next(state, 2 * MINUTE)
    expect(await next(state, ANSWER_WITHIN_MS - 1)).toEqual([])
    expect(await next(state, 1)).toEqual([["POST", "/intervention.expired", { kind, run: "7" }]])
    expect(await next(state)).toEqual([])
    expect(eventsOf(db, "intervention.expired")).toMatchObject([{ resource_id: RESOURCE, cause_execution_id: executionId }])
    expect(idsIn(await call("GET", "/interventions?status=expired"))).toEqual([id])
    expect((await respond(id, answer)).status).toBe(409)
    expect(eventsOf(db, "intervention.resolved")).toEqual([])
  })
})

describe("PATCH /api/hooks/:id の policy.approval", () => {
  const locked: HookDefinition = { ...definition, action: open, policy: { approval: true, maxAttempts: 2 } }

  test("トークンが外す変更は403で、版も有効かどうかも変わらない。人なら外せる", async () => {
    const { db, call, makeHook, run } = api()
    const id = await makeHook(locked)
    const { policy, ...without } = locked
    const removals: HookDefinition[] = [without, { ...locked, policy: {} }, { ...locked, policy: { maxAttempts: 2 } }, { ...locked, policy: { approval: false } }]
    for (const changed of removals) {
      for (const more of [{}, { enabled: false }]) expect([changed.policy, (await call("PATCH", `/hooks/${id}`, { version: 1, definition: changed, ...more }, TOKEN)).status]).toEqual([changed.policy, 403])
    }
    expect((await call("GET", `/hooks/${id}`)).body).toMatchObject({ hook: { version: 1, enabled: true, definition: locked }, versions: [{ version: 1 }] })
    expect(db.query("SELECT count(*) AS n FROM hook_versions").get()).toEqual({ n: 1 })
    expect((await run(id, {}, TOKEN)).body.execution).toMatchObject({ status: "waiting", approval: "pending" })

    expect(await call("PATCH", `/hooks/${id}`, { version: 1, definition: without }, FIRST)).toMatchObject({ status: 200, body: { hook: { version: 2, definition: without } } })
    expect((await run(id)).body.execution).toMatchObject({ status: "pending", approval: null })
  })

  test("トークンでも、approval を残した変更、足す変更、止める変更はできる", async () => {
    const { call, makeHook } = api()
    const id = await makeHook(locked)
    expect(await call("PATCH", `/hooks/${id}`, { version: 1, definition: { ...locked, name: "直した" } }, TOKEN)).toMatchObject({ status: 200, body: { hook: { version: 2, definition: { name: "直した", policy: { approval: true } } } } })
    expect(await call("PATCH", `/hooks/${id}`, { version: 2, enabled: false }, TOKEN)).toMatchObject({ status: 200, body: { hook: { version: 2, enabled: false } } })
    const other = await makeHook({ action: open })
    expect(await call("PATCH", `/hooks/${other}`, { version: 1, definition: locked }, TOKEN)).toMatchObject({ status: 200, body: { hook: { version: 2 } } })
  })
})

describe("POST /api/hooks/:id/run", () => {
  const asking: [string, Partial<HookDefinition>][] = [
    ["宛先が承認必須", {}],
    ["宛先が承認必須で、policy.approval は false", { policy: { approval: false } }],
    ["policy.approval が true", { action: open, policy: { approval: true } }],
  ]
  for (const [name, changes] of asking) {
    test(`${name}なら、人が呼んでもトークンが呼んでも、承認待ちの実行と介入を1つずつ作る`, async () => {
      const { db, call, makeHook, run } = api()
      const hookId = await makeHook(changes)
      const made: string[] = []
      for (const caller of [FIRST, TOKEN]) {
        const reply = await run(hookId, {}, caller)
        expect(reply).toMatchObject({ status: 201, body: { execution: { hookId, status: "waiting", approval: "pending", attempts: 0, startedAt: null } } })
        const { id, createdAt, dueAt, expiresAt } = reply.body.execution
        expect([dueAt, Date.parse(expiresAt) - Date.parse(createdAt)]).toEqual([expiresAt, 7 * DAY])
        made.push(id)
        expect((await call("GET", `/interventions/${id}:approval`)).body.intervention).toMatchObject({ kind: "approval", status: "pending", executionId: id, expiresAt })
        expect(db.query("SELECT (SELECT count(*) FROM executions) AS executions, (SELECT count(*) FROM interventions) AS interventions").get()).toEqual({ executions: made.length, interventions: made.length })
      }
      expect(eventsOf(db, "intervention.requested").map((e) => e.cause_execution_id)).toEqual(made)
    })
  }

  test("承認の要らない Hook では、介入を作らずに pending にする", async () => {
    const { db, makeHook, run } = api()
    expect(await run(await makeHook({ action: open }))).toMatchObject({ status: 201, body: { execution: { status: "pending", approval: null } } })
    expect(rowsOf(db).interventions).toEqual([])
  })
})

describe("POST /api/executions/:id/retry", () => {
  test("人が断った実行は、人が呼んでもトークンが呼んでも409で、何も書かない", async () => {
    const { db, call, respond, askApproval } = api()
    const { hookId, executionId, id } = await askApproval()
    await respond(id, { decision: "reject" })
    const before = rowsOf(db)
    for (const caller of [FIRST, TOKEN]) expect(await call("POST", `/executions/${executionId}/retry`, undefined, caller)).toEqual({ status: 409, body: { error: "人が断った実行は送り直せない" } })
    expect(rowsOf(db)).toEqual(before)
    expect((await call("GET", `/hooks/${hookId}`)).body.hook.enabled).toBe(true)
  })

  test("答えの無いまま取り消された実行は、トークンが送り直しても承認待ちに戻る", async () => {
    const { call, askApproval } = api()
    const { hookId, executionId, id } = await askApproval()
    await call("PATCH", `/hooks/${hookId}`, { version: 1, enabled: false })
    await call("PATCH", `/hooks/${hookId}`, { version: 1, enabled: true })
    expect((await call("GET", `/interventions/${id}`)).body.intervention.status).toBe("cancelled")
    expect(await call("POST", `/executions/${executionId}/retry`, undefined, TOKEN)).toMatchObject({ status: 200, body: { execution: { status: "waiting", approval: "pending", errorCode: null } } })
    expect(idsIn(await call("GET", "/interventions"))).toEqual([id])
  })
})

describe("GET /api/executions と GET /api/executions/:id に足した項目", () => {
  const AT = Date.parse("2026-12-17T00:00:00.123Z")
  const ISO = "2026-12-17T00:00:00.123Z"
  const unset = { approval: null, runId: null, runState: null, runUrl: null, artifactUrls: [], runError: null, checkError: null, nextCheckAt: null, runFinishedAt: null }

  async function made() {
    const world = api()
    const hookId = await world.makeHook({ action: open })
    const add = async (): Promise<string> => (await world.run(hookId)).body.execution.id
    const both = async (id: string) => {
      const listed = ((await world.call("GET", `/executions?hook=${hookId}`)).body.executions as { id: string }[]).find((e) => e.id === id)
      return [listed, (await world.call("GET", `/executions/${id}`)).body.execution]
    }
    return { ...world, hookId, add, both }
  }

  test("追わない実行では、artifactUrls が空の配列で、ほかは null になる", async () => {
    const { add, both } = await made()
    for (const shown of await both(await add())) expect(shown).toMatchObject(unset)
  })

  test("result の JSON から、URL と、読めなかった理由と、相手の誤りを出す。result そのものは出さない", async () => {
    const { db, add, both } = await made()
    const id = await add()
    const links = { url: "https://open.example.com/t/7", artifactUrls: ["https://open.example.com/pr/1", "https://open.example.com/pr/2"] }
    const set = db.prepare("UPDATE executions SET status = 'sent', approval = 'approved', run_id = '7', run_state = ?, result = ?, check_at = ?, run_finished_at = ? WHERE id = ?")
    const common = { approval: "approved", runId: "7", runUrl: links.url, artifactUrls: links.artifactUrls }

    set.run("running", JSON.stringify({ ...links, error: null, checkError: "503" }), AT, null, id)
    const running = await both(id)
    set.run("failed", JSON.stringify({ ...links, error: "相手の誤り", checkError: null }), null, AT, id)
    const failed = await both(id)
    for (const shown of running) expect(shown).toMatchObject({ ...common, runState: "running", runError: null, checkError: "503", nextCheckAt: ISO, runFinishedAt: null })
    for (const shown of failed) expect(shown).toMatchObject({ ...common, runState: "failed", runError: "相手の誤り", checkError: null, nextCheckAt: null, runFinishedAt: ISO })
    for (const shown of [...running, ...failed]) expect(shown).not.toHaveProperty("result")
  })

  test("nextCheckAt は、読む時刻が残っていて、status が sent、failed、expired のときだけ返す", async () => {
    const { db, add, both } = await made()
    const id = await add()
    const shownFor = async (status: string, checkAt: number | null) => {
      db.prepare("UPDATE executions SET status = ?, check_at = ? WHERE id = ?").run(status, checkAt, id)
      return (await both(id)).map((e: any) => [e.status, e.nextCheckAt])
    }
    for (const status of ["sent", "failed", "expired"]) {
      expect(await shownFor(status, AT)).toEqual([[status, ISO], [status, ISO]])
      expect(await shownFor(status, null)).toEqual([[status, null], [status, null]])
    }
    for (const status of ["waiting", "pending", "sending", "skipped", "cancelled"]) expect(await shownFor(status, AT)).toEqual([[status, null], [status, null]])
  })

  test("?runState= で絞り、ほかの絞り方と重ねられる。知らない値は400", async () => {
    const { db, call, add, hookId, makeHook, run } = await made()
    const [failed, succeeded, untracked] = [await add(), await add(), await add()]
    const elsewhere: string = (await run(await makeHook({ action: open }))).body.execution.id
    const set = db.prepare("UPDATE executions SET status = ?, run_state = ? WHERE id = ?")
    set.run("sent", "failed", failed)
    set.run("sent", "succeeded", succeeded)
    set.run("failed", "succeeded", elsewhere)
    const found = async (query: string) => ((await call("GET", `/executions?${query}`)).body.executions as { id: string }[]).map((e) => e.id).sort()
    expect(await found("limit=200")).toEqual([failed, succeeded, untracked, elsewhere].sort())
    expect(await found("runState=succeeded")).toEqual([succeeded, elsewhere].sort())
    expect(await found(`runState=succeeded&hook=${hookId}`)).toEqual([succeeded])
    expect(await found("runState=succeeded&status=failed")).toEqual([elsewhere])
    expect(await found("runState=running")).toEqual([])
    for (const runState of ["done", "pending", ""]) expect([runState, pathsIn(await call("GET", `/executions?runState=${runState}`))]).toEqual([runState, ["runState"]])
  })
})

test("POST /api/hooks/:id/test は、宛先か policy.approval が承認を求めるかを、どの結果にも needsApproval で返す", async () => {
  const { db, call, makeHook } = api()
  const conditions: HookDefinition["conditions"] = [{ path: "event.after.title", op: "eq", value: "合う" }]
  addEvent(db, { title: "合う" })
  addEvent(db, { title: "合わない" })
  const cases: [Partial<HookDefinition>, boolean][] = [
    [{ action: open }, false],
    [{ action: open, policy: { approval: false } }, false],
    [{ action: open, policy: { approval: true } }, true],
    [{ action: guarded }, true],
    [{ action: guarded, policy: { approval: false } }, true],
  ]
  for (const [changes, needsApproval] of cases) {
    const { status, body } = await call("POST", `/hooks/${await makeHook({ ...changes, conditions })}/test`)
    expect(status).toBe(200)
    expect(body.results.map((r: any) => [r.evaluation.matched, r.needsApproval])).toEqual([[false, needsApproval], [true, needsApproval]])
  }
  expect(rowsOf(db)).toMatchObject({ executions: [], interventions: [] })
})

describe("Source の境界", () => {
  const SUBJECT = "ひみつの件名-7c1f"
  const URL = "https://mail.google.com/mail/u/0/#all/t-7c1f"
  const sources = (expose: string[]) => JSON.stringify([{ id: "gmail", kind: "gmail", credential: "default", retentionDays: 90, everyMinutes: 5, labels: ["INBOX"], expose }])
  const gmailApproval = async (expose: string[]) => {
    const a = api({ SOURCES: sources(expose) })
    a.db
      .prepare("INSERT INTO resources (id, source, type, external_id, title, url, state, data, created_at, updated_at, observed_at) VALUES ('gmail:t-7c1f', 'gmail', 'thread', 't-7c1f', ?, ?, NULL, '{}', 0, 0, 0)")
      .run(SUBJECT, URL)
    const eventId = Number(
      a.db
        .prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at, after, depth) VALUES ('gmail', 'gmail.thread.received', 'm-7c1f', 'gmail:t-7c1f', 0, ?, ?, 0)")
        .run(Date.now(), JSON.stringify({ subject: SUBJECT, direction: "incoming" })).lastInsertRowid,
    )
    const hookId = await a.makeHook({ trigger: { event: "gmail.thread.received" }, action: { ...guarded, body: { text: "確認して" } } })
    const ran = await a.call("POST", `/hooks/${hookId}/run`, { eventId })
    expect([ran.status, ran.body.execution.approval]).toEqual([201, "pending"])
    return { ...a, id: `${ran.body.execution.id}:approval` }
  }

  test("Gmail の Resource の題は、一覧、1件、答え、後の人の409のどれにも出ない。URL は Gmail の決まりどおり出す", async () => {
    const { call, respond, id } = await gmailApproval([])
    const replies = [
      await call("GET", "/interventions"),
      await call("GET", `/interventions/${id}`),
      await call("GET", `/interventions/${id}`, undefined, TOKEN),
      await respond(id, { decision: "approve" }, FIRST),
      await respond(id, { decision: "reject" }, SECOND),
      await call("GET", "/interventions?status=all"),
    ]
    expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 200, 409, 200])
    for (const reply of replies) expect(JSON.stringify(reply.body)).not.toContain(SUBJECT)
    expect(replies[1].body.intervention).toMatchObject({ title: "example", resource: { id: "gmail:t-7c1f", title: null, url: URL } })
  })

  test("設定の expose に resource.title を書けば、題を出す", async () => {
    const { call, id } = await gmailApproval(["resource.title"])
    expect((await call("GET", `/interventions/${id}`)).body.intervention).toMatchObject({ title: `example: ${SUBJECT}`, resource: { title: SUBJECT, url: URL } })
  })
})
