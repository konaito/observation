import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { parseSettings, voidConfig } from "../../lib/settings"
import example from "../../observation.config.example.json"
import * as eventRoute from "../../routes/(screen)/events/[id]"
import * as eventsRoute from "../../routes/(screen)/events/index"
import * as newHookRoute from "../../routes/(screen)/hooks/new"
import * as resourceRoute from "../../routes/(screen)/resources/[id]"
import * as resourcesRoute from "../../routes/(screen)/resources/index"
import { withheldPaths } from "../../src/core/boundary"
import type { Json, Statement } from "../../src/core/types"
import type { Caller } from "../../src/server/access"
import { addRelation, PERSON_RELATIONS_MAX } from "../../src/server/relation-api"
import { navLinks, pathTo, SCREENS } from "../../src/server/screen/nav"
import { readEventList, readEventPage, readResourceList, readResourcePage } from "../../src/server/screen/observed"
import { hookDeps } from "../../src/server/hook-env"
import type { Screen } from "../../src/server/screen/context"
import { personBoundaries, sourceBoundaries } from "../../src/sources/boundaries"
import { readers } from "../../src/sources/registry"
import { migratedDatabase, sqliteD1, sqliteExecutor } from "../helpers/sqlite"
import { elementsIn, hiddenIn, otherSchemes, PERSON, screenApp, shapeOf } from "./helpers"

const NOW = Date.UTC(2026, 11, 17, 3)
const TOKEN: Caller = { kind: "token", id: "example.access", source: "ci" }
const AGENT: Caller = { kind: "agent", id: "ai@example.com", source: null, role: "propose" }
// gmail など全部の種類の source と、trusted な ci を持つ。ops は設定に無い
const ENV = { ...(voidConfig(parseSettings(example)).worker?.vars as Record<string, string>), ACCESS_EVENT_CLIENTS: "a.access=test", HOOK_TARGETS: JSON.stringify({ notify: { origin: "https://notify.example.com" } }) }
const ROUTES = { "/events": eventsRoute, "/events/:id": eventRoute, "/resources": resourcesRoute, "/resources/:id": resourceRoute, "/hooks/new": newHookRoute }

type EventSeed = { source?: string; type?: string; key?: string; resource?: string | null; actor?: string | null; at?: number; before?: Json; after?: Json; payload?: string | null; cause?: string | null }
type ResourceSeed = { id: string; type?: string; title?: string | null; url?: string | null; state?: string | null; data?: Json; at?: number }

const json = (value: Json | undefined) => (value === undefined || value === null ? null : JSON.stringify(value))

function world({ caller = PERSON }: { caller?: Caller } = {}) {
  const db = migratedDatabase()
  const app = screenApp(ROUTES, { caller, db, env: ENV })
  let keys = 0
  const event = db.prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
  const resource = db.prepare("INSERT INTO resources (id, source, type, external_id, title, url, state, data, created_at, updated_at, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?)")
  const relation = db.prepare("INSERT INTO resource_relations (from_id, origin, to_id, type) VALUES (?, ?, ?, ?)")
  const addEvent = (s: EventSeed = {}): number =>
    Number(
      event.run(s.source ?? "test", s.type ?? "thing.changed", s.key ?? `key-${++keys}`, s.resource ?? null, s.actor ?? null, s.at ?? NOW, s.at ?? NOW, json(s.before), json(s.after), s.payload ?? null, s.cause ?? null).lastInsertRowid,
    )
  const addResource = (s: ResourceSeed): string => {
    const at = s.id.indexOf(":")
    resource.run(s.id, s.id.slice(0, at), s.type ?? "thing", s.id.slice(at + 1), s.title === undefined ? `${s.id}の題` : s.title, s.url ?? null, s.state === undefined ? "open" : s.state, JSON.stringify(s.data ?? {}), s.at ?? NOW)
    return s.id
  }
  const addEdge = (from: string, to: string, { origin = "test.body", type = "mentions" } = {}) => void relation.run(from, origin, to, type)
  const read = async (response: Response) => ({ status: response.status, html: await response.text(), location: response.headers.get("location") })
  return {
    db,
    app,
    addEvent,
    addResource,
    addEdge,
    page: async (path: string) => read(await app.get(path)),
    send: async (path: string, fields: Record<string, string>) => read(await app.post(path, fields)),
    all: () => Object.fromEntries(["resources", "resource_relations", "observation_events", "executions", "jobs"].map((table) => [table, db.query(`SELECT * FROM ${table} ORDER BY rowid`).all()])),
  }
}

type World = ReturnType<typeof world>

const byTestId = (html: string, id: string) => elementsIn(html).filter(({ attributes }) => attributes["data-testid"] === id).map(({ attributes }) => attributes)
const one = (html: string, id: string) => {
  const found = byTestId(html, id)
  expect([id, found.length]).toEqual([id, 1])
  return found[0]
}
const absent = (html: string, id: string) => expect([id, byTestId(html, id).length]).toEqual([id, 0])
const hrefs = (html: string) => elementsIn(html).flatMap(({ tag, attributes }) => (tag === "a" ? [attributes.href] : []))
const rowsIn = (html: string) => elementsIn(html).flatMap(({ tag, attributes }) => (tag === "tr" && attributes["data-id"] !== undefined ? [attributes["data-id"]] : []))
const inputOf = (html: string, id: string) => elementsIn(html).find(({ attributes }) => attributes.id === id)?.attributes.value

/** selector に当たる要素を、中身ごと消した HTML */
const without = (html: string, selector: string): string => new HTMLRewriter().on(selector, { element: (element) => void element.remove() }).transform(html as never) as unknown as string
/** selector に当たる要素の中の HTML の文字だけをつないだもの */
function textIn(html: string, selector: string): string {
  let text = ""
  new HTMLRewriter().on(selector, { text: (chunk) => void (text += chunk.text) }).transform(html as never)
  return text
}

async function walk(w: World, first: string): Promise<{ ids: string[]; pages: number }> {
  const ids: string[] = []
  let path: string | undefined = first
  let pages = 0
  while (path !== undefined) {
    const { status, html } = await w.page(path)
    expect(status).toBe(200)
    ids.push(...rowsIn(html))
    path = byTestId(html, "older")[0]?.href.replaceAll("&amp;", "&")
    pages += 1
    if (pages > 60) throw new Error("続きが終わらない")
  }
  return { ids, pages }
}

test("ナビに Event と Resource が出る", () => {
  expect(navLinks(SCREENS, "events", null).filter(({ path }) => ["/events", "/resources"].includes(path)).map(({ path, current }) => [path, current])).toEqual([
    ["/events", true],
    ["/resources", false],
  ])
})

describe("GET /events", () => {
  test("新しい順に、受けた時刻、type、Resource、actor を出す。観測していない Resource はリンクにしない", async () => {
    const w = world()
    w.addResource({ id: "test:acme/app#12", title: "例の題" })
    const first = w.addEvent({ type: "thing.opened", resource: "test:acme/app#12", actor: "someone" })
    const second = w.addEvent({ type: "thing.closed", resource: "test:gone" })
    const { status, html } = await w.page("/events")
    expect(status).toBe(200)
    expect(rowsIn(html)).toEqual([String(second), String(first)])
    for (const text of ["thing.opened", "thing.closed", "例の題", "acme/app#12", "gone", "someone", "12/17 12:00"]) expect(html).toContain(text)
    expect(hrefs(html)).toEqual(expect.arrayContaining([pathTo.event(first), pathTo.event(second), pathTo.resource("test:acme/app#12")]))
    expect(hrefs(html)).not.toContain(pathTo.resource("test:gone"))
    absent(html, "pager")
  })

  test("続きのリンクで、重なりも抜けも無く最後まで読む。絞らない、source、type、source と type", async () => {
    const w = world()
    const ids = Array.from({ length: 230 }, (_, i) => w.addEvent({ source: i % 2 ? "test" : "ci", type: i % 3 ? "thing.changed" : "thing.opened", at: NOW + Math.floor(i / 4) })).reverse()
    const picked = (keep: (id: number) => boolean) => ids.filter(keep).map(String)
    expect(await walk(w, "/events")).toEqual({ ids: ids.map(String), pages: 5 })
    expect((await walk(w, "/events?source=test&type=")).ids).toEqual(picked((id) => (id - 1) % 2 === 1))
    expect((await walk(w, "/events?source=&type=thing.opened")).ids).toEqual(picked((id) => (id - 1) % 3 === 0))
    expect((await walk(w, "/events?source=ci&type=thing.*")).ids).toEqual(picked((id) => (id - 1) % 2 === 0))
  })

  test("調べた1,000件に当たりが無くても、もっと古い Event へ進める", async () => {
    const w = world()
    const old = w.addEvent({ type: "rare.thing" })
    w.db.transaction(() => Array.from({ length: 1_200 }, () => w.addEvent()))()
    const { html } = await w.page("/events?type=rare.thing")
    one(html, "empty")
    one(html, "older")
    expect((await walk(w, "/events?type=rare.thing")).ids).toEqual([String(old)])
  })

  test("絞り込みの値の誤りは400で、打った値を残し、理由を欄の上に出す", async () => {
    const w = world()
    w.addEvent()
    const wrong = await w.page("/events?source=test&type=th*ing")
    expect(wrong.status).toBe(400)
    expect(inputOf(wrong.html, "filter-type")).toBe("th*ing")
    expect(elementsIn(wrong.html).filter(({ attributes }) => attributes["data-path"] !== undefined).map(({ attributes }) => attributes["data-path"])).toEqual(["type"])
    expect(wrong.html.indexOf('data-testid="problems"')).toBeLessThan(wrong.html.indexOf('id="filter-type"'))
    expect(elementsIn(wrong.html).some(({ tag, attributes }) => tag === "option" && attributes.value === "test" && attributes.selected !== undefined)).toBe(true)
    expect(rowsIn(wrong.html)).toEqual([])
    for (const query of ["cursor=x", `type=${"a".repeat(201)}`, `source=${"a".repeat(501)}`]) expect([query, (await w.page(`/events?${query}`)).status]).toEqual([query, 400])
  })

  test("1件も無いときは設定へのリンク、絞って無いときは外すリンク", async () => {
    const w = world()
    const none = await w.page("/events")
    one(none.html, "empty")
    expect(hrefs(textlessNav(none.html))).toContain("/settings")
    w.addEvent()
    const narrowed = await w.page("/events?source=ci")
    expect(one(narrowed.html, "clear").href).toBe("/events")
  })
})

const textlessNav = (html: string) => without(html, "nav")

const MAIL_PAYLOAD = { messageId: "m-1", subject: "見積もりの件", from: "sender@example.com", labelIds: ["INBOX"], extra: "決まりの無い値" }
const addMail = (w: World) => w.addEvent({ source: "gmail", type: "gmail.message.received", key: "gmail:m-1", resource: "gmail:t-1", actor: "sender@example.com", after: { subject: "見積もりの件", direction: "in" }, payload: JSON.stringify(MAIL_PAYLOAD) })

describe("GET /events/:id", () => {
  test("外に出さない値に印が付き、値も見える。出す値には付かない（7.1）", async () => {
    const w = world()
    const { status, html } = await w.page(pathTo.event(addMail(w)))
    expect(status).toBe(200)
    for (const text of ["見積もりの件", "sender@example.com", "決まりの無い値", "m-1", "INBOX"]) expect(html).toContain(text)
    const sides = { event: { id: 1, source: "gmail", type: "gmail.message.received", actor: "sender@example.com", before: null, after: { subject: "見積もりの件", direction: "in" }, payload: MAIL_PAYLOAD }, resource: null }
    const withheld = withheldPaths(sides, sourceBoundaries(ENV))
    expect(withheld).toEqual(["event.actor", "event.after.subject", "event.payload.subject", "event.payload.from", "event.payload.extra"])
    expect(byTestId(html, "withheld")).toHaveLength(withheld.length)
    const marked = (root: string) => elementsIn(partOf(html, root)).filter(({ attributes }) => attributes["data-testid"] === "withheld").length
    expect([marked("event.after"), marked("event.payload")]).toEqual([1, 3])
    expect(elementsIn(html).find(({ attributes }) => attributes["data-path"] === "event.actor")?.attributes).toMatchObject({ "data-untrusted": "true", "data-withheld": "true" })
    absent(html, "unknown-source")
  })

  test("全部を外に出す source には、印が1つも無い", async () => {
    const w = world()
    const { html } = await w.page(pathTo.event(w.addEvent({ source: "github", type: "issue.opened", actor: "someone", after: { state: "open" }, payload: '{"action":"opened"}' })))
    absent(html, "withheld")
    absent(html, "outside")
  })

  test("設定から外した source の Event も開け、全部の値が未信頼になる。上に、設定に無いと書く", async () => {
    const w = world()
    const values = { actor: "外した-actor", key: "外した-key", before: "外した-before", after: "外した-after", payload: "外した-payload" }
    const id = w.addEvent({ source: "removed", type: "removed.thing.changed", key: values.key, resource: "removed:外した-resource", actor: values.actor, before: { v: values.before }, after: { v: values.after }, payload: JSON.stringify({ deep: [{ v: values.payload }] }) })
    const { status, html } = await w.page(pathTo.event(id))
    expect(status).toBe(200)
    expect(one(html, "unknown-source")["data-source"]).toBe("removed")
    const rows = elementsIn(html).filter(({ attributes }) => attributes["data-path"] !== undefined).map(({ attributes }) => [attributes["data-path"], attributes["data-untrusted"] === "true"])
    expect(rows).toEqual([
      ["event.id", false],
      ["event.source", false],
      ["event.receivedAt", false],
      ["event.occurredAt", true],
      ["event.type", true],
      ["event.resourceId", true],
      ["event.actor", true],
      ["event.deduplicationKey", true],
    ])
    const boxed = textIn(html, ".outside *")
    const open = without(html, ".outside")
    for (const value of [...Object.values(values), "外した-resource"]) expect([value, boxed.includes(value), open.includes(value)]).toEqual([value, true, false])
    // actor と、before、after、payload の全体
    expect(byTestId(html, "withheld")).toHaveLength(4)
  })

  test("GitHub の本文は、events の表から読んで出す", async () => {
    const w = world()
    w.db.prepare("INSERT INTO events (delivery_id, event, received_at, payload, payload_bytes) VALUES ('d-1', 'issues', 1, ?, 1)").run(JSON.stringify({ action: "opened", issue: { number: 12, title: "本文の中の題" } }))
    const { html } = await w.page(pathTo.event(w.addEvent({ source: "github", type: "issue.opened", key: "d-1" })))
    const payload = partOf(html, "event.payload")
    expect(payload).toContain("本文の中の題")
    expect(without(payload, ".outside")).not.toContain("本文の中の題")
    expect(without(payload, ".outside")).toContain("opened")
  })

  test("この Event で作られた実行と、この Event を起こした実行を出す。無ければ、動いた Hook は無いと書く", async () => {
    const w = world()
    const id = w.addEvent({ source: "execution", type: "execution.succeeded", cause: "h_0:9" })
    const none = await w.page(pathTo.event(id))
    expect(one(none.html, "made")["data-count"]).toBe("0")
    expect(hrefs(none.html)).toContain(pathTo.execution("h_0:9"))
    expect(one(none.html, "make-hook").href).toBe(`/hooks/new?event=${id}`)

    const other = w.addEvent()
    w.db.prepare("INSERT INTO hook_versions (hook_id, version, definition, created_at) VALUES ('h_1', 1, ?, 1), ('h_1', 2, ?, 1)").run(JSON.stringify({ name: "動いた版の名前" }), JSON.stringify({ name: "いまの名前" }))
    const execution = w.db.prepare("INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, approval, error_code, attempts, max_attempts, due_at, expires_at, created_at, updated_at) VALUES (?, ?, 1, ?, 0, ?, ?, ?, 1, 3, 1, 2, 1, 1)")
    execution.run(`h_1:${id}`, "h_1", id, "waiting", "pending", null)
    execution.run(`h_gone:${id}`, "h_gone", id, "failed", null, "rejected")
    execution.run(`h_1:${other}`, "h_1", other, "sent", null, null)
    const { html } = await w.page(pathTo.event(id))
    expect(one(html, "made")["data-count"]).toBe("2")
    expect(rowsIn(html)).toEqual([`h_1:${id}`, `h_gone:${id}`])
    for (const text of ["動いた版の名前", "h_gone", "承認待ち", "相手が断った（rejected）"]) expect(html).toContain(text)
    expect(html).not.toContain("いまの名前")
    expect(hrefs(html)).toContain(pathTo.execution(`h_1:${id}`))
  })

  test("「このEventでHookを作る」の先で、type が選ばれている", async () => {
    const w = world()
    const id = w.addEvent({ type: "thing.opened" })
    w.addEvent({ type: "thing.changed" })
    const made = await w.page(one((await w.page(pathTo.event(id))).html, "make-hook").href)
    expect(made.status).toBe(200)
    expect(elementsIn(made.html).filter(({ tag, attributes }) => tag === "option" && attributes.selected !== undefined).map(({ attributes }) => attributes.value)).toContain("thing.opened")
  })

  test("無い番号と、番号でない id は404で、保持期間のことを書く", async () => {
    const w = world()
    w.addEvent()
    for (const id of ["2", "0", "01", "1e0", "1.0", "-1", "abc", "9".repeat(20)]) {
      const { status, html } = await w.page(`/events/${id}`)
      expect([id, status]).toEqual([id, 404])
      one(html, "missing")
      expect(html).toContain("保持期間")
    }
  })
})

/** Part の部品の、root の節だけの HTML */
function partOf(html: string, root: string): string {
  const start = html.indexOf(`data-testid="part" data-root="${root}"`)
  if (start < 0) throw new Error(`${root} の節が無い`)
  return `<section ${html.slice(start, html.indexOf("</section>", start))}</section>`
}

describe("GET /resources", () => {
  test("題、写せる形の id、type、状態、観測した時刻を、観測の新しい順に出す。題が無ければ id がリンクになる", async () => {
    const w = world()
    w.addResource({ id: "test:old", title: "古い題", state: null, at: NOW - 1 })
    const long = w.addResource({ id: `test:${"長".repeat(150)}`, title: null, at: NOW })
    const { status, html } = await w.page("/resources")
    expect(status).toBe(200)
    expect(rowsIn(html)).toEqual([long, "test:old"])
    expect(textIn(html, "td code")).toBe(`${long}test:old`)
    expect(hrefs(html)).toEqual(expect.arrayContaining([pathTo.resource(long), pathTo.resource("test:old")]))
    for (const text of ["古い題", "thing", "open", "12/17 12:00"]) expect(html).toContain(text)
  })

  test("題で探し、source で絞り、続きを最後まで読む。空の値は絞らない", async () => {
    const w = world()
    const ids = Array.from({ length: 120 }, (_, i) => w.addResource({ id: `${i % 2 ? "test" : "ci"}:${i}`, title: i % 3 ? "ほか" : `Report ${i}`, at: NOW + i })).reverse()
    const index = (id: string) => Number(id.split(":")[1])
    expect(await walk(w, "/resources?q=&source=")).toEqual({ ids, pages: 3 })
    expect((await walk(w, "/resources?source=test")).ids).toEqual(ids.filter((id) => id.startsWith("test:")))
    expect((await walk(w, "/resources?q=rEPORT")).ids).toEqual(ids.filter((id) => index(id) % 3 === 0))
    expect((await walk(w, "/resources?q=report&source=ci")).ids).toEqual(ids.filter((id) => index(id) % 3 === 0 && id.startsWith("ci:")))
  })

  test("外に出さない題でも、人は探せる", async () => {
    const w = world()
    w.addResource({ id: "gmail:t-1", title: "見積もりの件" })
    expect(rowsIn((await w.page(`/resources?q=${encodeURIComponent("見積")}`)).html)).toEqual(["gmail:t-1"])
  })

  test("誤りは400で打った値を残す。無いときは、設定へのリンクか、絞り込みを外すリンク", async () => {
    const w = world()
    const none = await w.page("/resources")
    expect(hrefs(textlessNav(none.html))).toContain("/settings")
    w.addResource({ id: "test:1" })
    const long = "題".repeat(201)
    const wrong = await w.page(`/resources?q=${encodeURIComponent(long)}`)
    expect([wrong.status, inputOf(wrong.html, "filter-q")]).toEqual([400, long])
    one(wrong.html, "problems")
    expect(one((await w.page("/resources?q=zzz")).html, "clear").href).toBe("/resources")
  })
})

const ODD_IDS = ["test:a%b", "test:a/b", "test:acme/app#12", "test:a?b=c&d", "test:見積もり 12", "test:a%2Fb", "test:https://example.com/x?y#z", "test:a+b", "test:a//b/../c", "test:'\"<b>"]

describe("GET /resources/:id", () => {
  test("題、状態、外のURL、data を出す。外に出さない題に印が付き、題も見える", async () => {
    const w = world()
    w.addResource({ id: "gmail:t-1", title: "見積もりの件", url: "https://mail.example.com/t-1", state: "open", data: { labelIds: ["INBOX"], snippet: "本文の頭" } })
    const { status, html } = await w.page(pathTo.resource("gmail:t-1"))
    expect(status).toBe(200)
    for (const text of ["見積もりの件", "本文の頭", "INBOX"]) expect(html).toContain(text)
    expect(hrefs(html)).toContain("https://mail.example.com/t-1")
    expect(textIn(html, '[data-testid="resource-id"] *')).toBe("gmail:t-1")
    const withheld = elementsIn(html).filter(({ attributes }) => attributes["data-withheld"] !== undefined).map(({ attributes }) => attributes["data-path"])
    expect(withheld).toEqual(["resource.title"])
    // 題と data.snippet
    expect(byTestId(html, "withheld")).toHaveLength(2)
    one(html, "no-relations")
  })

  test("設定から外した source の Resource も開け、source のほかの全部の値が未信頼になる", async () => {
    const w = world()
    w.addResource({ id: "removed:1", title: "外した題", url: "https://example.com/1", data: { v: "外した値" } })
    const { html } = await w.page(pathTo.resource("removed:1"))
    one(html, "unknown-source")
    const trusted = elementsIn(html).filter(({ attributes }) => attributes["data-path"] !== undefined && attributes["data-untrusted"] === undefined).map(({ attributes }) => attributes["data-path"])
    // observedAt は Observation が書いた時刻
    expect(trusted).toEqual(["resource.source", "resource.observedAt"])
    expect(without(html, ".outside")).not.toContain("外した値")
    expect(without(without(html, ".outside"), "h2, title")).not.toContain("外した題")
  })

  test("GitHub のラベルと担当は detail に出す", async () => {
    const w = world()
    w.addResource({ id: "github:example/app#1" })
    w.db.run(`INSERT INTO item_meta (key, labels, assignees, updated_at) VALUES ('example/app#1', '["bug"]', '["someone"]', '2026-12-01T00:00:00Z')`)
    const detail = partOf((await w.page(pathTo.resource("github:example/app#1"))).html, "resource.detail")
    expect(detail).toContain("bug")
    expect(detail).toContain("someone")
  })

  test("%、/、#、?、日本語などを含む id が開け、同じ住所の POST で関連を足して外せる", async () => {
    const w = world()
    w.addResource({ id: "test:other" })
    for (const [i, id] of ODD_IDS.entries()) {
      w.addResource({ id, title: `題${i}` })
      const opened = await w.page(pathTo.resource(id))
      expect([id, opened.status, textIn(opened.html, "h2 *")]).toEqual([id, 200, `題${i}`])
      const added = await w.send(pathTo.resource(id), { do: "add", to: "test:other", type: "related" })
      expect([added.status, added.location]).toEqual([303, `${pathTo.resource(id)}#relations`])
      expect((await w.send(pathTo.resource("test:other"), { do: "add", to: id, type: "related" })).status).toBe(303)
      expect(byTestId((await w.page(pathTo.resource("test:other"))).html, "relation").some((row) => row["data-direction"] === "out" && row["data-known"] === "true")).toBe(true)
      expect((await w.send(pathTo.resource("test:other"), { do: "remove", encodedTo: encodeURIComponent(id), type: "related" })).status).toBe(303)
      expect((await w.send(pathTo.resource(id), { do: "remove", encodedTo: "test%3Aother", type: "related" })).status).toBe(303)
      expect(w.db.query("SELECT * FROM resource_relations").all()).toEqual([])
    }
  })

  test("直近の Event を20件まで出す。無い id は404", async () => {
    const w = world()
    w.addResource({ id: "test:1" })
    const ids = Array.from({ length: 25 }, (_, i) => w.addEvent({ resource: "test:1", at: NOW + i }))
    const { html } = await w.page(pathTo.resource("test:1"))
    expect(one(html, "recent")["data-count"]).toBe("20")
    expect(rowsIn(html)).toEqual(ids.reverse().slice(0, 20).map(String))
    const gone = await w.page(pathTo.resource("test:2"))
    expect(gone.status).toBe(404)
    one(gone.html, "missing")
    expect((await w.send(pathTo.resource("test:2"), { do: "add", to: "test:1", type: "related" })).status).toBe(404)
  })
})

const fieldsOf = (html: string, form: string) => {
  const start = html.indexOf(`data-testid="${form}"`)
  return Object.fromEntries(
    elementsIn(`<form ${html.slice(start, html.indexOf("</form>", start))}</form>`).flatMap(({ tag, attributes }): [string, string][] => (attributes.name === undefined || !["input", "button"].includes(tag) ? [] : [[attributes.name, attributes.value ?? ""]])),
  )
}
const relationRows = (html: string) => byTestId(html, "relation").map((row) => [row["data-direction"], row["data-other"], row["data-type"], row["data-origin"]])

describe("関連の節（9.1）", () => {
  test("画面のフォームのとおりに送ると、足せて、外せる。Event が1つずつ増える", async () => {
    const w = world()
    const from = w.addResource({ id: "test:acme/app#1" })
    const to = w.addResource({ id: "test:acme/app#2", title: "相手の題", state: "closed" })
    const first = await w.page(pathTo.resource(from))
    const form = fieldsOf(first.html, "add-relation")
    expect(form).toEqual({ do: "add", to: "", type: "related" })
    expect((await w.send(pathTo.resource(from), { ...form, to })).status).toBe(303)
    const added = await w.page(pathTo.resource(from))
    expect(relationRows(added.html)).toEqual([["out", to, "related", "manual.person"]])
    for (const text of ["相手の題", "closed"]) expect(added.html).toContain(text)
    expect((await w.send(pathTo.resource(from), { ...form, to })).status).toBe(303)
    expect(w.all().observation_events).toHaveLength(1)
    expect((await w.send(pathTo.resource(from), fieldsOf(added.html, "remove-relation"))).status).toBe(303)
    one((await w.page(pathTo.resource(from))).html, "no-relations")
    expect((w.all().observation_events as { type: string; actor: string }[]).map(({ type, actor }) => [type, actor])).toEqual([
      ["manual.relation.added", PERSON.id!],
      ["manual.relation.removed", PERSON.id!],
    ])
  })

  test("足したことと外したことの Event を開くと、書いた人と相手の id が外から来た値の箱で見え、印と断り書きは無い", async () => {
    const w = world()
    w.addResource({ id: "test:a" })
    w.addResource({ id: "test:b" })
    await w.send(pathTo.resource("test:a"), { do: "add", to: "test:b", type: "related" })
    await w.send(pathTo.resource("test:a"), { do: "remove", encodedTo: "test%3Ab", type: "related" })
    const ids = rowsIn((await w.page(pathTo.resource("test:a"))).html)
    expect(ids).toHaveLength(2)
    for (const id of ids) {
      const { status, html } = await w.page(pathTo.event(Number(id)))
      expect(status).toBe(200)
      absent(html, "unknown-source")
      absent(html, "withheld")
      const boxed = textIn(html, ".outside *")
      for (const value of [PERSON.id!, "test:b"]) expect([value, boxed.includes(value)]).toEqual([value, true])
    }
  })

  test("「外す」は、ここから人が書いた関連だけに出す。相手から人が書いたものは、相手の画面へのリンクにする", async () => {
    const w = world()
    for (const id of ["test:a", "test:b", "test:c", "test:d"]) w.addResource({ id })
    w.addEdge("test:a", "test:b", { origin: "manual.person" })
    w.addEdge("test:a", "test:c")
    w.addEdge("test:a", "test:未観測")
    w.addEdge("test:d", "test:a", { origin: "manual.person" })
    const { html } = await w.page(pathTo.resource("test:a"))
    expect(relationRows(html)).toEqual([
      ["out", "test:b", "mentions", "manual.person"],
      ["out", "test:c", "mentions", "test.body"],
      ["out", "test:未観測", "mentions", "test.body"],
      ["in", "test:d", "mentions", "manual.person"],
    ])
    expect(byTestId(html, "remove-relation")).toHaveLength(1)
    expect(fieldsOf(html, "remove-relation")).toEqual({ encodedTo: "test%3Ab", type: "mentions", do: "remove" })
    expect(hrefs(html)).toContain(`${pathTo.resource("test:d")}#relations`)
    expect(hrefs(html)).not.toContain(pathTo.resource("test:未観測"))
    expect(byTestId(html, "relation").map((row) => row["data-known"])).toEqual(["true", "true", "false", "true"])
  })

  test("Adapter の関連が50件を超えても、人の関連は出て、外せる。出していない関連があることも書く", async () => {
    const w = world()
    w.addResource({ id: "test:a" })
    w.addResource({ id: "test:b" })
    // 主キーの順で manual.person より前に並ぶ origin にする
    const origin = "github.body"
    for (let i = 0; i < 49; i++) w.addEdge("test:a", `test:n${i}`, { origin })
    absent((await w.page(pathTo.resource("test:a"))).html, "relations-cut")
    for (let i = 49; i < 60; i++) w.addEdge("test:a", `test:n${i}`, { origin })
    await w.send(pathTo.resource("test:a"), { do: "add", to: "test:b", type: "related" })
    const { html } = await w.page(pathTo.resource("test:a"))
    expect(relationRows(html)).toHaveLength(51)
    expect(relationRows(html)[0]).toEqual(["out", "test:b", "related", "manual.person"])
    expect(byTestId(html, "remove-relation")).toHaveLength(1)
    one(html, "relations-cut")
  })

  test("type の候補は、この Resource の関連にもう使われていて、書ける形のもの", async () => {
    const w = world()
    w.addResource({ id: "test:a" })
    for (const [to, type] of [["test:1", "closes"], ["test:2", "closes"], ["test:3", "refs"], ["test:4", "Not-A-Type"]]) w.addEdge("test:a", to, { type })
    const { html } = await w.page(pathTo.resource("test:a"))
    const list = html.slice(html.indexOf('<datalist id="relation-types">'), html.indexOf("</datalist>"))
    expect(elementsIn(`${list}</datalist>`).flatMap(({ tag, attributes }) => (tag === "option" ? [attributes.value] : []))).toEqual(["closes", "refs"])
  })

  test("?to= と ?type= で開くと、欄を埋め、相手の題と状態を出す。開いただけでは何も書かない", async () => {
    const w = world()
    w.addResource({ id: "test:a" })
    w.addResource({ id: "test:acme/app#2", title: "相手の題", state: "相手の状態" })
    const before = w.all()
    const path = `${pathTo.resource("test:a")}?to=${encodeURIComponent("test:acme/app#2")}&type=billed_by`
    const { html } = await w.page(path)
    expect(fieldsOf(html, "add-relation")).toEqual({ do: "add", to: "test:acme/app#2", type: "billed_by" })
    expect(one(html, "candidate")).toMatchObject({ "data-known": "true", "data-filled": "true" })
    const shown = textIn(html, '[data-testid="candidate"] *')
    for (const text of ["相手の題", "相手の状態", "acme/app#2"]) expect(shown).toContain(text)
    expect(w.all()).toEqual(before)
    expect((await w.send(path, fieldsOf(html, "add-relation"))).location).toBe(`${pathTo.resource("test:a")}#relations`)

    expect(one((await w.page(`${pathTo.resource("test:a")}?to=test%3Anone`)).html, "candidate")["data-known"]).toBe("false")
    absent((await w.page(pathTo.resource("test:a"))).html, "candidate")
  })

  test("見えない文字を含む id は、?to= では欄に入れない。人の関連があれば外せる", async () => {
    const w = world()
    const odd = "test:a\u202eb\u200b"
    w.addResource({ id: "test:a" })
    w.addResource({ id: odd })
    const candidate = await w.page(`${pathTo.resource("test:a")}?to=${encodeURIComponent(odd)}`)
    expect(one(candidate.html, "candidate")).toMatchObject({ "data-known": "true", "data-filled": "false" })
    expect(fieldsOf(candidate.html, "add-relation").to).toBe("")
    w.addEdge("test:a", odd, { origin: "manual.person", type: "related" })
    const { html } = await w.page(pathTo.resource("test:a"))
    expect([hiddenIn(candidate.html), hiddenIn(html)]).toEqual([[], []])
    await w.send(pathTo.resource("test:a"), fieldsOf(html, "remove-relation"))
    expect(w.all().resource_relations).toEqual([])
  })

  test("断られたときは、打った値を残し、理由を欄の上に出し、D1 を変えない（9.2）", async () => {
    const w = world()
    w.addResource({ id: "test:a" })
    w.addResource({ id: "test:b" })
    for (let i = 0; i < PERSON_RELATIONS_MAX; i++) w.addEdge("test:b", w.addResource({ id: `test:n${i}` }), { origin: "manual.person" })
    const before = w.all()
    const refused = async (from: string, fields: Record<string, string>, status: number, path: string) => {
      const reply = await w.send(pathTo.resource(from), { do: "add", ...fields })
      expect([fields, reply.status]).toEqual([fields, status])
      const form = reply.html.slice(reply.html.indexOf('data-testid="add-relation"'))
      expect(elementsIn(reply.html).filter(({ tag, attributes }) => tag === "li" && attributes["data-path"] !== undefined).map(({ attributes }) => attributes["data-path"])).toEqual([path])
      expect(form.indexOf('data-testid="problems"')).toBeLessThan(form.indexOf('id="relation-to"'))
      expect(fieldsOf(reply.html, "add-relation")).toMatchObject(fields)
      expect(w.app.counts().batches).toBeLessThanOrEqual(6)
    }
    await refused("test:a", { to: "test:none", type: "related" }, 400, "toId")
    await refused("test:a", { to: "test:a", type: "related" }, 400, "toId")
    await refused("test:a", { to: "test:b", type: "Bad Type" }, 400, "type")
    await refused("test:b", { to: "test:a", type: "related" }, 409, "")
    expect(w.all()).toEqual(before)
  })

  test("知らない操作、読めない encodedTo、フォームでない本文は400、大きすぎる本文は413で、D1 を変えない", async () => {
    const w = world()
    w.addResource({ id: "test:a" })
    const before = w.all()
    for (const fields of [{}, { do: "drop" }, { do: "remove", type: "related" }, { do: "remove", encodedTo: "%zz", type: "related" }] as Record<string, string>[]) expect([fields, (await w.send(pathTo.resource("test:a"), fields)).status]).toEqual([fields, 400])
    expect((await w.send(pathTo.resource("test:a"), { do: "add", to: "a".repeat(200_000) })).status).toBe(413)
    expect(w.all()).toEqual(before)
  })

  test("サービストークンと AI の呼び手は、画面を開けず、関連を足せず、外せない", async () => {
    for (const caller of [TOKEN, AGENT]) {
      const w = world({ caller })
      w.addResource({ id: "test:a" })
      w.addResource({ id: "test:b" })
      w.addEdge("test:a", "test:b", { origin: "manual.person", type: "related" })
      const before = w.all()
      for (const path of ["/events", "/events/1", "/resources", pathTo.resource("test:a")]) expect([path, (await w.page(path)).status]).toEqual([path, 403])
      expect((await w.send(pathTo.resource("test:a"), { do: "add", to: "test:b", type: "other" })).status).toBe(403)
      expect((await w.send(pathTo.resource("test:a"), { do: "remove", encodedTo: "test%3Ab", type: "related" })).status).toBe(403)
      expect(w.all()).toEqual(before)
    }
  })
})

describe("外から来た値（7章）", () => {
  const HOSTILE = `<script>alert(1)</script></textarea></td></table><img src=x onerror=alert(1)>"'><a href="javascript:alert(1)">\u202e\u0007\u200b\u{e0041}`
  const fill = (w: World, value: string, url: string) => {
    const a = w.addResource({ id: `test:${value}`, type: value, title: value, url, state: value, data: { [value]: value, list: [value] } })
    const b = w.addResource({ id: `removed:${value}`, type: value, title: value, url, state: value })
    w.addEdge(a, b, { origin: "manual.person", type: "related" })
    w.addEdge(b, a, { origin: value, type: value })
    w.addEdge(a, `unseen:${value}`, { origin: value, type: value })
    const event = w.addEvent({ source: "removed", type: value, key: value, resource: a, actor: value, before: { [value]: value }, after: { v: value }, payload: value, cause: value })
    w.db.prepare("INSERT INTO hook_versions (hook_id, version, definition, created_at) VALUES ('h_1', 1, ?, 1)").run(JSON.stringify({ name: value }))
    w.db.prepare("INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, error_code, attempts, max_attempts, due_at, expires_at, created_at, updated_at) VALUES ('h_1:1', 'h_1', 1, ?, 0, 'failed', 'rejected', 1, 3, 1, 2, 1, 1)").run(event)
    const q = encodeURIComponent(value)
    return ["/events", `/events?type=${q}&source=${q}`, pathTo.event(event), "/resources", `/resources?q=${q}&source=${q}`, pathTo.resource(a), pathTo.resource(b), `${pathTo.resource(a)}?to=${encodeURIComponent(b)}&type=${q}`, `${pathTo.resource(a)}?to=${q}`]
  }

  test("script、textarea の終わり、向きを変える文字、javascript: の URL が、HTML として働かない", async () => {
    const hostile = world()
    const plain = world()
    const paths = fill(hostile, HOSTILE, "javascript:alert(1)")
    const same = fill(plain, "ふつうの値", "ftp://example.com/")
    for (const [i, path] of paths.entries()) {
      const { status, html } = await hostile.page(path)
      expect([path, status]).toEqual([path, 200])
      // 選択肢は値の順に並ぶので、値が違うと並びも違う
      const shape = shapeOf(html).sort()
      // 見えない文字を含む相手の id は欄に入れないので、その1か所だけ知らせの色が違う
      if (!path.includes("?to=")) expect({ path, shape }).toEqual({ path, shape: shapeOf((await plain.page(same[i])).html).sort() })
      expect({ path, tags: shape.filter((name) => /^(?:script|img)\b|\bonerror\b/.test(name)) }).toEqual({ path, tags: [] })
      expect({ path, schemes: otherSchemes(html), hidden: hiddenIn(html) }).toEqual({ path, schemes: [], hidden: [] })
    }
    const refused = await hostile.send(paths[5], { do: "add", to: HOSTILE, type: HOSTILE })
    expect([refused.status, otherSchemes(refused.html), hiddenIn(refused.html), shapeOf(refused.html).filter((name) => /^(?:script|img)\b/.test(name))]).toEqual([400, [], [], []])
  })
})

describe("無料プランの枠（11章）", () => {
  const full = () => {
    const w = world()
    w.addResource({ id: "github:example/app#1" })
    w.addResource({ id: "test:b" })
    w.addEdge("github:example/app#1", "test:b")
    const github = w.addEvent({ source: "github", type: "issue.opened", key: "d-1", resource: "github:example/app#1" })
    return { w, github }
  }

  test("開くときの batch と文の数。何も書かない", async () => {
    const { w, github } = full()
    const before = w.all()
    const counts = async (path: string) => {
      expect((await w.page(path)).status).toBe(200)
      const { batches, statements } = w.app.counts()
      return [batches, statements]
    }
    expect(await counts("/events")).toEqual([3, 5])
    expect(await counts("/events?source=github&type=issue.*")).toEqual([3, 5])
    expect(await counts(pathTo.event(github))).toEqual([3, 6])
    expect(await counts("/resources")).toEqual([2, 4])
    expect(await counts("/resources?q=app&source=github")).toEqual([2, 4])
    expect(await counts(pathTo.resource("github:example/app#1"))).toEqual([4, 9])
    expect(await counts(`${pathTo.resource("github:example/app#1")}?to=test%3Ab`)).toEqual([4, 9])
    expect(w.all()).toEqual(before)
  })

  test("足す POST は2回、外す POST は1回の batch。断られて画面を描き直しても6回以内", async () => {
    const { w } = full()
    const path = pathTo.resource("github:example/app#1")
    await w.send(path, { do: "add", to: "test:b", type: "related" })
    expect(w.app.counts()).toEqual({ batches: 2, statements: 4 })
    await w.send(path, { do: "remove", encodedTo: "test%3Ab", type: "related" })
    expect(w.app.counts()).toEqual({ batches: 1, statements: 2 })
    await w.send(path, { do: "add", to: "test:none", type: "related" })
    expect(w.app.counts()).toEqual({ batches: 5, statements: 10 })
  })

  const BIG = ["executions", "observation_events", "resources", "resource_relations", "hook_versions", "interventions"]

  test("どの画面の文も、大きい表を端から全部は読まない。索引の順に読む文は LIMIT で止まる", async () => {
    const db = filled()
    const exec = sqliteExecutor(db)
    const sent: Statement[] = []
    const screen: Screen = {
      displayRepo: (repo) => repo,
      exec: { batch: (statements) => (sent.push(...statements), exec.batch(statements)) },
      deps: hookDeps({ ...ENV, DB: sqliteD1(db).binding }, readers),
      shown: personBoundaries(ENV),
      caller: PERSON,
      now: NOW,
    }
    for (const query of [{}, { source: "test" }, { type: "thing.*" }, { source: "test", type: "thing.changed" }]) expect((await readEventList(screen, query)).read.ok).toBe(true)
    for (const query of [{}, { source: "test" }, { q: "題" }, { source: "test", q: "題" }]) expect((await readResourceList(screen, query)).read.ok).toBe(true)
    expect(await readEventPage(screen, "7")).not.toBeNull()
    expect(await readResourcePage(screen, "test:7", "test:8")).not.toBeNull()
    for (const analyzed of [false, true]) {
      if (analyzed) db.run("ANALYZE")
      for (const { sql, params } of sent) {
        const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map(({ detail }) => detail)
        const scans = plan.filter((step) => [...BIG, "[a-z]"].some((table) => new RegExp(`^SCAN ${table}( |$)`).test(step)))
        const stops = /ORDER BY (?:k0|observed_at) DESC(?:, k1 DESC)? LIMIT/.test(sql) && scans.every((step) => ["SCAN observation_events", "SCAN resources USING INDEX resources_observed_idx"].includes(step))
        expect({ sql, scans: stops ? [] : scans }).toEqual({ sql, scans: [] })
      }
    }
  })
})

function filled(): Database {
  const db = migratedDatabase()
  db.transaction(() => {
    const event = db.prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at) VALUES (?1, 'thing.changed', ?2, ?3, ?4, ?4)")
    const resource = db.prepare("INSERT INTO resources (id, source, type, external_id, title, data, updated_at, observed_at) VALUES (?1, ?2, 'thing', ?3, '題', '{}', 1, ?4)")
    const relation = db.prepare("INSERT INTO resource_relations (from_id, origin, to_id, type) VALUES (?1, ?2, ?3, 'mentions')")
    const version = db.prepare("INSERT INTO hook_versions (hook_id, version, definition, created_at) VALUES (?1, ?2, '{\"name\":\"h\"}', 1)")
    const execution = db.prepare("INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, created_at, updated_at) VALUES (?1, ?2, 1, ?3, 0, 'sent', 1, 3, 1, 2, ?3, 1)")
    for (let i = 1; i <= 20_000; i++) {
      const source = ["test", "ci", "github"][i % 3]
      event.run(source, `k${i}`, `test:${i % 5_000}`, i)
      execution.run(`h_${i % 200}:${i}`, `h_${i % 200}`, i)
      if (i <= 10_000) resource.run(`test:${i}`, "test", String(i), i)
      if (i <= 10_000) relation.run(`test:${i % 2_000}`, i % 2 ? "test.body" : "manual.person", `test:${i}`)
      if (i <= 2_000) version.run(`h_${i % 200}`, Math.ceil(i / 200))
    }
  })()
  return db
}
