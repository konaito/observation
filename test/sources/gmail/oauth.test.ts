import { describe, expect, test } from "bun:test"
import { PollError } from "../../../src/core/poll"
import { readCredential } from "../../../src/sources/credentials"
import { googleAccessToken, GOOGLE_SECRET } from "../../../src/sources/google/oauth"

const VALUES = { clientId: "client.apps.example.com", clientSecret: "client-secret-value", refreshToken: "1//refresh+token&value" }
const credential = readCredential({ SOURCE_GOOGLE: JSON.stringify({ default: VALUES }) }, GOOGLE_SECRET, "default")

function answer(make: () => Response | Promise<Response>) {
  const calls: [string, RequestInit | undefined][] = []
  const token = googleAccessToken(credential)({
    fetch: async (url, init) => {
      calls.push([url, init])
      return make()
    },
  })
  return { calls, token }
}
const failureOf = (make: () => Response | Promise<Response>) => answer(make).token.then(() => Promise.reject(new Error("失敗しなかった")), (e: Error) => e)
// RFC 6749 の5.2の形。Google の応答の HTTP の status は文書に無いので、status では分けない
const oauthError = (error: string, status = 400, init: ResponseInit = {}) => new Response(JSON.stringify({ error, error_description: `${error}: ${VALUES.refreshToken}` }), { status, ...init })

describe("googleAccessToken", () => {
  // 応答の例は https://developers.google.com/identity/protocols/oauth2/web-server の「Refreshing an access token」
  test("更新トークンをフォームで送り、アクセストークンを返す。外への要求は1回", async () => {
    const { calls, token } = answer(() => Response.json({ access_token: "1/fFAGRNJru1FTz70BzhT3Zg", expires_in: 3920, scope: "https://www.googleapis.com/auth/gmail.readonly", token_type: "Bearer" }))
    expect(await token).toBe("1/fFAGRNJru1FTz70BzhT3Zg")
    expect(calls).toHaveLength(1)
    const [url, init] = calls[0]
    expect([url, init?.method, init?.headers]).toEqual(["https://oauth2.googleapis.com/token", "POST", { "content-type": "application/x-www-form-urlencoded" }])
    expect(Object.fromEntries(new URLSearchParams(init?.body as string))).toEqual({ client_id: VALUES.clientId, client_secret: VALUES.clientSecret, refresh_token: VALUES.refreshToken, grant_type: "refresh_token" })
  })

  test("認証の値が無ければ、要求を送らずに config で止める", async () => {
    let sent = 0
    const missing = googleAccessToken(readCredential({}, GOOGLE_SECRET, "default"))
    const error = await missing({ fetch: async () => (sent++, new Response()) }).then(() => null, (e: PollError) => e)
    expect([error?.constructor, error?.kind, error?.message, sent]).toEqual([PollError, "config", "SOURCE_GOOGLE が無い", 0])
  })

  test("認可し直すまで直らない失敗は、status によらず auth で止める", async () => {
    for (const code of ["invalid_grant", "invalid_client", "unauthorized_client", "deleted_client", "admin_policy_enforced"])
      for (const status of [400, 401, 403]) {
        const error = (await failureOf(() => oauthError(code, status))) as PollError
        expect([error.constructor, error.kind]).toEqual([PollError, "auth"])
        expect(error.message).toContain(code)
        expect(error.message.length).toBeLessThanOrEqual(200)
      }
  })

  test("429 は limited にし、Retry-After があればその時刻を渡す", async () => {
    const before = Date.now()
    const error = (await failureOf(() => oauthError("rate_limited", 429, { headers: { "retry-after": "900" } }))) as PollError
    expect([error.constructor, error.kind]).toEqual([PollError, "limited"])
    expect(error.retryAt! - before).toBeWithin(900_000, 905_000)
    expect(((await failureOf(() => new Response("", { status: 429 }))) as PollError).retryAt).toBeNull()
  })

  test("ほかの失敗は止めずに、間隔を伸ばして続ける", async () => {
    for (const make of [() => new Response("<html>", { status: 503 }), () => oauthError("invalid_request"), () => new Response(null, { status: 302 }), () => Response.json({}), () => Response.json({ access_token: "a b" }), () => new Response("{")]) expect(await failureOf(make)).not.toBeInstanceOf(PollError)
  })

  test("エラーの文に、認証の値と応答の中身が入らない", async () => {
    const echo = Object.values(VALUES).join(" ")
    const makes = [
      () => oauthError("invalid_grant"),
      () => oauthError(echo),
      () => new Response(echo, { status: 500 }),
      () => new Response(`{"access_token": ${echo}`),
      () => Response.json({ access_token: `${echo}\n` }),
      () => Promise.reject(new TypeError(`fetch failed ${echo}`)),
      () => new Response(new ReadableStream({ start: (c) => c.error(new Error(echo)) })),
    ]
    for (const make of makes) {
      const error = await failureOf(make)
      for (const value of Object.values(VALUES)) expect(`${error.message} ${error.cause ?? ""}`).not.toContain(value)
    }
  })
})
