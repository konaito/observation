import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Hono, type Context } from "hono"
import { css } from "../../src/server/layout"
import { screenOf } from "../../src/server/screen/context"
import { navLinks, pathTo, SCREENS, screenAt } from "../../src/server/screen/nav"
import { Nav, renderScreen, seeOther } from "../../src/server/screen/page"
import { screenCss } from "../../src/server/screen/style"
import { migratedDatabase, sqliteD1 } from "../helpers/sqlite"
import { elementsIn, otherSchemes, PERSON, screenApp, shapeOf } from "./helpers"

const spies: { mockRestore: () => void }[] = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

const NOW = Date.now()
const screens = SCREENS.map((screen) => ({ ...screen, ready: true }))
const inbox = { "/inbox": { GET: (c: Context) => renderScreen(c, { title: "自分の番", screen: "inbox" }, <p>中身</p>) } }
const testId = (html: string, id: string) => elementsIn(html).filter(({ attributes }) => attributes["data-testid"] === id)

describe("renderScreen", () => {
  test("題、見出し、最後に動いた時刻、ナビ、中身を出す。D1 は1回の batch、2文", async () => {
    const app = screenApp(inbox)
    app.db.prepare("INSERT INTO jobs (name, updated_at) VALUES ('tick', ?)").run(NOW)
    const response = await app.get("/inbox")
    expect([response.status, response.headers.get("content-type")]).toEqual([200, "text/html; charset=UTF-8"])
    expect(app.counts()).toEqual({ batches: 1, statements: 2 })
    const html = await response.text()
    expect(html).toStartWith('<!DOCTYPE html><html lang="ja">')
    expect(html).toContain("<title>自分の番 - observation</title>")
    expect(html).toContain('<h1><a href="/inbox">observation</a></h1>')
    expect(html).toContain("<p>中身</p>")
    expect(testId(html, "last-tick")[0].attributes["data-at"]).toBe(String(NOW))
    expect(otherSchemes(html)).toEqual([])
  })
  test("style は、いまの画面の規則に足したものを、応答の CSP と同じ nonce で出す", async () => {
    const response = await screenApp(inbox).get("/inbox")
    const html = await response.text()
    const nonce = /'nonce-([^']+)'/.exec(response.headers.get("content-security-policy") ?? "")?.[1]
    expect(nonce).toBeString()
    expect(html).toContain(`<style nonce="${nonce}">${css}${screenCss}</style>`)
    expect(html.split("<style")).toHaveLength(2)
  })
  test("まだ一度も動いていないとき", async () => {
    expect(await (await screenApp(inbox).get("/inbox")).text()).toContain("最後に動いた時刻 なし")
  })
  test("応答の番号を選べる。題に入れた値は HTML として働かない", async () => {
    const at = async (title: string) => screenApp({ "/hooks": { GET: (c) => renderScreen(c, { title, screen: "hooks", status: 409 }, <textarea name="definition">{title}</textarea>) } }).get("/hooks")
    const hostile = await at("</textarea></title><script>alert(1)</script>\u202e")
    expect(hostile.status).toBe(409)
    expect(shapeOf(await hostile.text())).toEqual(shapeOf(await (await at("題")).text()))
  })
  test("_middleware.ts の外で呼ぶと、nonce が無いので作らない", async () => {
    const thrown: unknown[] = []
    const app = new Hono()
    app.get("/inbox", (c) => renderScreen(c, { title: "", screen: "inbox" }, ""))
    app.onError((error, c) => {
      thrown.push(error.message)
      return c.body(null, 500)
    })
    expect((await app.request("/inbox", {}, { DB: sqliteD1(migratedDatabase()).binding })).status).toBe(500)
    expect(thrown).toEqual([expect.stringContaining("routes/(screen)/")])
  })
})

describe("D1 を読めないとき", () => {
  const broken = {
    prepare: () => ({ bind: () => ({}) }),
    batch: async () => {
      throw new Error("D1_ERROR: no such table: secret_table")
    },
  }
  const logged = () => {
    const lines: string[] = []
    spies.push(spyOn(console, "error").mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" "))))
    return lines
  }
  test("画面の読み取りで落ちても、共通の読み取りで落ちても、500 の画面にする。例外の文はログにだけ書く", async () => {
    const read = async (c: Context) => {
      await screenOf(c).exec.batch([{ sql: "SELECT 1", params: [] }])
      return c.text("読めた")
    }
    const routes = { ...inbox, "/executions/:id": { GET: read } }
    for (const path of ["/inbox", "/executions/h%3A1"]) {
      const lines = logged()
      const response = await screenApp(routes, { env: { DB: broken } }).get(path)
      const html = await response.text()
      expect([path, response.status, testId(html, "unreadable").length, html.includes("D1を読めなかった。少し待って開き直す"), html.includes("secret_table")]).toEqual([path, 500, 1, true, false])
      expect([testId(html, "last-tick").length, testId(html, "screen-nav").length]).toEqual([0, 1])
      expect([response.headers.get("cache-control"), response.headers.get("x-frame-options")]).toEqual(["private, no-cache", "DENY"])
      expect(lines.filter((line) => line.includes("no such table: secret_table"))).toHaveLength(1)
    }
  })
  test("D1 のほかの誤りを、D1 のせいにしない", async () => {
    logged()
    const app = screenApp({ "/inbox": { GET: () => Promise.reject(new TypeError("secret")) } })
    const response = await app.get("/inbox")
    const body = await response.text()
    expect([response.status, body.includes("D1"), body.includes("secret"), response.headers.get("x-frame-options")]).toEqual([500, false, false, "DENY"])
  })
})

describe("screenOf", () => {
  test("見せる境界は全部を出し、Hook の境界と、秘密の値の無い deps を渡す", async () => {
    const seen: ReturnType<typeof screenOf>[] = []
    const env = { HOOK_TARGETS: '{"a":{"origin":"https://a.example.com"}}', HOOK_SECRETS: '{"a":{"token":"s3cr3t"}}', ACCESS_EVENT_CLIENTS: "x.access=pushed" }
    await screenApp({ "/hooks": { GET: (c) => (seen.push(screenOf(c)), c.body(null)) } }, { env }).get("/hooks")
    const [{ deps, shown, caller, now }] = seen
    expect(Object.keys(deps.targets)).toEqual(["a"])
    expect(JSON.stringify(deps.secrets)).toBe("{}")
    expect([Object.hasOwn(shown, "*"), Object.hasOwn(deps.boundaries, "*"), Object.hasOwn(shown, "pushed")]).toEqual([true, false, true])
    expect(caller).toEqual(PERSON)
    expect(Math.abs(now - Date.now())).toBeLessThan(5_000)
  })
})

describe("ナビ", () => {
  test("画面の並び。作った画面だけを出し、最後に issue と PR を出す", () => {
    expect(screens.map(({ label, path }) => [label, path])).toEqual([["自分の番", "/inbox"], ["概要", "/overview"], ["Hook", "/hooks"], ["実行", "/executions"], ["Event", "/events"], ["Resource", "/resources"], ["設定", "/settings"]])
    const some = screens.map((screen) => ({ ...screen, ready: ["inbox", "hooks"].includes(screen.name) }))
    expect(navLinks(some, "hooks", { waiting: 0, tickAt: null }).map(({ path, label, current }) => [path, label, current])).toEqual([["/inbox", "自分の番", false], ["/hooks", "Hook", true], ["/", "issueとPR", false]])
  })
  test("待っている数は「自分の番」にだけ出す。0件は出さず、51件以上は 50+", () => {
    const count = (waiting: number) => navLinks(screens, null, { waiting, tickAt: null }).map((link) => link.count)
    expect([0, 1, 50, 51].map((n) => count(n)[0])).toEqual([null, "1", "50", "50+"])
    expect(count(3).slice(1).every((n) => n === null)).toBe(true)
    expect(navLinks(screens, null, null)[0].count).toBeNull()
  })
  test("いまの画面に印を付ける", () => {
    const html = String(<Nav screens={screens} current="inbox" shell={{ waiting: 51, tickAt: null }} />)
    expect(elementsIn(html).filter(({ attributes }) => attributes["aria-current"]).map(({ attributes }) => attributes.href)).toEqual(["/inbox"])
    expect(html).toContain('<span class="count" data-testid="waiting">50+</span>')
  })
  test("住所から画面を引く", () => {
    expect(["/inbox", "/inbox/x", "/inboxes", "/", "/hooks/new"].map(screenAt)).toEqual(["inbox", "inbox", null, null, "hooks"])
  })
})

describe("住所", () => {
  test("id の文字を % の形に直し、route に元の文字で届く", async () => {
    expect(pathTo.resource("github:example/app#12")).toBe("/resources/github%3Aexample%2Fapp%2312")
    expect([pathTo.inbox("h:1:approval"), pathTo.hook("h"), pathTo.execution("h:1"), pathTo.event(12)]).toEqual(["/inbox/h%3A1%3Aapproval", "/hooks/h", "/executions/h%3A1", "/events/12"])
    const app = screenApp({ "/resources/:id": { GET: (c) => c.text(c.req.param("id") ?? "") } })
    for (const id of ["github:example/app#12", "100%?a=b&c", "会議 12/16", "a%2Fb", "//evil.example"]) expect(await (await app.get(pathTo.resource(id))).text()).toBe(id)
  })
  test("seeOther は、自分の画面の住所へ 303 で移る", async () => {
    const to = async (path: string) => {
      const response = await screenApp({ "/hooks": { POST: (c) => seeOther(c, path) } }).post("/hooks", {})
      return [response.status, response.headers.get("location")]
    }
    const inner = ["/", "/inbox?done=h%3A1%3Aapproval", pathTo.resource("//evil.example/あ"), "/hooks/h#definition"]
    for (const path of inner) expect(await to(path)).toEqual([303, path])
    spies.push(spyOn(console, "error").mockImplementation(() => {}))
    const outer = ["//evil.example", "/\\evil.example", "/\t/evil.example", "/\n/evil.example", "/\r\\evil.example", "\\/evil.example", "https://evil.example/", "inbox", "", " /inbox", "/inbox\r\nset-cookie: a=b"]
    for (const path of outer) expect([path, ...(await to(path))]).toEqual([path, 500, null])
  })
})
