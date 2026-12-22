import type { Database } from "bun:sqlite"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as itemRoute from "../../routes/(screen)/inbox/[id]"
import * as listRoute from "../../routes/(screen)/inbox/index"
import { createHook } from "../../src/core/hooks/store"
import type { HookDefinition, HttpAction, Track } from "../../src/core/hooks/types"
import { purgeExpired } from "../../src/core/retention"
import type { Caller } from "../../src/server/access"
import { addHook, changeHook, startHook } from "../../src/server/hook-api"
import { hookDeps } from "../../src/server/hook-env"
import type { Screen } from "../../src/server/screen/context"
import { FORM_MAX_BYTES } from "../../src/server/screen/form"
import { readInbox, readItem } from "../../src/server/screen/inbox"
import { pathTo } from "../../src/server/screen/nav"
import { tick } from "../../src/server/tick"
import type { Statement } from "../../src/core/types"
import { personBoundaries } from "../../src/sources/boundaries"
import { readers } from "../../src/sources/registry"
import { migratedDatabase, sqliteD1, sqliteExecutor } from "../helpers/sqlite"
import { elementsIn, hiddenIn, otherSchemes, PERSON, screenApp, shapeOf } from "./helpers"

const SECRET = "s3cr3t-value"
const DAY = 24 * 60 * 60_000
const OTHER: Caller = { kind: "person", id: "other@example.com", source: "manual" }
const TOKEN: Caller = { kind: "token", id: "example.access", source: null }
const ENV = {
  HOOK_TARGETS: JSON.stringify({ guarded: { origin: "https://guarded.example.com", approval: true }, open: { origin: "https://open.example.com" } }),
  HOOK_SECRETS: JSON.stringify({ guarded: { token: SECRET }, open: { token: SECRET } }),
  // test の source に境界の決まりを持たせる。無いと、Event の値を要求に差し込めない
  ACCESS_EVENT_CLIENTS: "a.access=test",
}

const guarded: HookDefinition["action"] = {
  type: "http",
  target: "guarded",
  method: "POST",
  path: "/runs",
  headers: { authorization: "Bearer {{secret.token}}" },
  body: { text: "{{event.after.title}}" },
}
const open: HttpAction = { ...guarded, target: "open" }
const track: Track = { id: "id", path: "/runs/{{run.id}}", state: "state", states: { running: ["running"], needs_input: ["asking"], succeeded: ["done"], failed: ["failed"] }, url: "url", artifactUrls: ["pr"], question: "ask" }
const definition: HookDefinition = { name: "example", trigger: { event: "test.thing.updated" }, conditions: [], action: guarded }

const spies: { mockRestore: () => void }[] = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

function addEvent(db: Database, { resourceId = null, title = "例" }: { resourceId?: string | null; title?: string } = {}): number {
  return Number(
    db
      .prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at, after, depth) VALUES ('test', 'test.thing.updated', ?, ?, 0, ?, ?, 0)")
      .run(crypto.randomUUID(), resourceId, Date.now(), JSON.stringify({ title })).lastInsertRowid,
  )
}

function addResource(db: Database, id: string, title: string) {
  db.prepare("INSERT INTO resources (id, source, type, external_id, title, url, state, data, created_at, updated_at, observed_at) VALUES (?, 'test', 'thing', ?, ?, 'https://example.com/12', 'open', '{}', 1, 1, 1)").run(
    id,
    id.slice("test:".length),
    title,
  )
}

/** 画面と、本物の API と tick で介入を作る道具 */
function world({ caller = PERSON, env = {} }: { caller?: Caller | null; env?: Record<string, string> } = {}) {
  const db = migratedDatabase()
  const exec = sqliteExecutor(db)
  const bindings = { ...ENV, ...env, DB: sqliteD1(db).binding }
  const deps = hookDeps(bindings, readers)
  const app = screenApp({ "/inbox": listRoute, "/inbox/:id": itemRoute }, { caller, db, env: { ...ENV, ...env } })
  const makeHook = async (changes: Partial<HookDefinition> = {}, enabled = true): Promise<string> => {
    const reply = await addHook(exec, deps, PERSON, { definition: { ...definition, ...changes }, enabled })
    expect(reply.status).toBe(201)
    return (reply.body.hook as { id: string }).id
  }
  const run = async (hookId: string, event?: Parameters<typeof addEvent>[1]): Promise<string> => {
    const reply = await startHook(exec, deps, { boundaries: deps.boundaries, displayRepo: (repo) => repo }, hookId, { eventId: addEvent(db, event) })
    expect(reply.status).toBe(201)
    return (reply.body.execution as { id: string }).id
  }
  const askApproval = async (changes?: Partial<HookDefinition>, event?: Parameters<typeof addEvent>[1]) => {
    const hookId = await makeHook(changes)
    const executionId = await run(hookId, event)
    return { hookId, executionId, id: `${executionId}:approval` }
  }
  const tickWith = async (state: string, ask = "どちらにするか") => {
    const answer = { state, url: "https://open.example.com/t/7", pr: "https://open.example.com/pr/1", ...(state === "asking" && { ask }) }
    const fake = async (_: string, { method = "GET" }: RequestInit) => (method === "GET" ? Response.json(answer) : Response.json({ id: "7" }, { status: 202 }))
    const spy = spyOn(globalThis, "fetch").mockImplementation(fake as unknown as typeof fetch)
    try {
      await tick(bindings, Date.now())
    } finally {
      spy.mockRestore()
    }
    expect(db.query("SELECT last_error FROM jobs WHERE name = 'tick'").get()).toEqual({ last_error: null })
  }
  let asked = 0
  const askAfterResult = async (kind: "question" | "review", { event, ask }: { event?: Parameters<typeof addEvent>[1]; ask?: string } = {}) => {
    // 同じ宛先の同じ path の結果は1つの Event になるので、頼むたびに path を変える
    const path = `/asks/${++asked}/{{run.id}}`
    const hookId = await makeHook({ name: `頼む${asked}`, action: { ...open, track: { ...track, path } }, policy: { review: true } })
    const executionId = await run(hookId, event)
    db.exec("UPDATE hooks SET after_event_id = (SELECT max(id) FROM observation_events)")
    await tickWith("running")
    db.prepare("UPDATE executions SET check_at = 1 WHERE id = ?").run(executionId)
    await tickWith(kind === "question" ? "asking" : "done", ask)
    return { hookId, executionId, id: `${executionId}:${kind}` }
  }
  const page = async (path: string) => {
    const response = await app.get(path)
    return { status: response.status, html: await response.text(), response }
  }
  const answer = async (id: string, fields: Record<string, string>) => {
    const response = await app.post(`${pathTo.inbox(id)}?sent=1`, fields)
    return { status: response.status, location: response.headers.get("location"), html: await response.text() }
  }
  return { db, exec, deps, app, makeHook, run, askApproval, askAfterResult, tickWith, page, answer }
}

const byTestId = (html: string, id: string) => elementsIn(html).filter(({ attributes }) => attributes["data-testid"] === id)
const one = (html: string, id: string) => {
  const found = byTestId(html, id)
  expect([id, found.length]).toEqual([id, 1])
  return found[0].attributes
}
const absent = (html: string, id: string) => expect([id, byTestId(html, id).length]).toEqual([id, 0])
const rowsOf = (db: Database) => Object.fromEntries(["hooks", "hook_versions", "interventions", "executions", "observation_events", "jobs"].map((table) => [table, db.query(`SELECT * FROM ${table} ORDER BY rowid`).all()]))
const interventionRow = (db: Database, id: string) => db.query("SELECT status, decision, text, responded_by FROM interventions WHERE id = ?").get(id) as Record<string, unknown>
const textareaOf = (html: string) => /<textarea[^>]*name="text"[^>]*>([\s\S]*?)<\/textarea>/.exec(html)?.[1]

describe("GET /inbox", () => {
  test("待っている介入を期限の近い順に出す。種類、Hook、Resource、1行、期限。行は1件へのリンク", async () => {
    const w = world()
    addResource(w.db, "test:acme/app#12", "例の題")
    const late = await w.askApproval({}, { resourceId: "test:acme/app#12" })
    const question = await w.askAfterResult("question", { ask: "左と右の\nどちらにするか" })
    const review = await w.askAfterResult("review")
    const soon = await w.askApproval()
    for (const [id, days] of [[late.id, 6], [question.id, 3], [review.id, 4], [soon.id, 1]] as const) w.db.prepare("UPDATE interventions SET expires_at = ? WHERE id = ?").run(Date.now() + days * DAY, id)

    const { status, html } = await w.page("/inbox")
    expect(status).toBe(200)
    const rows = byTestId(html, "intervention").map(({ attributes }) => [attributes["data-id"], attributes["data-kind"], attributes["data-status"]])
    expect(rows).toEqual([
      [soon.id, "approval", "pending"],
      [question.id, "question", "pending"],
      [review.id, "review", "pending"],
      [late.id, "approval", "pending"],
    ])
    for (const id of [soon.id, question.id]) expect(html).toContain(`href="${pathTo.inbox(id)}"`)
    expect(html).toContain("guardedへ送ってよいか")
    expect(html).toContain("左と右の どちらにするか")
    expect(html).toContain("相手の仕事が終わった。成果物1件")
    expect(html).toContain("acme/app#12")
    expect(html).not.toContain('name="decision"')
    expect(byTestId(html, "waiting")[0]).toBeDefined()
    absent(html, "empty")
    absent(html, "stopped")
  })

  test("無いときは、答えたものへのリンク。status=all で答えたもの、期限切れ、取り消しも出す。知らない status は 400", async () => {
    const w = world()
    const empty = await w.page("/inbox")
    expect(one(empty.html, "empty")).toBeDefined()
    expect(empty.html).toContain('href="/inbox?status=all"')

    const approved = await w.askApproval()
    const expired = await w.askApproval()
    const waiting = await w.askApproval()
    expect((await w.answer(approved.id, { decision: "approve" })).status).toBe(303)
    w.db.prepare("UPDATE interventions SET expires_at = ? WHERE id = ?").run(Date.now() - 1, expired.id)

    expect(byTestId((await w.page("/inbox")).html, "intervention").map(({ attributes }) => attributes["data-id"])).toEqual([waiting.id])
    const all = await w.page("/inbox?status=all")
    expect(byTestId(all.html, "intervention").map(({ attributes }) => [attributes["data-id"], attributes["data-status"]]).sort()).toEqual(
      [
        [approved.id, "resolved"],
        [expired.id, "expired"],
        [waiting.id, "pending"],
      ].sort(),
    )
    expect(byTestId(all.html, "closed-status")).toHaveLength(2)

    const wrong = await w.page("/inbox?status=done")
    expect(wrong.status).toBe(400)
    expect(one(wrong.html, "problems")).toBeDefined()
    expect(byTestId(wrong.html, "intervention").map(({ attributes }) => attributes["data-id"])).toEqual([waiting.id])
  })

  test("D1 は、done が無いと3回の batch と6文、あると4回と7文。何も書かない", async () => {
    const w = world()
    const { id } = await w.askApproval()
    const before = rowsOf(w.db)
    await w.page("/inbox")
    expect(w.app.counts()).toEqual({ batches: 3, statements: 6 })
    await w.page(`/inbox?done=${encodeURIComponent(id)}&status=all`)
    expect(w.app.counts()).toEqual({ batches: 4, statements: 7 })
    expect(rowsOf(w.db)).toEqual(before)
  })

  test("done は D1 の答えから書く。ほかの文字列、まだ答えの無い id、期限切れの id では何も出さない", async () => {
    const w = world()
    addResource(w.db, "test:acme/app#12", "例の題")
    const approved = await w.askApproval({ name: "送る" }, { resourceId: "test:acme/app#12" })
    const rejected = await w.askApproval()
    const pending = await w.askApproval()
    const expired = await w.askApproval()
    const question = await w.askAfterResult("question")
    w.db.prepare("UPDATE interventions SET expires_at = ? WHERE id = ?").run(Date.now() - 1, expired.id)
    const moved = await w.answer(approved.id, { decision: "approve" })
    expect([moved.status, moved.location]).toEqual([303, `/inbox?done=${encodeURIComponent(approved.id)}`])
    await w.answer(rejected.id, { decision: "reject" })
    await w.answer(question.id, { decision: "answer", text: "左" })

    const shown = await w.page(moved.location!)
    expect(one(shown.html, "done")).toMatchObject({ "data-id": approved.id, "data-decision": "approve" })
    expect(shown.html).toContain("承認した: <bdi>送る</bdi>。次の毎分の処理で送る")
    expect(shown.html).toContain("acme/app#12")
    expect((await w.page(`/inbox?done=${encodeURIComponent(rejected.id)}`)).html).toContain("送らずに終わる")
    expect(one((await w.page(`/inbox?done=${encodeURIComponent(question.id)}`)).html, "done")["data-decision"]).toBe("answer")

    for (const done of [pending.id, expired.id, "承認した: 何か", "<script>alert(1)</script>", "x:approval", ""]) {
      const { status, html } = await w.page(`/inbox?done=${encodeURIComponent(done)}`)
      expect([done, status, byTestId(html, "done").length]).toEqual([done, 200, 0])
      expect(html).not.toContain("承認した: 何か")
      expect(html).not.toContain("<script>alert")
    }
  })

  test("AIが作って止まっている Hook の節。人が有効にしたら出ない。ナビの数には入れない", async () => {
    const w = world()
    const made = await createHook(w.exec, { definition: { ...definition, name: "AIの案" }, enabled: false, createdBy: "mcp:example" }, Date.now() - 1_000)
    if (!made.ok) throw new Error(made.error)
    await createHook(w.exec, { definition: { ...definition, name: "人の案" }, enabled: false, createdBy: PERSON.id }, Date.now())
    const { html } = await w.page("/inbox")
    expect(byTestId(html, "proposal").map(({ attributes }) => attributes["data-id"])).toEqual([made.hook.id])
    expect(html).toContain(`href="${pathTo.hook(made.hook.id)}"`)
    absent(html, "waiting")
    expect((await changeHook(w.exec, w.deps, PERSON, made.hook.id, { version: 1, enabled: true })).status).toBe(200)
    absent((await w.page("/inbox")).html, "proposals")
    expect((await changeHook(w.exec, w.deps, PERSON, made.hook.id, { version: 1, enabled: false })).status).toBe(200)
    absent((await w.page("/inbox")).html, "proposals")
  })

  test("自動で止まった Hook と、設定にある止まった Source の数を出す。人が止めた Hook と、設定から外した Source は数えない", async () => {
    const w = world({ env: { WATCHES: JSON.stringify([{ id: "w", url: "https://example.com/", everyMinutes: 5 }]) } })
    const stopped = await w.makeHook()
    const byPerson = await w.makeHook()
    w.db.prepare("UPDATE hooks SET enabled = 0, stopped_reason = 'consecutive_failures', stopped_at = 1 WHERE id = ?").run(stopped)
    expect((await changeHook(w.exec, w.deps, PERSON, byPerson, { version: 1, enabled: false })).status).toBe(200)
    w.db.exec("INSERT INTO jobs (name, updated_at, stopped_at, stopped_reason) VALUES ('poll:watch:w', 1, 1, 'auth'), ('poll:gone', 1, 1, 'auth')")
    const { html } = await w.page("/inbox")
    expect(one(html, "stopped")).toMatchObject({ "data-hooks": "1", "data-sources": "1" })
    expect(html).toContain('href="/overview"')
  })
})

describe("GET /inbox/:id", () => {
  test("承認: 答えるとどうなるか、送るもの、そのほかの情報、下のボタン。D1 は3回の batch と5文で、何も書かない", async () => {
    const w = world()
    addResource(w.db, "test:acme/app#12", "例の題")
    const { id, hookId } = await w.askApproval({ name: "送る" }, { resourceId: "test:acme/app#12", title: "本文の題" })
    const before = rowsOf(w.db)
    const { status, html, response } = await w.page(pathTo.inbox(id))
    expect(w.app.counts()).toEqual({ batches: 3, statements: 5 })
    expect(rowsOf(w.db)).toEqual(before)
    expect([status, response.headers.get("x-frame-options")]).toEqual([200, "DENY"])
    expect(one(html, "item")).toMatchObject({ "data-id": id, "data-kind": "approval", "data-status": "pending", "data-open": "true" })
    expect(html).toContain("guarded.example.com")
    expect(html).toContain("送ると戻せない")
    expect(one(html, "request")).toBeDefined()
    expect(html).toContain("本文の題")
    expect(html).toContain("{{secret.token}}")
    expect(html).not.toContain(SECRET)
    expect(one(html, "trigger-event")["data-kept"]).toBe("true")
    expect(html).toContain(`href="${pathTo.hook(hookId)}"`)
    expect(one(html, "answer")).toMatchObject({ method: "post", action: `${pathTo.inbox(id)}?sent=1`, class: "answer" })
    const buttons = elementsIn(html).filter(({ tag }) => tag === "button").map(({ attributes }) => [attributes.name, attributes.value, attributes["data-variant"] ?? "none"])
    expect(buttons).toEqual([
      ["decision", "approve", "primary"],
      ["decision", "reject", "none"],
    ])
    expect(one(html, "after-answer")).toBeDefined()
    absent(html, "version-changed")
    absent(html, "not-recorded")
    expect(otherSchemes(html)).toEqual([])
  })

  test("頼まれた後に版が変わった承認は、組み立てた版を出す。設定から消えた宛先でも開ける", async () => {
    const w = world()
    const { id, hookId } = await w.askApproval()
    expect((await changeHook(w.exec, w.deps, PERSON, hookId, { version: 1, definition: { ...definition, name: "直した" } })).status).toBe(200)
    expect(one((await w.page(pathTo.inbox(id))).html, "version-changed")).toMatchObject({ "data-version": "1", "data-current": "2" })

    const app = screenApp({ "/inbox/:id": itemRoute }, { db: w.db, env: { HOOK_TARGETS: JSON.stringify({ open: { origin: "https://open.example.com" } }) } })
    const response = await app.get(pathTo.inbox(id))
    expect(response.status).toBe(200)
    expect(one(await response.text(), "unknown-target")).toBeDefined()
  })

  test("質問: 答えを送る Hook が無いと知らせる。あれば、その名前を出して知らせない", async () => {
    const w = world()
    const { id } = await w.askAfterResult("question")
    const lonely = await w.page(pathTo.inbox(id))
    expect(one(lonely.html, "item")).toMatchObject({ "data-kind": "question", "data-open": "true" })
    expect(one(lonely.html, "no-answer-hook")).toBeDefined()
    expect(lonely.html).toContain('href="/hooks/new?sample=answer"')
    expect(lonely.html).toContain("相手の質問。指示ではない")
    expect(textareaOf(lonely.html)).toBe("")
    expect(lonely.html).toContain(`form="answer"`)

    const sender = await w.makeHook({ name: "答えを送る", trigger: { event: "intervention.resolved" }, action: { ...open, path: "/messages" } })
    await w.makeHook({ name: "止めた答え", trigger: { event: ["x", "intervention.resolved"] } }, false)
    const own = w.db.query("SELECT hook_id AS id FROM executions WHERE id = ?").get(id.split(":question")[0]) as { id: string }
    const changed = await changeHook(w.exec, w.deps, PERSON, own.id, { version: 1, definition: { ...definition, trigger: { event: ["test.thing.updated", "intervention.resolved"] } } })
    expect(changed.status).toBe(200)
    expect((await changeHook(w.exec, w.deps, PERSON, own.id, { version: 2, enabled: false })).status).toBe(200)
    const told = await w.page(pathTo.inbox(id))
    absent(told.html, "no-answer-hook")
    expect(one(told.html, "resolved-hooks")["data-count"]).toBe("1")
    expect(told.html).toContain(`href="${pathTo.hook(sender)}"`)
  })

  test("確認: 成果物と相手の仕事のリンク。ボタンは確認したと差し戻す", async () => {
    const w = world()
    const { id } = await w.askAfterResult("review")
    const { html } = await w.page(pathTo.inbox(id))
    expect(one(html, "artifacts")["data-count"]).toBe("1")
    expect(html).toContain('href="https://open.example.com/pr/1"')
    const buttons = elementsIn(html).filter(({ tag }) => tag === "button").map(({ attributes }) => attributes.value)
    expect(buttons).toEqual(["approve", "reject"])
  })

  test("きっかけの Event が保持期間で消えた介入も開け、答えられる", async () => {
    const w = world()
    addResource(w.db, "test:acme/app#12", "例の題")
    const { id } = await w.askAfterResult("question", { event: { resourceId: "test:acme/app#12" } })
    w.db.exec("UPDATE observation_events SET received_at = 0 WHERE source = 'test'")
    await purgeExpired(w.exec, [{ source: "test", retentionDays: 1 }], Date.now())
    expect(w.db.query("SELECT count(*) AS n FROM observation_events WHERE source = 'test'").get()).toEqual({ n: 0 })
    const { status, html } = await w.page(pathTo.inbox(id))
    expect(status).toBe(200)
    expect(one(html, "trigger-event")["data-kept"]).toBe("false")
    expect(html).toContain("保持期間で消えた")
    expect(html).toContain("Resourceは無い")
    expect((await w.answer(id, { decision: "answer", text: "左" })).status).toBe(303)
  })

  test("sent が付いて開き、まだ待っているときだけ、答えが記録されていないと出す", async () => {
    const w = world()
    const { id } = await w.askApproval()
    expect(one((await w.page(`${pathTo.inbox(id)}?sent=1`)).html, "not-recorded")).toBeDefined()
    absent((await w.page(pathTo.inbox(id))).html, "not-recorded")
    await w.answer(id, { decision: "approve" })
    const after = await w.page(`${pathTo.inbox(id)}?sent=1`)
    absent(after.html, "not-recorded")
    expect(one(after.html, "closed")["data-status"]).toBe("resolved")
  })

  test("Hook が止まっていて承認できないときは、理由と Hook へのリンクを出し、ボタンを出さない", async () => {
    const w = world()
    const raced = await w.askApproval()
    w.db.prepare("UPDATE hooks SET enabled = 0, stopped_reason = 'consecutive_failures', stopped_at = ? WHERE id = ?").run(Date.now(), raced.hookId)
    const blocked = await w.page(pathTo.inbox(raced.id))
    expect(one(blocked.html, "item")).toMatchObject({ "data-status": "pending", "data-open": "false" })
    expect(one(blocked.html, "hook-stopped")["data-reason"]).toBe("consecutive_failures")
    expect(blocked.html).toContain(`href="${pathTo.hook(raced.hookId)}"`)
    absent(blocked.html, "answer")
    const refused = await w.answer(raced.id, { decision: "approve" })
    expect(refused.status).toBe(409)
    expect(interventionRow(w.db, raced.id)).toMatchObject({ status: "pending", decision: null })

    const stopped = await w.askApproval()
    expect((await changeHook(w.exec, w.deps, PERSON, stopped.hookId, { version: 1, enabled: false })).status).toBe(200)
    const cancelled = await w.page(pathTo.inbox(stopped.id))
    expect(one(cancelled.html, "closed")["data-status"]).toBe("cancelled")
    expect(one(cancelled.html, "hook-stopped")).not.toHaveProperty("data-reason")
    absent(cancelled.html, "answer")
  })

  test("外から来た値は、HTML として働かず、隠れた文字は見える形になる", async () => {
    const hostile = "</textarea></bdi><script>alert(1)</script>\u202e<a href=\"javascript:alert(1)\">x</a>\u200b"
    const at = async (text: string) => {
      const w = world()
      addResource(w.db, "test:acme/app#12", text)
      const { id } = await w.askAfterResult("question", { event: { resourceId: "test:acme/app#12" }, ask: text })
      w.db.prepare("UPDATE hook_versions SET definition = json_set(definition, '$.name', ?)").run(text)
      const item = (await w.page(pathTo.inbox(id))).html
      const list = (await w.page("/inbox")).html
      expect((await w.answer(id, { decision: "answer", text })).status).toBe(303)
      const closed = (await w.page(pathTo.inbox(id))).html
      return { item, list, closed }
    }
    const bad = await at(hostile)
    const plain = await at("ふつうの文")
    for (const key of ["item", "list", "closed"] as const) {
      expect([key, shapeOf(bad[key])]).toEqual([key, shapeOf(plain[key])])
      expect([key, otherSchemes(bad[key]), hiddenIn(bad[key])]).toEqual([key, [], []])
    }
    expect(bad.item).toContain("[U+202E]")
  })

  test("無い id は 404 の画面", async () => {
    const w = world()
    const { status, html } = await w.page(pathTo.inbox("h_x:1:approval"))
    expect(status).toBe(404)
    expect(one(html, "not-found")).toBeDefined()
  })
})

describe("POST /inbox/:id（4.3の表）", () => {
  test("200: 303 で /inbox?done=<id> へ移り、D1 に答えと人が残る。承認した実行は次の処理で送る状態になる", async () => {
    const w = world()
    const { id, executionId } = await w.askApproval()
    const moved = await w.answer(id, { decision: "approve" })
    expect([moved.status, moved.location]).toEqual([303, `/inbox?done=${encodeURIComponent(id)}`])
    expect(interventionRow(w.db, id)).toEqual({ status: "resolved", decision: "approve", text: null, responded_by: PERSON.id })
    expect(w.db.query("SELECT status, approval FROM executions WHERE id = ?").get(executionId)).toEqual({ status: "pending", approval: "approved" })
  })

  test("400: 答えが空、知らない decision。同じ画面に理由を出し、打った文を残す", async () => {
    const w = world()
    const { id } = await w.askAfterResult("question")
    const blank = await w.answer(id, { decision: "answer", text: "  \n " })
    expect(blank.status).toBe(400)
    expect(one(blank.html, "problems")).toBeDefined()
    expect(elementsIn(blank.html).filter(({ attributes }) => attributes["data-path"] === "text")).toHaveLength(1)
    expect(textareaOf(blank.html)).toBe("  \n ")
    expect(one(blank.html, "answer")).toBeDefined()

    const unknown = await w.answer(id, { decision: "maybe", text: "打った文" })
    expect(unknown.status).toBe(400)
    expect(elementsIn(unknown.html).filter(({ attributes }) => attributes["data-path"] === "decision")).toHaveLength(1)
    expect(textareaOf(unknown.html)).toBe("打った文")
    const approval = await w.askApproval()
    expect((await w.answer(approval.id, { decision: "answer", text: "x" })).status).toBe(400)
    expect((await w.answer(approval.id, {})).status).toBe(400)
    expect(interventionRow(w.db, id)).toMatchObject({ status: "pending" })
    expect(interventionRow(w.db, approval.id)).toMatchObject({ status: "pending" })
  })

  test("403: 人でない呼び手は、画面も答えも 403 で、D1 は変わらない", async () => {
    const w = world()
    const { id } = await w.askApproval()
    const before = rowsOf(w.db)
    for (const caller of [TOKEN, { kind: "agent", id: "me@example.com", source: null, role: "propose" } as Caller, null]) {
      const app = screenApp({ "/inbox": listRoute, "/inbox/:id": itemRoute }, { caller, db: w.db, env: ENV })
      for (const response of [await app.get("/inbox"), await app.get(pathTo.inbox(id)), await app.post(pathTo.inbox(id), { decision: "approve" })]) expect(response.status).toBe(403)
    }
    expect(rowsOf(w.db)).toEqual(before)
  })

  test("404: 無い id に答えると 404 の画面", async () => {
    const w = world()
    const { status, html } = await w.answer("h_x:1:approval", { decision: "approve" })
    expect(status).toBe(404)
    expect(one(html, "not-found")).toBeDefined()
  })

  test("409: もう答えがあれば、いまの状態、答えた人、時刻、答えを上に出し、ボタンを消す", async () => {
    const w = world()
    const { id } = await w.askAfterResult("question")
    const first = await screenApp({ "/inbox/:id": itemRoute }, { caller: OTHER, db: w.db, env: ENV }).post(pathTo.inbox(id), { decision: "answer", text: "先の答え" })
    expect(first.status).toBe(303)
    const late = await w.answer(id, { decision: "answer", text: "後の答え" })
    expect(late.status).toBe(409)
    expect(one(late.html, "closed")).toMatchObject({ "data-status": "resolved", "data-decision": "answer" })
    expect(late.html).toContain("other@example.com")
    expect(late.html).toContain("先の答え")
    expect(late.html).not.toContain("後の答え")
    absent(late.html, "answer")
    expect(one(late.html, "item")["data-open"]).toBe("false")
    expect(interventionRow(w.db, id)).toEqual({ status: "resolved", decision: "answer", text: "先の答え", responded_by: OTHER.id })

    const expired = await w.askApproval()
    w.db.prepare("UPDATE interventions SET expires_at = ? WHERE id = ?").run(Date.now() - 1, expired.id)
    const gone = await w.answer(expired.id, { decision: "approve" })
    expect(gone.status).toBe(409)
    expect(one(gone.html, "closed")["data-status"]).toBe("expired")
  })

  test("2つの答えを同時に送ると、303 が1つと 409 が1つ。409 の画面に先の答えが出て、resolved の Event は1つ", async () => {
    const w = world()
    const { id } = await w.askApproval()
    const results = await Promise.all([w.answer(id, { decision: "approve" }), w.answer(id, { decision: "reject" })])
    expect(results.map(({ status }) => status).sort()).toEqual([303, 409])
    const stored = interventionRow(w.db, id)
    const late = results.find(({ status }) => status === 409)!
    expect(one(late.html, "closed")).toMatchObject({ "data-status": "resolved", "data-decision": stored.decision as string })
    expect(w.db.query("SELECT count(*) AS n FROM observation_events WHERE type = 'intervention.resolved'").get()).toEqual({ n: 1 })
  })
})

describe("閉じる", () => {
  test("打ちかけの文があっても、閉じるときは文を記録しない。1万文字を超える下書きでも閉じられる", async () => {
    const w = world()
    for (const draft of ["打ちかけの文", "あ".repeat(10_001)]) {
      const { id } = await w.askAfterResult("question")
      const moved = await w.answer(id, { decision: "dismiss", text: draft })
      expect(moved.status).toBe(303)
      expect(interventionRow(w.db, id)).toMatchObject({ status: "resolved", decision: "dismiss", text: null })
    }
    const after = w.db.query("SELECT json_extract(after, '$.text') AS text FROM observation_events WHERE type = 'intervention.resolved'").all()
    expect(after).toEqual([{ text: null }, { text: null }])
  })
})

describe("見せる境界", () => {
  test("設定に無い source の Resource の題も、一覧、1件、done、409 の画面に出す。Hook に渡す境界では出さない値である", async () => {
    const w = world()
    w.db.exec("INSERT INTO resources (id, source, type, external_id, title, url, state, data, created_at, updated_at, observed_at) VALUES ('gone:acme/app#7', 'gone', 'thing', 'acme/app#7', '外した source の題', 'https://example.com/7', 'open', '{}', 1, 1, 1)")
    const { id } = await w.askAfterResult("question", { event: { resourceId: "gone:acme/app#7" } })
    const list = await w.page("/inbox")
    const item = await w.page(pathTo.inbox(id))
    expect((await w.answer(id, { decision: "answer", text: "左" })).status).toBe(303)
    const done = await w.page(`/inbox?done=${encodeURIComponent(id)}`)
    const late = await w.answer(id, { decision: "answer", text: "右" })
    expect(late.status).toBe(409)
    for (const [name, html] of [["一覧", list.html], ["1件", item.html], ["done", done.html], ["409", late.html]]) {
      expect([name, html.includes("外した source の題")]).toEqual([name, true])
    }
    expect(item.html).toContain('href="https://example.com/7"')
  })
})

describe("答えの大きさと改行", () => {
  test("\\r\\n は \\n にして記録する。改行を1文字と数えて1万文字までは通る", async () => {
    const w = world()
    const { id } = await w.askAfterResult("question")
    const typed = `${"あ".repeat(9_998)}\r\nい`
    const moved = await w.answer(id, { decision: "answer", text: typed })
    expect(moved.status).toBe(303)
    expect(interventionRow(w.db, id).text).toBe(`${"あ".repeat(9_998)}\nい`)
  })

  test("1万1文字は 400 で、打った文が残る", async () => {
    const w = world()
    const { id } = await w.askAfterResult("question")
    const typed = "あ".repeat(10_001)
    const refused = await w.answer(id, { decision: "answer", text: typed })
    expect(refused.status).toBe(400)
    expect(elementsIn(refused.html).filter(({ attributes }) => attributes["data-path"] === "text")).toHaveLength(1)
    expect(textareaOf(refused.html)).toBe(typed)
  })

  test("4バイトの文字1万個は、送ると約120KBでも通る。128KBを超える本文は 413 の画面", async () => {
    const w = world()
    const { id } = await w.askAfterResult("question")
    const wide = "\u{20BB7}".repeat(10_000)
    expect(new URLSearchParams({ decision: "answer", text: wide }).toString().length).toBeLessThan(FORM_MAX_BYTES)
    expect((await w.answer(id, { decision: "answer", text: wide })).status).toBe(303)

    const next = await w.askAfterResult("question")
    const huge = "a".repeat(FORM_MAX_BYTES)
    const refused = await w.answer(next.id, { decision: "answer", text: huge })
    expect(refused.status).toBe(413)
    expect(one(refused.html, "problems")).toBeDefined()
    expect(interventionRow(w.db, next.id)).toMatchObject({ status: "pending" })
  })
})

describe("読み方", () => {
  test("画面の文は、hooks、jobs のほかの表を全部は読まない。hook_versions も版が増えると大きくなるので読まない", async () => {
    const w = world({ env: { WATCHES: JSON.stringify([{ id: "w", url: "https://example.com/", everyMinutes: 5 }]) } })
    const { id } = await w.askApproval()
    const question = await w.askAfterResult("question")
    const sent: Statement[] = []
    const screen: Screen = {
      displayRepo: (repo) => repo,
      exec: { batch: (statements) => (sent.push(...statements), w.exec.batch(statements)) },
      deps: w.deps,
      shown: personBoundaries({ ...ENV }),
      caller: PERSON,
      now: Date.now(),
    }
    await readInbox(screen, { WATCHES: JSON.stringify([{ id: "w" }]) }, { status: "all", done: question.id })
    await readItem(screen, id)
    await readItem(screen, question.id)
    const scans = sent.flatMap(({ sql, params }) =>
      (w.db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map(({ detail }) => detail).filter((detail) => /^SCAN (?!hooks\b|h\b|json_each|jobs\b)/.test(detail)),
    )
    expect(sent.length).toBeGreaterThanOrEqual(8)
    expect(scans).toEqual([])
  })
})
