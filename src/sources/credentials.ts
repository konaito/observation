import type { Executor, Json } from "../core/types"

export type Credential<Key extends string> = { ok: true; value: Record<Key, string> } | { ok: false; error: string }

const VISIBLE_ASCII = /^[\x21-\x7e]+$/
const FINGERPRINT_CHARS = 16

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** JSON.parse の例外は文に入力の一部を含むので、外へ出さない */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** secret は env にある名前で、値は {"<設定の credential>":{"<鍵>":"<値>"}} の JSON。error は last_error と応答に出るので、値を入れない */
export function readCredential<Key extends string>(env: object, secret: { name: string; keys: readonly Key[] }, credential: string): Credential<Key> {
  const text = (env as Record<string, unknown>)[secret.name]
  if (typeof text !== "string" || text === "") return { ok: false, error: `${secret.name} が無い` }
  const all = parseJson(text)
  if (!isObject(all)) return { ok: false, error: `${secret.name} は {"<credential の名前>":{"<鍵>":"<値>"}} の形の JSON にする` }
  if (!Object.hasOwn(all, credential)) return { ok: false, error: `${secret.name} に ${credential} が無い` }
  const given = all[credential]
  const value: Partial<Record<Key, string>> = {}
  for (const key of secret.keys) {
    const v = isObject(given) && Object.hasOwn(given, key) ? given[key] : undefined
    if (typeof v !== "string" || !VISIBLE_ASCII.test(v)) return { ok: false, error: `${secret.name} の ${credential} の ${key} を、空白の無い ASCII の文字で入れる` }
    value[key] = v
  }
  return { ok: true, value: value as Record<Key, string> }
}

/** Source の設定と認証の値から作る。止まった Poller を、どちらかが変わったときに戻すために比べる */
export async function fingerprint(...parts: Json[]): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts)))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, FINGERPRINT_CHARS)
}

/** 使うたびに入れ替わる更新トークンを持つ認証の値 */
export type RotatingCredential = { clientId: string; clientSecret: string; refreshToken: string }
export type RotatedTokens = { refreshToken: string; accessToken: string; accessExpiresAt: number }

/** 行が無ければ version は0。元にした secret がいまの値と違うか、復号できなければ tokens は null */
export type StoredTokens = { version: number; tokens: RotatedTokens | null }

/** name は source_credentials の name（"<種類>:<credential>"） */
export async function readTokens(exec: Executor, name: string, credential: RotatingCredential): Promise<StoredTokens> {
  throw new Error("まだ無い: #52")
}

/** 読んだ version のままのときだけ書く。ほかの tick が先に書いていれば false */
export async function writeTokens(exec: Executor, name: string, credential: RotatingCredential, version: number, tokens: RotatedTokens, now: number): Promise<boolean> {
  throw new Error("まだ無い: #52")
}
