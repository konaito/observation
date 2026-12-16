import { PollError, type PollContext } from "../../core/poll"
import { readTokens, writeTokens, type RotatedTokens, type RotatingCredential } from "../credentials"
import { ask, codesIn, isObject, limitedUntil, nameOf } from "./http"
import { freeeSettings } from "./settings"

export const FREEE_TOKEN_URL = "https://accounts.secure.freee.co.jp/public_api/token"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const TOKEN_MAX_BYTES = 64 * 1024
/** これより残りが短いアクセストークンは使わない */
export const FRESH_MS = 5 * MINUTE
// 応答を受け取れないと、入れ替わった更新トークンを失う。ほかの要求の10秒より長く待つ
export const TOKEN_TIMEOUT_MS = 20_000
// D1 の1つの問い合わせは30秒までなので、印を付けてから、使って、2回書くまで（30 + 20 + 30 + 30秒）より長い
// https://developers.cloudflare.com/d1/platform/limits/
export const CLAIM_MS = 3 * MINUTE
const WRITE_RETRY_MS = 500
// https://developer.freee.co.jp/startguide/getting-access-token
const ACCESS_LIFE_MS = 6 * HOUR
const REPLACE_SECRET = `scripts/freee-auth.ts で認可し直し、${freeeSettings.secret.name} を入れ直す`
const BAD_CLIENT = ["invalid_client", "unauthorized_client"]
const VISIBLE_ASCII = /^[\x21-\x7e]+$/

export type FreeeToken = {
  accessToken: string
  /** 期限の前に断られたときに呼ぶ。次の poll で取り直す。取ったばかりなら、取り直しても同じなので何もしない */
  reject(): Promise<void>
}

type Context = Pick<PollContext, "exec" | "fetch">
type Exchanged = { refreshToken: string; accessToken: string; accessExpiresAt: number } | "invalid_grant"

const what = "freee のトークンのエンドポイント"

async function exchange(ctx: Context, { clientId, clientSecret }: RotatingCredential, refreshToken: string, now: number): Promise<Exchanged> {
  const { status, headers, body } = await ask(
    ctx,
    what,
    FREEE_TOKEN_URL,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken }).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    },
    TOKEN_MAX_BYTES,
  )
  const [code] = codesIn(body)
  const text = `${what}の応答が ${status}${code ? `（${code}）` : ""}`
  if (status !== 200) {
    if (code === "invalid_grant") return code
    if (BAD_CLIENT.includes(code)) throw new PollError("auth", `${text}。${freeeSettings.secret.name} の clientId と clientSecret を確かめて入れ直す`)
    if (status === 429) throw new PollError("limited", text, limitedUntil(headers, now))
    throw new Error(text)
  }
  const fields = isObject(body) ? body : {}
  if (typeof fields.refresh_token !== "string" || fields.refresh_token === "") throw new Error(`${what}の応答に refresh_token が無い`)
  const accessToken = typeof fields.access_token === "string" && VISIBLE_ASCII.test(fields.access_token) ? fields.access_token : ""
  const life = typeof fields.expires_in === "number" ? fields.expires_in * 1000 : ACCESS_LIFE_MS
  return { refreshToken: fields.refresh_token, accessToken, accessExpiresAt: accessToken === "" ? 0 : now + life }
}

/** 新しい更新トークンは、ここで書けなければ失われる */
async function keep(write: () => Promise<boolean>): Promise<void> {
  try {
    await write()
  } catch {
    await new Promise((resolve) => setTimeout(resolve, WRITE_RETRY_MS))
    try {
      // 1回目が通っていれば版が進んでいて、何も書かない
      await write()
    } catch (error) {
      throw new Error(`freee の新しい更新トークンを D1 に書けない（${nameOf(error)}）。次の更新が auth で止まったら、${REPLACE_SECRET}`)
    }
  }
}

/**
 * 更新トークンは1回しか使えない。使う前に、D1 の版を進めて自分が使うという印を付ける。
 * D1 に書けないときと、ほかの tick が使っているときは、印を付けられないので使わない。
 * 更新した poll と、ほかの tick が更新している間の poll は null を返す。続きは次の tick が、D1 から読み直した値で行う。
 * D1 の問い合わせは4回まで使う。null でなければ1回で、reject が1回
 */
export async function freeeToken(ctx: Context, name: string, credential: RotatingCredential, now: number): Promise<FreeeToken | null> {
  const { version, tokens } = await readTokens(ctx.exec, name, credential)
  const write = (at: number, next: RotatedTokens) => writeTokens(ctx.exec, name, credential, at, next, now)
  if (tokens && tokens.accessToken !== "" && tokens.accessExpiresAt - now >= FRESH_MS) {
    const isNew = tokens.accessExpiresAt - now > ACCESS_LIFE_MS - HOUR
    return {
      accessToken: tokens.accessToken,
      async reject() {
        if (!isNew) await write(version, { ...tokens, accessToken: "", accessExpiresAt: 0 })
      },
    }
  }
  if (tokens && tokens.accessToken === "" && tokens.accessExpiresAt > now) return null

  const refreshToken = tokens?.refreshToken ?? credential.refreshToken
  if (!(await write(version, { refreshToken, accessToken: "", accessExpiresAt: now + CLAIM_MS }))) return null
  const claimed = version + 1
  const made = await exchange(ctx, credential, refreshToken, now)
  if (made === "invalid_grant") {
    if ((await readTokens(ctx.exec, name, credential)).version !== claimed) return null
    throw new PollError("auth", `${what}が invalid_grant を返した。前の更新が途中で切れたか、連携を解除したか、90日使わなかった。${REPLACE_SECRET}`)
  }
  await keep(() => write(claimed, made))
  if (made.accessExpiresAt - now < 2 * FRESH_MS) throw new Error(`${what}の応答に、使えるアクセストークンが無い`)
  return null
}
