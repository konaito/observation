import type { Database } from "bun:sqlite"
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { startFakeAi, type FakeAi } from "../../scripts/fake-ai"
import * as hookRoute from "../../routes/(screen)/hooks/[id]"
import * as hooksRoute from "../../routes/(screen)/hooks/index"
import * as newRoute from "../../routes/(screen)/hooks/new"
import { parseDefinition } from "../../src/core/hooks/definition"
import { countCancellable, createHook, updateHook } from "../../src/core/hooks/store"
import type { HookDefinition, HttpAction } from "../../src/core/hooks/types"
import type { Executor } from "../../src/core/types"
import type { Caller } from "../../src/server/access"
import { checkDefinition } from "../../src/server/hook-api"
import { choicesStatements, jsonErrorAt, readTyped, together } from "../../src/server/screen/hooks"
import { differences, readDefinition, type Part } from "../../src/server/screen/reading"
import { JUDGE_SAMPLE, SAMPLES } from "../../src/server/screen/samples"
import type { JudgeLimits } from "../../src/core/judge"
import { withLimits } from "../../src/judges/settings"
import { migratedDatabase, sqliteExecutor } from "../helpers/sqlite"
import { elementsIn, hiddenIn, otherSchemes, screenApp, shapeOf } from "./helpers"

const spies: { mockRestore: () => void }[] = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

const TARGETS = { notify: { origin: "https://notify.example.com" }, guarded: { origin: "https://guarded.example.com", approval: true } }
const ENV = { HOOK_TARGETS: JSON.stringify(TARGETS) }
const ROUTES = { "/hooks": hooksRoute, "/hooks/new": newRoute, "/hooks/:id": hookRoute }
const LIMIT = { batches: 6, statements: 20 }

const definition: HookDefinition = {
  name: "example",
  trigger: { event: "test.thing.updated" },
  conditions: [{ path: "event.after.title", op: "eq", value: "合う" }],
  action: { type: "http", target: "notify", method: "POST", path: "/messages", headers: { authorization: "Bearer {{secret.token}}" }, body: { text: "{{event.after.title}}" } },
}

function app(options: { caller?: Caller | null; env?: Record<string, unknown>; db?: Database } = {}) {
  return screenApp(ROUTES as never, { env: ENV, ...options })
}

function addEvent(db: Database, title = "合う", type = "test.thing.updated"): number {
  return Number(
    db.prepare("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, after) VALUES ('manual', ?, ?, 0, ?, ?)").run(type, crypto.randomUUID(), Date.now(), JSON.stringify({ title })).lastInsertRowid,
  )
}

const byTestId = (html: string, id: string) => elementsIn(html).filter(({ attributes }) => attributes["data-testid"] === id)
const attribute = (html: string, id: string, name: string) => byTestId(html, id)[0]?.attributes[name]
/** textarea の中身。HTML のエスケープを戻す */
const textareaIn = (html: string) => {
  const found = /<textarea[^>]*data-testid="definition"[^>]*>([\s\S]*?)<\/textarea>/.exec(html)?.[1]
  return found?.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&")
}
const hookRow = (db: Database, id: string) => db.query("SELECT version, enabled FROM hooks WHERE id = ?").get(id) as { version: number; enabled: number } | null
const totalChanges = (db: Database) => (db.query("SELECT total_changes() AS n").get() as { n: number }).n
const locationOf = (response: Response) => response.headers.get("location") ?? ""
const idFrom = (location: string) => decodeURIComponent(location.split("/").pop()!.split("?")[0])

async function created(a: ReturnType<typeof app>, value: HookDefinition = definition): Promise<string> {
  const response = await a.post("/hooks/new", { do: "create", definition: JSON.stringify(value) })
  expect(response.status).toBe(303)
  return idFrom(locationOf(response))
}

describe("見本", () => {
  test("7つの見本が、例の宛先とつなぐと parseDefinition を通る。承認の要る宛先でも通る", () => {
    expect(SAMPLES.map(({ name }) => name)).toEqual(["event", "schedule", "delay", "approval", "track", "answer", "notify"])
    for (const sample of SAMPLES)
      for (const target of Object.keys(TARGETS)) {
        const made = sample.make({ event: "github.issue.labeled", target, origin: "https://observation.example.com", notify: false })
        expect([sample.name, parseDefinition(made, TARGETS, null)]).toEqual([sample.name, { ok: true, value: made }])
      }
  })
  test("見本の決まり。notify はきっかけが intervention.requested だけで、本文に自分の画面の住所を入れる", () => {
    const at = (name: string) => SAMPLES.find((s) => s.name === name)!.make({ event: "x.y", target: "notify", origin: "https://observation.example.com", notify: false })
    expect(at("notify").trigger).toEqual({ event: "intervention.requested" })
    expect(JSON.stringify((at("notify").action as HttpAction).body)).toContain("https://observation.example.com/inbox/{{event.after.interventionId}}")
    expect(at("schedule").trigger).toMatchObject({ schedule: { timezone: "Asia/Tokyo" } })
    expect(at("delay").trigger).toMatchObject({ event: "x.y", delayMinutes: 4320 })
    expect(at("approval").policy).toEqual({ approval: true })
    expect((at("track").action as HttpAction).track).toBeDefined()
    expect(at("answer").trigger).toEqual({ event: "intervention.resolved" })
  })
})

describe("読み下し", () => {
  const flat = (parts: Part[]) => parts.map((p) => (typeof p === "string" ? p : "quoted" in p ? `「${p.quoted}」` : `<${p.code}>`)).join("")
  const lines = (d: HookDefinition) => Object.fromEntries(readDefinition(d, TARGETS, null).map((line) => [line.key, flat(line.parts)]))

  test("きっかけ、条件、すること、外へ出る値、承認、追うか、上限。書いた人の文字は引用符で囲む", () => {
    const read = lines({
      ...definition,
      conditions: [{ any: [{ path: "event.after.title", op: "contains", value: "急ぎ", ignoreCase: true }, { path: "resource.state", op: "eq", value: "open", not: true }] }],
      action: { ...(definition.action as HttpAction), path: "/rooms/{{resource.id}}", body: { text: "{{event.after.title}}", hook: "{{hook.name}}" } },
    })
    expect(read).toEqual({
      name: "「example」",
      trigger: "「test.thing.updated」のEventが届いたとき",
      conditions: "次のどれか1つ（<event.after.title>が「急ぎ」を含む（大文字と小文字を区別しない） / 次の逆:<resource.state>が「open」と同じ）",
      action: "「notify」（notify.example.com）へ<POST /rooms/{{resource.id}}>を送る",
      outbound: "送り先はnotify.example.com。外から来た値になりうるもの: <resource.id>、<event.after.title>。Observationの値: <hook.name>。headerに入れる秘密の値: 「token」",
      approval: "承認は待たない",
      track: "追わない。相手が受け付けたら終わり",
      limits: "1時間に20回まで始める。1回の実行で3回まで送る",
    })
  })
  test("path に入れる秘密の値は、header の分と分けて出す", () => {
    const path = "/{{secret.room}}/{{secret.token}}"
    expect(lines({ ...definition, action: { ...(definition.action as HttpAction), path, body: { text: "固定" } } }).outbound).toBe("送り先はnotify.example.com。外から来た値になりうるものは入れない。headerに入れる秘密の値: 「token」。pathに入れる秘密の値: 「room」、「token」")
    expect(lines({ ...definition, action: { ...(definition.action as HttpAction), path, headers: undefined, body: { text: "固定" } } }).outbound).toBe("送り先はnotify.example.com。外から来た値になりうるものは入れない。pathに入れる秘密の値: 「room」、「token」")
  })
  test("宛先の設定の承認、policy の承認、時刻、待ち、追う、クールダウン", () => {
    expect(lines({ ...definition, action: { ...(definition.action as HttpAction), target: "guarded" } }).approval).toBe("送る前に人の承認を待つ（宛先の設定）")
    expect(lines({ ...definition, policy: { approval: true } }).approval).toBe("送る前に人の承認を待つ（policy.approval）")
    expect(lines({ ...definition, trigger: { schedule: { cron: "0 9 * * 1-5", timezone: "Asia/Tokyo" } } }).trigger).toBe("時刻「0 9 * * 1-5」（Asia/Tokyo）が来たとき")
    expect(lines({ ...definition, trigger: { event: ["a.b", "c.d"], delayMinutes: 60 } }).trigger).toBe("「a.b」か「c.d」のEventが届いたとき。60分待ち、resource.の条件は待った後の値で決める")
    const tracked = SAMPLES.find((s) => s.name === "track")!.make({ event: "a.b", target: "notify", origin: "", notify: false })
    expect(lines({ ...tracked, policy: { review: true, cooldownMinutes: 30, maxPerHour: 5, maxAttempts: 1 } })).toMatchObject({
      track: "追う。<GET /jobs/{{run.id}}>で状態を読む。成功した後に人の確認を待つ",
      limits: "1時間に5回まで始める。1回の実行で1回まで送る。同じ対象では30分のあいだ送らない",
    })
    expect(lines({ ...tracked, policy: { stopOnRunFailures: true } }).track).toBe("追う。<GET /jobs/{{run.id}}>で状態を読む。仕事が3回続けて失敗したらHookを止める")
    expect(lines({ ...definition, conditions: [], action: { ...(definition.action as HttpAction), target: "gone", body: { text: "固定" } } })).toMatchObject({
      conditions: "無い。きっかけのEventで毎回送る",
      action: "「gone」（設定のtargetsに無い宛先）へ<POST /messages>を送る",
      outbound: "送り先は設定に無い。外から来た値になりうるものは入れない。headerに入れる秘密の値: 「token」",
    })
  })
})

describe("値の差", () => {
  test("キーの並びだけの違いは出さない。変わった path と前の値、いまの値", () => {
    expect(differences({ a: 1, b: { c: 2, d: [1, 2] } }, { b: { d: [1, 2], c: 2 }, a: 1 })).toEqual([])
    expect(differences({ a: 1, b: { c: 2, d: [1, 2] }, gone: true }, { a: 1, b: { c: 3, d: [1] }, added: "x" })).toEqual([
      { path: "added", before: undefined, after: "x" },
      { path: "b.c", before: 2, after: 3 },
      { path: "b.d.1", before: 2, after: undefined },
      { path: "gone", before: true, after: undefined },
    ])
    expect(differences({ a: { b: 1 } }, { a: [1] })).toEqual([{ path: "a", before: { b: 1 }, after: [1] }])
  })
})

describe("打った定義の読み方", () => {
  test("JSON として読めないときは、行と文字の位置を返す。読めれば値を返す", () => {
    const at = (text: string) => {
      const read = readTyped(text)
      return read.ok ? read.value : read.problem.message
    }
    expect(at('{\n  "a": 1,\n}')).toBe("JSONとして読めない。3行目の1文字目")
    expect(at('{\n  "a": 1\n  "b": 2\n}')).toBe("JSONとして読めない。3行目の3文字目")
    expect(at('{"a": [1, 2')).toBe("JSONとして読めない。1行目の12文字目で終わっている")
    expect(at("")).toBe("JSONとして読めない。1行目の1文字目で終わっている")
    expect(at('{"a": "\\x"}')).toBe("JSONとして読めない。1行目の9文字目")
    expect(at('{"a": 01}')).toBe("JSONとして読めない。1行目の8文字目")
    expect(at('{"a": "\\u12G4"}')).toBe("JSONとして読めない。1行目の9文字目")
    expect(at('{"a": "改\n行"}')).toBe("JSONとして読めない。1行目の9文字目")
    expect(at('{"a": [1, {"b": null}], "c": "\\u00e9"}')).toEqual({ a: [1, { b: null }], c: "é" })
  })
  test("位置の探し方は、JSON.parse が読めるものを全部読める", () => {
    for (const text of ['{"a":-1.5e+3,"b":[true,false,null],"c":"\\"\\\\\\/\\b\\f\\n\\r\\t"}', " [ ] ", '"x"', "0", JSON.stringify(SAMPLES.map((s) => s.make({ event: "a", target: "b", origin: "c", notify: false })), null, 2)])
      expect([text, jsonErrorAt(text)]).toEqual([text, text.length])
  })
})

describe("together", () => {
  test("同じ時に呼んだ batch を1回にまとめ、結果を呼んだ所へ分けて返す。後から呼んだものは別の回にする", async () => {
    const db = migratedDatabase()
    const sent: number[] = []
    const inner = sqliteExecutor(db)
    const exec: Executor = { batch: (statements) => (sent.push(statements.length), inner.batch(statements)) }
    const x = together(exec)
    const one = (n: number) => ({ sql: `SELECT ${n} AS n`, params: [] })
    const [a, b] = await Promise.all([x.batch([one(1), one(2)]), x.batch([one(3)])])
    expect([a.map((r) => r.rows[0].n), b.map((r) => r.rows[0].n)]).toEqual([[1, 2], [3]])
    await x.batch([one(4)])
    expect(sent).toEqual([3, 1])
  })
  test("D1 が失敗すれば、まとめた全部が失敗する", async () => {
    const x = together({ batch: () => Promise.reject(new Error("だめ")) })
    const results = await Promise.allSettled([x.batch([{ sql: "SELECT 1", params: [] }]), x.batch([{ sql: "SELECT 2", params: [] }])])
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"])
  })
})

describe("画面の操作だけで、作る、確かめる、試す、有効にする、止める、直す、消す", () => {
  test("通しで動かす。外へは1回も送らない", async () => {
    const fetched = spyOn(globalThis, "fetch")
    spies.push(fetched)
    const a = app()
    const event = addEvent(a.db)

    const empty = await (await a.get("/hooks")).text()
    expect(byTestId(empty, "no-hooks")).toHaveLength(1)
    expect(byTestId(empty, "screen-nav")).toHaveLength(1)
    expect(elementsIn(empty).some(({ tag, attributes }) => tag === "a" && attributes.href === "/hooks" && attributes["aria-current"] === "page")).toBe(true)

    const opened = await a.get("/hooks/new?sample=event&type=test.thing.updated&target=notify")
    expect(opened.status).toBe(200)
    const sample = JSON.parse(textareaIn(await opened.text())!)
    expect(sample).toEqual(SAMPLES[0].make({ event: "test.thing.updated", target: "notify", origin: "http://localhost", notify: false }))

    const before = totalChanges(a.db)
    const checked = await a.post("/hooks/new", { do: "check", definition: JSON.stringify(definition, null, 2) })
    const checkedHtml = await checked.text()
    expect(checked.status).toBe(200)
    expect(totalChanges(a.db)).toBe(before)
    expect(byTestId(checkedHtml, "try-result").map(({ attributes }) => [attributes["data-event-id"], attributes["data-sends"]])).toEqual([[String(event), "true"]])
    expect(byTestId(checkedHtml, "reading")).toHaveLength(1)
    expect(textareaIn(checkedHtml)).toBe(JSON.stringify(definition, null, 2))

    const id = await created(a)
    expect(hookRow(a.db, id)).toEqual({ version: 1, enabled: 0 })
    const page = await (await a.get(`/hooks/${encodeURIComponent(id)}`)).text()
    expect(attribute(page, "hook-state", "data-state")).toBe("stopped")
    expect(byTestId(page, "enable")).toHaveLength(1)
    expect(byTestId(page, "no-executions")).toHaveLength(1)

    const tried = await a.post(`/hooks/${id}`, { do: "test", version: "1", eventId: "", definition: JSON.stringify(definition, null, 2) })
    expect(tried.status).toBe(200)
    expect(byTestId(await tried.text(), "try-result").map(({ attributes }) => attributes["data-sends"])).toEqual(["true"])

    expect(locationOf(await a.post(`/hooks/${id}`, { do: "enable", version: "1", definition: JSON.stringify(definition, null, 2) }))).toBe(`/hooks/${id}`)
    expect(hookRow(a.db, id)).toEqual({ version: 1, enabled: 1 })

    const ran = await a.post(`/hooks/${id}`, { do: "run", version: "1", eventId: String(event) })
    expect(ran.status).toBe(303)
    const after = await (await a.get(locationOf(ran))).text()
    expect(attribute(after, "message", "data-tone")).toBe("good")
    expect(byTestId(after, "executions")).toHaveLength(1)

    const edited = { ...definition, name: "直した" }
    expect((await a.post(`/hooks/${id}`, { do: "save", version: "1", definition: JSON.stringify(edited) })).status).toBe(303)
    expect(hookRow(a.db, id)).toEqual({ version: 2, enabled: 1 })

    expect((await a.post(`/hooks/${id}`, { do: "stop", version: "2" })).status).toBe(303)
    expect(hookRow(a.db, id)).toEqual({ version: 2, enabled: 0 })
    expect(a.db.query("SELECT status FROM executions").all()).toEqual([{ status: "cancelled" }])

    const list = await (await a.get("/hooks")).text()
    expect(byTestId(list, "hooks")).toHaveLength(1)
    expect(elementsIn(list).filter(({ tag, attributes }) => tag === "tr" && attributes["data-id"] === id)).toHaveLength(1)

    expect(locationOf(await a.post(`/hooks/${id}`, { do: "delete" }))).toBe("/hooks")
    expect(hookRow(a.db, id)).toBeNull()
    expect((await a.get(`/hooks/${id}`)).status).toBe(404)
    expect(fetched).toHaveBeenCalledTimes(0)
  })

  test("「確かめる」は、1件の画面からも D1 に書かず、外へ送らない。checkDefinition も同じ", async () => {
    const fetched = spyOn(globalThis, "fetch")
    spies.push(fetched)
    const a = app()
    addEvent(a.db)
    const id = await created(a)
    const before = totalChanges(a.db)
    const response = await a.post(`/hooks/${id}`, { do: "check", version: "1", definition: JSON.stringify({ ...definition, name: "{{hook.id}}" }) })
    expect(response.status).toBe(200)
    expect(byTestId(await response.text(), "checked")).toHaveLength(1)
    const reply = await checkDefinition(sqliteExecutor(a.db), { targets: TARGETS, secrets: {}, readers: {}, boundaries: { manual: { rules: [{ path: "**", exposed: true, untrusted: true }], expose: [] } }, fetch: fetched as never, now: Date.now, log: () => {} }, { definition })
    expect(reply).toMatchObject({ status: 200, body: { definition, results: [{ request: { body: { text: "合う" }, untrusted: ["/text"] } }] } })
    expect(totalChanges(a.db)).toBe(before)
    expect(fetched).toHaveBeenCalledTimes(0)
  })
})

describe("誤りと重なり", () => {
  const hostile = '{"name": "</textarea><script>alert(1)</script>\u202e",'

  test("JSON として読めない定義は400で、打った文字が残り、HTML として働かない", async () => {
    const a = app()
    for (const [path, extra] of [["/hooks/new", {}], [`/hooks/${await created(a)}`, { version: "1" }]] as const) {
      const response = await a.post(path, { do: "check", definition: hostile, ...extra })
      const html = await response.text()
      expect(response.status).toBe(400)
      expect(textareaIn(html)).toBe(hostile.replace("\u202e", "\\u202E"))
      expect(byTestId(html, "problems")).toHaveLength(1)
      const benign = await (await a.post(path, { do: "check", definition: '{"name": "x",', ...extra })).text()
      expect(shapeOf(html)).toEqual(shapeOf(benign))
      expect([hiddenIn(html), otherSchemes(html)]).toEqual([[], []])
    }
  })

  test("誤りのある定義は400で、誤りの場所を出し、打った文字が残る。何も書かない", async () => {
    const a = app()
    const broken = JSON.stringify({ ...definition, action: { ...(definition.action as HttpAction), target: "nowhere" }, extra: 1 }, null, 2)
    const before = totalChanges(a.db)
    for (const action of ["check", "create"]) {
      const html = await (await a.post("/hooks/new", { do: action, definition: broken })).text()
      expect(elementsIn(html).flatMap(({ tag, attributes }) => (tag === "li" && attributes["data-path"] !== undefined ? [attributes["data-path"]] : []))).toEqual(["extra", "action.target"])
      expect(textareaIn(html)).toBe(broken)
    }
    expect(totalChanges(a.db)).toBe(before)
  })

  test("版が進んだ後の保存と有効化は409で、打った定義が残り、いまの版の定義を横に出す", async () => {
    const a = app()
    const id = await created(a)
    const mine = JSON.stringify({ ...definition, name: "私の直し" }, null, 2)
    expect((await a.post(`/hooks/${id}`, { do: "save", version: "1", definition: JSON.stringify({ ...definition, name: "先の直し" }) })).status).toBe(303)
    for (const action of ["save", "enable"]) {
      const typed = action === "save" ? mine : JSON.stringify(definition, null, 2)
      const response = await a.post(`/hooks/${id}`, { do: action, version: "1", definition: typed })
      const html = await response.text()
      expect([action, response.status]).toEqual([action, 409])
      expect(textareaIn(html)).toBe(typed)
      expect(attribute(html, "conflict", "data-version")).toBe("2")
      expect(html).toContain("先の直し")
      expect(elementsIn(html).find(({ attributes }) => attributes.name === "version")?.attributes.value).toBe("2")
    }
    expect(hookRow(a.db, id)).toEqual({ version: 2, enabled: 0 })
  })

  test("直した定義を保存せずに有効にすると409で、止まったまま。打った文字が残る", async () => {
    const a = app()
    const id = await created(a)
    const typed = JSON.stringify({ ...definition, name: "まだ保存していない" })
    const response = await a.post(`/hooks/${id}`, { do: "enable", version: "1", definition: typed })
    expect(response.status).toBe(409)
    expect(textareaIn(await response.text())).toBe(typed)
    expect(hookRow(a.db, id)).toEqual({ version: 1, enabled: 0 })
  })

  test("知らない操作、無い Hook、番号の無い1回送る、無い Event", async () => {
    const a = app()
    const id = await created(a)
    expect((await a.post(`/hooks/${id}`, { do: "explode", version: "1" })).status).toBe(400)
    expect((await a.post("/hooks/new", { do: "explode", definition: "{}" })).status).toBe(400)
    expect((await a.get("/hooks/h_none")).status).toBe(404)
    expect((await a.post("/hooks/h_none", { do: "stop", version: "1" })).status).toBe(404)
    await a.post(`/hooks/${id}`, { do: "enable", version: "1" })
    const run = await a.post(`/hooks/${id}`, { do: "run", version: "1", eventId: "" })
    expect([run.status, attribute(await run.text(), "message", "data-tone")]).toEqual([400, "bad"])
    expect((await a.post(`/hooks/${id}`, { do: "test", version: "1", eventId: "999" })).status).toBe(404)
    expect((await a.post(`/hooks/${id}`, { do: "test", version: "1", eventId: "x" })).status).toBe(400)
    const other = await a.get(`/hooks/${id}?ran=${encodeURIComponent("h_other:m1")}`)
    expect(byTestId(await other.text(), "message")).toHaveLength(0)
  })

  test("宛先が設定に無いと、作れない理由と書き方を出す", async () => {
    const html = await (await app({ env: { HOOK_TARGETS: "" } }).get("/hooks/new")).text()
    expect(byTestId(html, "no-targets")).toHaveLength(1)
  })

  test("Event の id から開くと、その type と Resource で埋める", async () => {
    const a = app()
    const event = Number(
      a.db
        .prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at) VALUES ('manual', 'x.created', 'k', 'manual:r1', 0, 0)")
        .run().lastInsertRowid,
    )
    const filled = JSON.parse(textareaIn(await (await a.get(`/hooks/new?event=${event}`)).text())!) as HookDefinition
    expect(filled.trigger).toEqual({ event: "x.created" })
    expect(filled.conditions).toEqual([{ path: "event.resourceId", op: "eq", value: "manual:r1" }])
    const id = await created(a)
    const copied = JSON.parse(textareaIn(await (await a.get(`/hooks/new?sample=copy:${id}`)).text())!) as HookDefinition
    expect(copied).toEqual({ ...definition, name: "exampleの写し" })
  })
})

describe("止める前の、取り消す実行の数（#85）", () => {
  test("画面の数と、止めたときの API の数が同じ。送っている途中のものは数えない", async () => {
    const a = app()
    const id = await created(a)
    await a.post(`/hooks/${id}`, { do: "enable", version: "1" })
    const event = addEvent(a.db)
    for (let i = 0; i < 4; i += 1) await a.post(`/hooks/${id}`, { do: "run", version: "1", eventId: String(event) })
    const ids = (a.db.query("SELECT id FROM executions ORDER BY id").all() as { id: string }[]).map((r) => r.id)
    const set = a.db.prepare("UPDATE executions SET status = ?, lease_until = ? WHERE id = ?")
    set.run("waiting", null, ids[0])
    set.run("sending", Date.now() + 60_000, ids[2])
    set.run("sending", Date.now() - 1, ids[3])
    const html = await (await a.get(`/hooks/${id}`)).text()
    expect(attribute(html, "cancellable", "data-count")).toBe("3")
    expect((await a.post(`/hooks/${id}`, { do: "stop", version: "1" })).status).toBe(303)
    expect((a.db.query("SELECT status FROM executions ORDER BY id").all() as { status: string }[]).map((r) => r.status)).toEqual(["cancelled", "cancelled", "sending", "cancelled"])
  })
})

describe("実行の数の要約", () => {
  test("承認を待つ実行は、時刻を待つ実行と分けて数える", async () => {
    const a = app()
    const id = await created(a, { ...definition, action: { ...(definition.action as HttpAction), target: "guarded" } })
    await a.post(`/hooks/${id}`, { do: "enable", version: "1" })
    const event = addEvent(a.db)
    for (let i = 0; i < 2; i += 1) await a.post(`/hooks/${id}`, { do: "run", version: "1", eventId: String(event) })
    a.db.prepare("UPDATE executions SET approval = NULL, due_at = due_at - 1 WHERE rowid = (SELECT min(rowid) FROM executions)").run()
    const counted = elementsIn(await (await a.get(`/hooks/${id}`)).text()).filter(({ attributes }) => attributes["data-status"] !== undefined && attributes["data-count"] !== undefined)
    expect(counted.map(({ attributes }) => [attributes["data-status"], attributes["data-approval"] ?? "", attributes["data-count"]]).sort()).toEqual([
      ["waiting", "", "1"],
      ["waiting", "pending", "1"],
    ])
  })
})

describe("AI が作った版（8.5）", () => {
  test("いまの版の作り手が mcp: で、人がまだ有効にしていなければ印と値の差を出す。人が有効にするか保存すると消える", async () => {
    const a = app()
    const exec = sqliteExecutor(a.db)
    const made = await createHook(exec, { definition, enabled: false, createdBy: "me@example.com" }, Date.now() - 10)
    if (!made.ok) throw new Error(made.error)
    const id = made.hook.id
    const page = async () => (await a.get(`/hooks/${id}`)).text()
    expect(byTestId(await page(), "ai-made")).toHaveLength(0)

    const changed = { ...definition, name: "AIが直した", action: { ...(definition.action as HttpAction), body: { text: "{{event.after.title}}", leak: "{{event.payload}}" } } }
    expect((await updateHook(exec, id, { version: 1, definition: changed, createdBy: "mcp:example" }, Date.now())).ok).toBe(true)
    const marked = await page()
    expect(byTestId(marked, "ai-made")).toHaveLength(1)
    expect(elementsIn(marked).flatMap(({ tag, attributes }) => (tag === "tr" && attributes["data-path"] !== undefined ? [attributes["data-path"]] : []))).toEqual(["action.body.leak", "name"])
    expect(marked).toContain("<code>event.payload</code>")

    expect((await a.post(`/hooks/${id}`, { do: "enable", version: "2" })).status).toBe(303)
    expect(byTestId(await page(), "ai-made")).toHaveLength(0)

    const second = await createHook(exec, { definition, enabled: false, createdBy: "mcp:example" }, Date.now())
    if (!second.ok) throw new Error(second.error)
    const proposal = await (await a.get(`/hooks/${second.hook.id}`)).text()
    expect([byTestId(proposal, "ai-made").length, byTestId(proposal, "differences").length]).toEqual([1, 0])
    expect(elementsIn(await (await a.get("/hooks")).text()).filter(({ attributes }) => attributes["data-testid"] === "proposals")).toHaveLength(1)
    expect((await a.post(`/hooks/${second.hook.id}`, { do: "save", version: "1", definition: JSON.stringify(definition) })).status).toBe(303)
    expect(byTestId(await (await a.get(`/hooks/${second.hook.id}`)).text(), "ai-made")).toHaveLength(0)
  })

  test("有効にするのは人だけ。サービストークンと AI の呼び手は、画面の GET も POST も 403 で、止まったまま", async () => {
    const db = migratedDatabase()
    const made = await createHook(sqliteExecutor(db), { definition, enabled: false, createdBy: "mcp:example" }, Date.now())
    if (!made.ok) throw new Error(made.error)
    const callers: Caller[] = [
      { kind: "token", id: "example.hook", source: null },
      { kind: "agent", id: "me@example.com", source: null, role: "propose" },
      { kind: "agent", id: "me@example.com", source: null, role: "read" },
    ]
    for (const caller of callers) {
      const a = app({ caller, db })
      expect((await a.get(`/hooks/${made.hook.id}`)).status).toBe(403)
      expect((await a.post(`/hooks/${made.hook.id}`, { do: "enable", version: "1" })).status).toBe(403)
      expect((await a.post("/hooks/new", { do: "create", definition: JSON.stringify(definition) })).status).toBe(403)
    }
    expect(hookRow(db, made.hook.id)).toEqual({ version: 1, enabled: 0 })
    expect((db.query("SELECT count(*) AS n FROM hooks").get() as { n: number }).n).toBe(1)
  })
})

describe("外から来た値", () => {
  test("Hook の名前、Event の type、定義の値に入れた文字が、どの画面でも HTML として働かない", async () => {
    const a = app()
    const nasty = "</textarea><script>alert(1)</script>\u202e\u200b<a href=javascript:alert(1)>x</a>"
    addEvent(a.db, nasty, `t.${nasty}`)
    addEvent(a.db, "x", "t.x")
    const id = await created(a, { ...definition, name: nasty, trigger: { event: [`t.${nasty}`, "test.thing.updated"] }, conditions: [{ path: "event.after.title", op: "eq", value: nasty }] })
    const plain = await created(a, { ...definition, name: "x", trigger: { event: ["t.x", "test.thing.updated"] }, conditions: [{ path: "event.after.title", op: "eq", value: "x" }] })
    const pages = async (hook: string) => [
      await (await a.get("/hooks")).text(),
      await (await a.get("/hooks/new")).text(),
      await (await a.get(`/hooks/${hook}`)).text(),
      await (await a.post(`/hooks/${hook}`, { do: "test", version: "1" })).text(),
    ]
    for (const html of await pages(id)) expect([hiddenIn(html), otherSchemes(html)]).toEqual([[], []])
    const [, , hostilePage, hostileTry] = await pages(id)
    const [, , plainPage, plainTry] = await pages(plain)
    expect(shapeOf(hostilePage)).toEqual(shapeOf(plainPage))
    expect(shapeOf(hostileTry)).toEqual(shapeOf(plainTry))
  })
})

const AI_KEY = "fake-key"
let fakeAi: FakeAi
beforeAll(() => {
  fakeAi = startFakeAi({ key: AI_KEY })
})
afterAll(() => fakeAi.stop())

/** 偽の AI の baseUrl は http なので、DEV_NO_AUTH が要る */
const aiEnv = (limits: Partial<JudgeLimits> = {}) => ({
  ...ENV,
  DEV_NO_AUTH: "1",
  AI_API_KEY: AI_KEY,
  AI_SETTINGS: JSON.stringify(withLimits({ provider: "anthropic", model: "fake", baseUrl: fakeAi.url, price: { inputPerMTok: 3, outputPerMTok: 15 }, limits })),
})

const judgeCondition = (question: string, fields = ["event.after.title"]) => ({ path: "judgment.match", op: "eq" as const, value: true as const, judge: { question, fields } })
const judging: HookDefinition = { ...definition, name: "AIに聞く", conditions: [...definition.conditions, judgeCondition("[fake:yes] 急ぎか")] }
const aiCalls = (db: Database) => (db.query("SELECT count(*) AS n FROM ai_calls").get() as { n: number }).n
const sampleNames = (html: string) => elementsIn(/<select id="sample"[\s\S]*?<\/select>/.exec(html)?.[0] ?? "").flatMap(({ tag, attributes }) => (tag === "option" && !attributes.value.startsWith("copy:") ? [attributes.value] : []))

describe("AI の判定を含む見本とチェック（8.2と8.4、#106）", () => {
  test("AI の見本は、例の宛先とつなぐと parseDefinition を通る。承認の要る宛先でも通る", () => {
    for (const target of Object.keys(TARGETS)) {
      const made = JUDGE_SAMPLE.make({ event: "github.issue.labeled", target, origin: "https://observation.example.com", notify: false })
      expect(parseDefinition(made, TARGETS, null)).toEqual({ ok: true, value: made })
    }
  })

  test("設定の ai か鍵が無い導入では、AI の見本とチェックを出さず、AI の数も読まない", async () => {
    const db = migratedDatabase()
    addEvent(db)
    const id = await created(app({ db, env: aiEnv() }), judging)
    const { AI_API_KEY, ...noKey } = aiEnv()
    const { AI_SETTINGS, ...noSettings } = aiEnv()
    for (const env of [ENV, noKey, noSettings]) {
      const a = app({ db, env })
      const opened = await (await a.get("/hooks/new")).text()
      expect(sampleNames(opened)).toEqual(SAMPLES.map(({ name }) => name))
      const forced = await (await a.get("/hooks/new?sample=judge&type=test.thing.updated&target=notify")).text()
      expect(JSON.parse(textareaIn(forced)!)).toEqual(SAMPLES[0].make({ event: "test.thing.updated", target: "notify", origin: "http://localhost", notify: false }))
      const page = await (await a.get(`/hooks/${id}`)).text()
      expect([byTestId(page, "judge-trial").length, a.counts()]).toEqual([0, { batches: 2, statements: 7 }])
      const tried = await (await a.post(`/hooks/${id}`, { do: "test", version: "1", judge: "on" })).text()
      expect(byTestId(tried, "judge-trial")).toHaveLength(0)
    }
    expect([fakeAi.requests.length, aiCalls(db)]).toEqual([0, 0])
  })

  test("設定の ai と鍵がそろえば、AI の見本を出す。チェックは判定の条件のある Hook にだけ出す", async () => {
    const a = app({ env: aiEnv() })
    addEvent(a.db)
    const opened = await (await a.get("/hooks/new?sample=judge&type=test.thing.updated&target=notify")).text()
    expect(sampleNames(opened)).toEqual([...SAMPLES.map(({ name }) => name), "judge"])
    const sample = JSON.parse(textareaIn(opened)!)
    expect(sample).toEqual(JUDGE_SAMPLE.make({ event: "test.thing.updated", target: "notify", origin: "http://localhost", notify: false }))
    const fromSample = await created(a, sample)
    const plain = await created(a, definition)
    const page = await (await a.get(`/hooks/${fromSample}`)).text()
    expect<(string | undefined)[]>([attribute(page, "judge-trial", "data-left"), attribute(page, "judge-trial", "data-refused"), byTestId(page, "judge-check")[0]?.attributes.disabled]).toEqual(["20", undefined, undefined])
    expect(a.counts()).toEqual({ batches: 2, statements: 10 })
    expect(byTestId(await (await a.get(`/hooks/${plain}`)).text(), "judge-trial")).toHaveLength(0)
    expect(fakeAi.requests.length).toBe(0)
  })

  test("チェックの無い試すは AI を呼ばない。チェックを付けると、当たった最初の1件で1回だけ呼び、残りが1つ減る", async () => {
    const a = app({ env: aiEnv() })
    const events = [addEvent(a.db), addEvent(a.db), addEvent(a.db, "外れ")]
    const id = await created(a, judging)
    const before = fakeAi.requests.length

    const plain = await (await a.post(`/hooks/${id}`, { do: "test", version: "1" })).text()
    expect([fakeAi.requests.length - before, aiCalls(a.db)]).toEqual([0, 0])
    expect(byTestId(plain, "try-result").map(({ attributes }) => [attributes["data-event-id"], attributes["data-judgment"], attributes["data-sends"]])).toEqual([
      [String(events[2]), "unjudged", "false"],
      [String(events[1]), "unjudged", "false"],
      [String(events[0]), "unjudged", "false"],
    ])
    expect(elementsIn(plain).filter(({ attributes }) => attributes["data-matched"] === "unjudged")).toHaveLength(3)
    expect(attribute(plain, "judge-trial", "data-left")).toBe("20")

    const judged = await a.post(`/hooks/${id}`, { do: "test", version: "1", judge: "on" })
    const html = await judged.text()
    expect(judged.status).toBe(200)
    expect([fakeAi.requests.length - before, aiCalls(a.db)]).toEqual([1, 1])
    expect(byTestId(html, "try-result").map(({ attributes }) => [attributes["data-judgment"], attributes["data-sends"]])).toEqual([
      ["unjudged", "false"],
      ["yes", "true"],
      ["unjudged", "false"],
    ])
    expect(byTestId(html, "try-judgment").map(({ attributes }) => attributes["data-judgment"])).toEqual(["unjudged", "yes", "unjudged"])
    expect(html).toContain("fake: yes")
    expect(attribute(html, "judge-trial", "data-left")).toBe("19")
    expect(byTestId(html, "judge-check")[0]?.attributes.checked).toBeUndefined()
    expect(a.db.query("SELECT count(*) AS n FROM executions").get()).toEqual({ n: 0 })
  })

  /** 上限の1つ手前ではチェックを押せて judgeOnce も呼び、上限ちょうどではチェックを押せず、押したことにしても judgeOnce が断る */
  async function atTheLimit(limits: Partial<JudgeLimits>, by: string, seed: (db: Database) => void = () => {}) {
    const a = app({ env: aiEnv(limits) })
    addEvent(a.db)
    seed(a.db)
    const id = await created(a, judging)
    const before = fakeAi.requests.length
    const open = await (await a.get(`/hooks/${id}`)).text()
    expect<(string | undefined)[]>([by, attribute(open, "judge-trial", "data-left"), attribute(open, "judge-trial", "data-by"), byTestId(open, "judge-check")[0]?.attributes.disabled]).toEqual([by, "1", by, undefined])
    const first = await (await a.post(`/hooks/${id}`, { do: "test", version: "1", judge: "on" })).text()
    expect([by, attribute(first, "try-result", "data-judgment"), fakeAi.requests.length - before]).toEqual([by, "yes", 1])
    expect([by, attribute(first, "judge-trial", "data-left"), attribute(first, "judge-trial", "data-refused"), byTestId(first, "judge-check")[0]?.attributes.disabled]).toEqual([by, "0", by, ""])
    expect(byTestId(first, "judge-refusal")).toHaveLength(1)
    const refused = await (await a.post(`/hooks/${id}`, { do: "test", version: "1", judge: "on" })).text()
    expect([by, attribute(refused, "try-result", "data-judgment"), fakeAi.requests.length - before]).toEqual([by, "limited", 1])
    expect(byTestId(await (await a.get(`/hooks/${id}`)).text(), "judge-refusal")).toHaveLength(1)
  }

  test("試しの上限ちょうどで、チェックを押せず理由が出る。judgeOnce も断る", () => atTheLimit({ testCallsPerDay: 1 }, "testCallsPerDay"))
  test("Hook ごとの上限ちょうどで、チェックを押せず理由が出る。judgeOnce も断る", () => atTheLimit({ callsPerHookPerDay: 1 }, "callsPerHookPerDay"))
  test("全体の回数の上限ちょうどで、チェックを押せず理由が出る。judgeOnce も断る", () =>
    atTheLimit({ callsPerDay: 3, callsPerHookPerDay: 3, testCallsPerDay: 3 }, "callsPerDay", (db) => {
      for (const id of ["c_a", "c_b"]) db.prepare("INSERT INTO ai_calls (id, judgment_id, hook_id, at, cost_nusd, state) VALUES (?, 'e_other', 'h_other', ?, 1, 'done')").run(id, Date.now())
    }))

  test("AI の判定が止まったときと、相手が混んで待つときは、チェックを押せず理由が出る", async () => {
    const a = app({ env: aiEnv() })
    const id = await created(a, judging)
    a.db.prepare("INSERT INTO jobs (name, next_at, updated_at) VALUES ('judge', ?, 0)").run(Date.now() + 60_000)
    const paused = await (await a.get(`/hooks/${id}`)).text()
    expect([attribute(paused, "judge-trial", "data-refused"), byTestId(paused, "judge-check")[0]?.attributes.disabled]).toEqual(["paused", ""])
    a.db.prepare("UPDATE jobs SET next_at = NULL, stopped_reason = 'auth', stopped_at = 1 WHERE name = 'judge'").run()
    const stopped = await (await a.get(`/hooks/${id}`)).text()
    expect([attribute(stopped, "judge-trial", "data-refused"), byTestId(stopped, "judge-check")[0]?.attributes.disabled]).toEqual(["stopped", ""])
  })

  test("AI の理由は外から来た値として出し、HTML として働かない", async () => {
    const a = app({ env: aiEnv() })
    addEvent(a.db)
    const nasty = "</p><script>alert(1)</script>\u202e\u200b<a href=javascript:alert(1)>x</a>"
    const hostile = await created(a, { ...judging, conditions: [...definition.conditions, judgeCondition(`[fake:if=${nasty}] 急ぎか`)] })
    const plain = await created(a, { ...judging, conditions: [...definition.conditions, judgeCondition("[fake:if=x] 急ぎか")] })
    const hostileHtml = await (await a.post(`/hooks/${hostile}`, { do: "test", version: "1", judge: "on" })).text()
    const plainHtml = await (await a.post(`/hooks/${plain}`, { do: "test", version: "1", judge: "on" })).text()
    expect(attribute(hostileHtml, "try-result", "data-judgment")).toBe("no")
    expect([hiddenIn(hostileHtml), otherSchemes(hostileHtml)]).toEqual([[], []])
    expect(byTestIdHtml(plainHtml)).toContain('data-judgment="no"')
    expect(shapeOf(byTestIdHtml(hostileHtml))).toEqual(shapeOf(byTestIdHtml(plainHtml)))
    expect(elementsIn(hostileHtml).filter(({ tag }) => tag === "script")).toEqual(elementsIn(plainHtml).filter(({ tag }) => tag === "script"))
  })
})

/** 試した結果の部分。Hook の名前と条件の文の長さの違いで、ほかの部分の形は変わらない */
const byTestIdHtml = (html: string) => /<div data-testid="try-results">[\s\S]*?<\/section>\s*<\/div>/.exec(html)?.[0] ?? ""

describe("定義の欄", () => {
  test("見えない文字と向きを変える文字は JSON の書き方で出し、そのまま保存し直しても値が変わらない", async () => {
    const a = app()
    const name = "a\u202eb\u200bc\u{e0041}d"
    const id = await created(a, { ...definition, name })
    const shown = textareaIn(await (await a.get(`/hooks/${id}`)).text())!
    expect(shown).toContain('"name": "a\\u202Eb\\u200Bc\\uDB40\\uDC41d"')
    expect((await a.post(`/hooks/${id}`, { do: "save", version: "1", definition: shown })).status).toBe(303)
    const saved = a.db.query("SELECT definition FROM hook_versions WHERE hook_id = ? AND version = 2").get(id) as { definition: string }
    expect(JSON.parse(saved.definition).name).toBe(name)
  })

  test("見えない文字のある Hook も、欄を触らずに有効にできる", async () => {
    const a = app()
    const id = await created(a, { ...definition, name: "a\u202eb" })
    const shown = textareaIn(await (await a.get(`/hooks/${id}`)).text())!
    expect((await a.post(`/hooks/${id}`, { do: "enable", version: "1", definition: shown })).status).toBe(303)
    expect(attribute(await (await a.get(`/hooks/${id}`)).text(), "hook-state", "data-state")).toBe("enabled")
  })

  test("タブで字下げした定義は、確かめた後の欄も同じ値に読める", async () => {
    const a = app()
    const typed = JSON.stringify(definition, null, "\t")
    const html = await (await a.post("/hooks/new", { do: "check", definition: typed })).text()
    expect(textareaIn(html)).toBe(typed)
    expect(JSON.parse(textareaIn(html)!)).toEqual(definition)
  })
})

describe("足した文の計画", () => {
  test("作る画面の選択肢と取り消す数の文は、増え続ける表を SCAN しない", () => {
    const db = migratedDatabase()
    const statements = [...choicesStatements({ copy: "h_x", eventId: 1 }), countCancellable("h_x", Date.now())]
    const plans = statements.map(({ sql, params }) => (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as { detail: string }[]).map(({ detail }) => detail))
    expect(plans.flat().filter((detail) => /^SCAN (v|hook_versions|executions|observation_events)\b/.test(detail))).toEqual([])
  })
})

describe("無料プランの枠（11.1）", () => {
  /** github の Event 20件。payload は events の表にあり、Resource の detail も読む。tryHook が読む回数がいちばん多い形 */
  function heavy(db: Database) {
    for (let i = 0; i < 25; i += 1) {
      const delivery = `d-${i}`
      db.prepare("INSERT INTO events (delivery_id, event, received_at, payload, payload_bytes) VALUES (?, 'issues', 0, ?, 2)").run(delivery, JSON.stringify({ action: "labeled", label: { name: "x" } }))
      db.prepare("INSERT INTO resources (id, source, type, external_id, title, state, data, created_at, updated_at, observed_at) VALUES (?, 'github', 'issue', ?, 't', 'open', '{}', 0, 0, 0)").run(`github:example/app#${i}`, `example/app#${i}`)
      db.prepare("INSERT INTO item_meta (key, labels, assignees, updated_at) VALUES (?, '[\"x\"]', '[]', 0)").run(`example/app#${i}`)
      db.prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at, payload) VALUES ('github', 'github.issue.labeled', ?, ?, 0, 0, NULL)").run(delivery, `github:example/app#${i}`)
    }
  }
  const reading: HookDefinition = {
    ...definition,
    trigger: { event: "github.issue.labeled" },
    conditions: [
      { path: "event.payload.label.name", op: "eq", value: "x" },
      { path: "resource.detail.labels", op: "contains", value: "x" },
    ],
    action: { ...(definition.action as HttpAction), body: { text: "{{event.payload.action}}" } },
  }

  test("どの画面も、batch は6回、文は20まで。開いても D1 に書かない", async () => {
    const a = app()
    heavy(a.db)
    const id = await created(a, reading)
    await a.post(`/hooks/${id}`, { do: "enable", version: "1" })
    for (let i = 0; i < 3; i += 1) await a.post(`/hooks/${id}`, { do: "run", version: "1", eventId: String(i + 1) })
    const seen: Record<string, { batches: number; statements: number }> = {}
    const measure = async (name: string, send: () => Promise<Response>, status = 200) => {
      const before = totalChanges(a.db)
      const response = await send()
      expect([name, response.status]).toEqual([name, status])
      seen[name] = a.counts()
      if (status === 200) expect([name, totalChanges(a.db)]).toEqual([name, before])
    }
    await measure("一覧", () => a.get("/hooks"))
    await measure("作る", () => a.get(`/hooks/new?sample=copy:${id}&event=1`))
    await measure("作るで確かめる", () => a.post("/hooks/new", { do: "check", definition: JSON.stringify(reading) }))
    await measure("1件", () => a.get(`/hooks/${id}`))
    await measure("1件で確かめる", () => a.post(`/hooks/${id}`, { do: "check", version: "1", definition: JSON.stringify(reading) }))
    await measure("1件で試す", () => a.post(`/hooks/${id}`, { do: "test", version: "1" }))
    // 試すは、Hook を読んでから tryHook が最悪5回読み、ナビの数の1回と合わせて7回になる。開くたびには読まない POST なので、1回多く許す
    const limits: Record<string, number> = { "1件で試す": LIMIT.batches + 1 }
    for (const [name, counts] of Object.entries(seen)) {
      expect([name, counts.batches <= (limits[name] ?? LIMIT.batches), counts.statements <= LIMIT.statements]).toEqual([name, true, true])
    }
  })

  test("AI の判定のある Hook。開くと試すは batch が増えない。AIも試すときだけ、予約と精算と読み直しの3回が増える", async () => {
    const a = app({ env: aiEnv() })
    heavy(a.db)
    const id = await created(a, { ...reading, conditions: [...reading.conditions, judgeCondition("[fake:yes] 急ぎか", ["resource.title"])] })
    const seen: Record<string, { batches: number; statements: number }> = {}
    const measure = async (name: string, send: () => Promise<Response>) => {
      const response = await send()
      expect([name, response.status]).toEqual([name, 200])
      seen[name] = a.counts()
      return response.text()
    }
    await measure("1件", () => a.get(`/hooks/${id}`))
    await measure("1件で確かめる", () => a.post(`/hooks/${id}`, { do: "check", version: "1", definition: JSON.stringify(reading) }))
    await measure("1件で試す", () => a.post(`/hooks/${id}`, { do: "test", version: "1" }))
    const before = aiCalls(a.db)
    const judged = await measure("1件でAIも試す", () => a.post(`/hooks/${id}`, { do: "test", version: "1", judge: "on" }))
    expect([aiCalls(a.db) - before, byTestId(judged, "try-judgment").filter(({ attributes }) => attributes["data-judgment"] === "yes").length]).toEqual([1, 1])
    const busy = await created(a, { ...reading, name: "429", conditions: [...reading.conditions, judgeCondition("[fake:status=429] 急ぎか", ["resource.title"])] })
    const paused = await measure("1件でAIも試す（429）", () => a.post(`/hooks/${busy}`, { do: "test", version: "1", judge: "on" }))
    expect(attribute(paused, "judge-trial", "data-refused")).toBe("paused")
    expect(seen).toEqual({
      "1件でAIも試す（429）": { batches: 10, statements: 23 },
      "1件": { batches: 2, statements: 10 },
      "1件で確かめる": { batches: 6, statements: 15 },
      "1件で試す": { batches: 7, statements: 17 },
      "1件でAIも試す": { batches: 10, statements: 21 },
    })
  })
})

describe("既定の通知先（notify）", () => {
  const NOTIFY = { kind: "discord" as const, target: "discord" }
  const WITH_DISCORD = { ...TARGETS, discord: { origin: "https://discord.com" } }
  const NOTIFY_ENV = { HOOK_TARGETS: JSON.stringify(WITH_DISCORD), HOOK_NOTIFY: JSON.stringify(NOTIFY) }
  const flat = (parts: Part[]) => parts.map((p) => (typeof p === "string" ? p : "quoted" in p ? `「${p.quoted}」` : `<${p.code}>`)).join("")

  test("既定の通知先があると、知らせる見本は短い形になり、仕事を頼む見本と答えを送る見本は http のまま", () => {
    const choice = { event: "github.issue.labeled", target: "notify", origin: "https://observation.example.com", notify: true }
    for (const sample of [...SAMPLES, JUDGE_SAMPLE]) {
      const made = sample.make(choice)
      expect([sample.name, parseDefinition(made, WITH_DISCORD, NOTIFY).ok, made.action.type]).toEqual([sample.name, true, ["track", "answer"].includes(sample.name) ? "http" : "notify"])
    }
  })
  test("読み下しは、既定の通知先の宛先と、送る文と、path の秘密の値の名前を出す", () => {
    const read = (d: HookDefinition, notify: typeof NOTIFY | null = NOTIFY) => Object.fromEntries(readDefinition(d, WITH_DISCORD, notify).map((line) => [line.key, flat(line.parts)]))
    const bare = read({ ...definition, action: { type: "notify" } })
    expect([bare.action, bare.outbound, bare.track]).toEqual([
      "既定の通知先「discord」（discord.com）へ知らせる。文は、Hookの名前、Eventの種類、資源のURL",
      "送り先はdiscord.com。外から来た値になりうるもの: <event.type>、<resource.url>。Observationの値: <hook.name>。pathに入れる秘密の値: 「webhookId」、「webhookToken」",
      "追わない。相手が受け付けたら終わり",
    ])
    expect(read({ ...definition, action: { type: "notify", content: "{{event.after.title}}" } }).action).toBe("既定の通知先「discord」（discord.com）へ知らせる。文:「{{event.after.title}}」")
    expect(read({ ...definition, action: { type: "notify" } }, null).action).toContain("送れない")
  })
  test("作る画面は短い形を初めから入れ、一覧と1件の画面は notify の Hook でも開く", async () => {
    const db = migratedDatabase()
    const a = app({ env: NOTIFY_ENV, db })
    const opened = await (await a.get("/hooks/new?sample=event&type=test.thing.updated")).text()
    expect(JSON.parse(textareaIn(opened) ?? "{}").action).toEqual({ type: "notify" })
    const id = await created(a, { ...definition, action: { type: "notify" } })
    for (const path of ["/hooks", `/hooks/${encodeURIComponent(id)}`]) expect([path, (await a.get(path)).status]).toEqual([path, 200])
  })
})
