import { expect, test } from "bun:test"
import type { Context } from "hono"
import type { Caller } from "../../src/server/access"
import { screenApp } from "./helpers"

const routes = { "/inbox": { GET: (c: Context) => c.text("中身") } }
const SET = ["content-security-policy", "x-frame-options", "referrer-policy", "cache-control"]
const csp = (response: Response) => response.headers.get("content-security-policy") ?? ""
const withoutNonce = (value: string) => value.replace(/'nonce-[A-Za-z0-9+/]{22}=='/, "'nonce-<値>'")
const headersOf = (response: Response) => Object.fromEntries(SET.map((name) => [name, withoutNonce(response.headers.get(name) ?? "")]))
// form-action は書かない。ログインが切れた後の POST が、外のログインの提供元へ移れなくなる
const EXPECTED = {
  "content-security-policy": "default-src 'none'; style-src 'nonce-<値>'; base-uri 'none'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "referrer-policy": "same-origin",
  "cache-control": "private, no-cache",
}

test("人は通り、4つの header が付く", async () => {
  const response = await screenApp(routes).get("/inbox")
  expect([response.status, await response.text()]).toEqual([200, "中身"])
  expect(headersOf(response)).toEqual(EXPECTED)
})
test("要求ごとに nonce が変わる", async () => {
  const app = screenApp(routes)
  const seen = new Set<string>()
  for (let i = 0; i < 20; i += 1) seen.add(csp(await app.get("/inbox")))
  expect(seen.size).toBe(20)
})
test("人でない呼び手は、GET も POST も 403。route を呼ばず、header は付ける", async () => {
  const callers: (Caller | null)[] = [
    { kind: "token", id: "example.access", source: null },
    { kind: "token", id: "example.access", source: "pushed" },
    { kind: "agent", id: "me@example.com", source: null, role: "read" },
    { kind: "agent", id: "me@example.com", source: null, role: "propose" },
    null,
  ]
  for (const caller of callers) {
    let called = 0
    const handler = (c: Context) => {
      called += 1
      return c.text("中身")
    }
    const app = screenApp({ "/inbox": { GET: handler, POST: handler } }, { caller })
    for (const response of [await app.get("/inbox"), await app.post("/inbox", { decision: "approve" })]) {
      expect([response.status, await response.text()]).toEqual([403, "forbidden: screens are for people"])
      expect(headersOf(response)).toEqual(EXPECTED)
    }
    expect(called).toBe(0)
  }
})
test("そのほかに付く header の一覧", async () => {
  const response = await screenApp(routes).get("/inbox")
  const others: Record<string, string> = {}
  response.headers.forEach((value, name) => {
    if (!SET.includes(name) && name !== "content-type") others[name] = value
  })
  expect(others).toEqual({
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "origin-agent-cluster": "?1",
    "x-content-type-options": "nosniff",
    "x-dns-prefetch-control": "off",
    "x-download-options": "noopen",
    "x-permitted-cross-domain-policies": "none",
    "x-xss-protection": "0",
  })
})
test("303 の応答にも header が付く", async () => {
  const response = await screenApp({ "/inbox": { POST: (c) => c.redirect("/inbox", 303) } }).post("/inbox", {})
  expect([response.status, response.headers.get("location")]).toEqual([303, "/inbox"])
  expect(headersOf(response)).toEqual(EXPECTED)
})
