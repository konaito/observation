import { describe, expect, test } from "bun:test"
import { Hono } from "hono"
import type { CloudEnv } from "void"
import { POST } from "../../../routes/webhook/github"
import { signBody } from "../../../src/server/github"
import { github } from "../../../src/sources/github/adapter"

const SECRET = "test-secret"
const ENV = { GITHUB_WEBHOOK_SECRET: SECRET, ALLOWED_ACCOUNTS: "example" }
const NO_SECRET = { ALLOWED_ACCOUNTS: "example" }
const LIMIT = 5 * 1024 * 1024

const issueBody = (owner: string) =>
  JSON.stringify({
    action: "opened",
    installation: { id: 1 },
    repository: { full_name: `${owner}/repo`, owner: { login: owner } },
    sender: { login: owner },
    issue: { number: 1, title: "t", state: "open", updated_at: "2026-12-01T00:00:00Z", html_url: `https://github.com/${owner}/repo/issues/1`, user: { login: owner } },
  })
const allowed = issueBody("example")
const stranger = issueBody("stranger")
const overBytes = "あ".repeat(Math.floor(LIMIT / 3) + 1)

type Expected = { status: number; body: string }
type Case = { name: string; env: Record<string, string>; headers: Record<string, string>; body: string; expect: Expected }

const SECRET_MISSING: Expected = { status: 503, body: '{"error":"GITHUB_WEBHOOK_SECRET is not set"}' }
const TOO_LARGE: Expected = { status: 413, body: '{"error":"too large"}' }
const BAD_SIGNATURE: Expected = { status: 401, body: '{"error":"bad signature"}' }
const MISSING_HEADER: Expected = { status: 400, body: '{"error":"missing delivery or event header"}' }
const BAD_JSON: Expected = { status: 400, body: '{"error":"bad json"}' }
const NOT_ALLOWED: Expected = { status: 202, body: '{"ok":true,"stored":false,"reason":"account not allowed"}' }

const ghHeaders = (event: string | null, delivery: string | null, extra: Record<string, string> = {}) => {
  const h: Record<string, string> = { "content-type": "application/json", ...extra }
  if (event !== null) h["x-github-event"] = event
  if (delivery !== null) h["x-github-delivery"] = delivery
  return h
}
const sig = async (body: string, secret = SECRET) => ({ "x-hub-signature-256": await signBody(secret, body) })

async function cases(): Promise<Case[]> {
  return [
    { name: "secret が無い", env: NO_SECRET, headers: ghHeaders("issues", "d", await sig(allowed)), body: allowed, expect: SECRET_MISSING },
    { name: "secret が無く、content-length も上限を超える", env: NO_SECRET, headers: ghHeaders("issues", "d", { "content-length": String(LIMIT + 1) }), body: "x", expect: SECRET_MISSING },
    { name: "secret が無く、署名も違う", env: NO_SECRET, headers: ghHeaders("issues", "d", await sig(allowed, "other")), body: allowed, expect: SECRET_MISSING },
    { name: "content-length が上限を超える", env: ENV, headers: ghHeaders("issues", "d", { "content-length": String(LIMIT + 1), ...(await sig("x")) }), body: "x", expect: TOO_LARGE },
    { name: "content-length が上限ちょうどなら大きさでは断らない", env: ENV, headers: ghHeaders("issues", "d", { "content-length": String(LIMIT) }), body: "x", expect: BAD_SIGNATURE },
    { name: "content-length が上限を超え、署名も違う", env: ENV, headers: ghHeaders("issues", "d", { "content-length": String(LIMIT + 1), ...(await sig("x", "other")) }), body: "x", expect: TOO_LARGE },
    { name: "本文のバイト数が上限を超える（文字数は上限より少ない）", env: ENV, headers: ghHeaders("issues", "d", await sig(overBytes)), body: overBytes, expect: TOO_LARGE },
    { name: "本文のバイト数が上限を超え、署名が無い", env: ENV, headers: ghHeaders("issues", "d"), body: overBytes, expect: TOO_LARGE },
    { name: "署名が無い", env: ENV, headers: ghHeaders("issues", "d"), body: allowed, expect: BAD_SIGNATURE },
    { name: "署名が違う", env: ENV, headers: ghHeaders("issues", "d", await sig(allowed, "other")), body: allowed, expect: BAD_SIGNATURE },
    { name: "署名に sha256= が無い", env: ENV, headers: ghHeaders("issues", "d", { "x-hub-signature-256": (await signBody(SECRET, allowed)).slice("sha256=".length) }), body: allowed, expect: BAD_SIGNATURE },
    { name: "署名が違い、delivery と event の header も無い", env: ENV, headers: ghHeaders(null, null, await sig(allowed, "other")), body: allowed, expect: BAD_SIGNATURE },
    { name: "delivery の header が無い", env: ENV, headers: ghHeaders("issues", null, await sig(allowed)), body: allowed, expect: MISSING_HEADER },
    { name: "event の header が無い", env: ENV, headers: ghHeaders(null, "d", await sig(allowed)), body: allowed, expect: MISSING_HEADER },
    { name: "delivery の header が空", env: ENV, headers: ghHeaders("issues", "", await sig(allowed)), body: allowed, expect: MISSING_HEADER },
    { name: "delivery の header が無く、本文も JSON でない", env: ENV, headers: ghHeaders("issues", null, await sig("{")), body: "{", expect: MISSING_HEADER },
    { name: "本文が JSON でない", env: ENV, headers: ghHeaders("issues", "d", await sig("{")), body: "{", expect: BAD_JSON },
    { name: "本文が空", env: ENV, headers: ghHeaders("issues", "d", await sig("")), body: "", expect: BAD_JSON },
    { name: "許可していないアカウント", env: ENV, headers: ghHeaders("issues", "d", await sig(stranger)), body: stranger, expect: NOT_ALLOWED },
    { name: "アカウントの無い ping 以外のイベント", env: ENV, headers: ghHeaders("push", "d", await sig("{}")), body: "{}", expect: NOT_ALLOWED },
  ]
}

const app = new Hono<CloudEnv>()
app.post("/webhook/github", async (c) => (await POST(c)) as Response)

async function sendToRoute(headers: Record<string, string>, body: BodyInit, env: Record<string, string>) {
  const res = await app.request(new Request("http://localhost/webhook/github", { method: "POST", headers, body, duplex: "half" } as RequestInit), undefined, env)
  return { status: res.status, type: res.headers.get("content-type"), body: await res.text() }
}

function unreadable() {
  const state = { pulled: false }
  // highWaterMark が 1 だと、読まれなくても作った直後に pull が1回呼ばれる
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

describe("POST /webhook/github が断る順と応答", async () => {
  for (const c of await cases()) {
    test(c.name, async () => {
      expect(await sendToRoute(c.headers, c.body, c.env)).toEqual({ status: c.expect.status, type: "application/json", body: c.expect.body })
    })
  }
})

describe("POST /webhook/github は本文を読む前に断る", () => {
  test("secret が無ければ本文を読まずに 503", async () => {
    const { body, state } = unreadable()
    expect(await sendToRoute(ghHeaders("issues", "d"), body, NO_SECRET)).toEqual({ status: 503, type: "application/json", body: SECRET_MISSING.body })
    expect(state.pulled).toBe(false)
  })
  test("content-length が上限を超えれば本文を読まずに 413", async () => {
    const { body, state } = unreadable()
    expect(await sendToRoute(ghHeaders("issues", "d", { "content-length": String(LIMIT + 1) }), body, ENV)).toEqual({ status: 413, type: "application/json", body: TOO_LARGE.body })
    expect(state.pulled).toBe(false)
  })
})

describe("github.accept", async () => {
  for (const c of await cases()) {
    // 202 は route がアカウントを見て返す。accept は通す
    if (c.expect.status === 202) continue
    test(c.name, async () => {
      const result = await github.accept({ headers: new Headers(c.headers), body: c.body }, c.env)
      if (result.ok) throw new Error("通ってしまった")
      expect({ status: result.rejection.status, body: JSON.stringify(result.rejection.body) }).toEqual(c.expect)
    })
  }
  test("通した要求は delivery、event、生の本文、バイト数、JSON を返す", async () => {
    const body = JSON.stringify({ action: "opened", issue: { title: "題" } })
    const result = await github.accept({ headers: new Headers(ghHeaders("issues", "d-1", await sig(body))), body }, ENV)
    expect(result).toEqual({ ok: true, value: { deliveryId: "d-1", event: "issues", raw: body, bytes: Buffer.byteLength(body), payload: JSON.parse(body) } })
  })
  test("許可していないアカウントも通す", async () => {
    const result = await github.accept({ headers: new Headers(ghHeaders("issues", "d", await sig(stranger))), body: stranger }, ENV)
    expect(result.ok).toBe(true)
  })
  test("JSON なら object でなくても通す（いまの受け口に無い断り方を足さない）", async () => {
    const result = await github.accept({ headers: new Headers(ghHeaders("issues", "d", await sig("null"))), body: "null" }, ENV)
    expect(result).toEqual({ ok: true, value: { deliveryId: "d", event: "issues", raw: "null", bytes: 4, payload: null as any } })
  })
})
