import { readTextWithin } from "../../core/body"
import { retryAfterAt } from "../../core/hooks/classify"
import { PollError, type PollContext } from "../../core/poll"
import type { Credential } from "../credentials"

export const GOOGLE_KEYS = ["clientId", "clientSecret", "refreshToken"] as const
export const GOOGLE_SECRET = { name: "SOURCE_GOOGLE", keys: GOOGLE_KEYS }

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
const TOKEN_MAX_BYTES = 64 * 1024

// SOURCE_GOOGLE を入れ直すまで直らない失敗（https://developers.google.com/identity/protocols/oauth2/web-server の Errors、RFC 6749 の5.2）
const REAUTHORIZE = ["invalid_grant", "invalid_client", "unauthorized_client", "deleted_client", "admin_policy_enforced"]
const ERROR_CODE = /^[a-z_]{1,40}$/
const VISIBLE_ASCII = /^[\x21-\x7e]+$/

/** 外への要求を1回使う。認証の値が無ければ PollError の config、失効していれば auth、429 なら limited を投げる */
export type AccessToken = (ctx: Pick<PollContext, "fetch">) => Promise<string>

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const nameOf = (error: unknown) => (error instanceof Error ? error.name : typeof error)

// ctx.fetch が cost を超えたときに投げる文（src/core/poll.ts）
const OVER_COST = /^[a-z0-9-]+ が cost\.requests の \d+ 回を超えた$/

/** 実行環境の例外の文は URL や応答の一部を含みうる。メールの検索の URL には送り主のアドレスが入るので、名前だけを残す */
export async function googleFetch(ctx: Pick<PollContext, "fetch">, what: string, url: string, init: RequestInit): Promise<Response> {
  try {
    return await ctx.fetch(url, init)
  } catch (error) {
    if (error instanceof Error && OVER_COST.test(error.message)) throw error
    throw new Error(`${what} につながらない（${nameOf(error)}）`)
  }
}

/** 長すぎる応答と、JSON でない応答は undefined */
export async function googleJson(what: string, response: Response, maxBytes: number): Promise<unknown> {
  let read: Awaited<ReturnType<typeof readTextWithin>>
  try {
    read = await readTextWithin({ headers: new Headers(), body: response.body }, maxBytes)
  } catch (error) {
    throw new Error(`${what} の応答を最後まで読めない（${nameOf(error)}）`)
  }
  if (!read.ok) return undefined
  try {
    return JSON.parse(read.text)
  } catch {
    return undefined
  }
}

export function googleAccessToken(credential: Credential<(typeof GOOGLE_KEYS)[number]>): AccessToken {
  return async (ctx) => {
    if (!credential.ok) throw new PollError("config", credential.error)
    const { clientId, clientSecret, refreshToken } = credential.value
    const what = "Google のトークンのエンドポイント"
    const response = await googleFetch(ctx, what, GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: "refresh_token" }).toString(),
    })
    const body = await googleJson(what, response, TOKEN_MAX_BYTES)
    const fields = isObject(body) ? body : {}
    if (response.ok) {
      if (typeof fields.access_token === "string" && VISIBLE_ASCII.test(fields.access_token)) return fields.access_token
      throw new Error(`${what} の応答に access_token が無い`)
    }
    const code = typeof fields.error === "string" && ERROR_CODE.test(fields.error) ? fields.error : null
    const text = `${what} の応答が ${response.status}${code === null ? "" : `（${code}）`}`
    if (code !== null && REAUTHORIZE.includes(code)) throw new PollError("auth", `${text}。scripts/google-auth.ts で認可し直し、${GOOGLE_SECRET.name} を入れ直す`)
    if (response.status === 429) throw new PollError("limited", text, retryAfterAt(response.headers.get("retry-after"), Date.now()))
    throw new Error(text)
  }
}
