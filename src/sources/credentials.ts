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

const CIPHER = "AES-GCM"
const IV_BYTES = 12
const utf8 = (text: string) => new TextEncoder().encode(text)
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0))

const secretFingerprint = ({ clientId, clientSecret, refreshToken }: RotatingCredential) => fingerprint(clientId, clientSecret, refreshToken)

async function keyOf(name: string, clientSecret: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", utf8(clientSecret), "HKDF", false, ["deriveKey"])
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: utf8(`source_credentials ${name}`) }, material, { name: CIPHER, length: 256 }, false, ["encrypt", "decrypt"])
}

// 行の名前と版も確かめる値に入れ、別の行や前の版の暗号文を写しても復号できないようにする
const boundTo = (name: string, version: number) => utf8(JSON.stringify([name, version]))

function tokensIn(text: string): RotatedTokens | null {
  const value = parseJson(text)
  if (!isObject(value)) return null
  const { refreshToken, accessToken, accessExpiresAt } = value
  return typeof refreshToken === "string" && typeof accessToken === "string" && typeof accessExpiresAt === "number" ? { refreshToken, accessToken, accessExpiresAt } : null
}

type CredentialRow = { version: number; secret_fingerprint: string; ciphertext: string; iv: string }

async function decrypt(name: string, { clientSecret }: RotatingCredential, row: CredentialRow): Promise<RotatedTokens | null> {
  try {
    const plain = await crypto.subtle.decrypt({ name: CIPHER, iv: fromBase64(row.iv), additionalData: boundTo(name, row.version) }, await keyOf(name, clientSecret), fromBase64(row.ciphertext))
    return tokensIn(new TextDecoder().decode(plain))
  } catch {
    return null
  }
}

/** name は source_credentials の name（"<種類>:<credential>"） */
export async function readTokens(exec: Executor, name: string, credential: RotatingCredential): Promise<StoredTokens> {
  const [found] = await exec.batch([{ sql: "SELECT version, secret_fingerprint, ciphertext, iv FROM source_credentials WHERE name = ?", params: [name] }])
  const row = found.rows[0] as CredentialRow | undefined
  if (!row) return { version: 0, tokens: null }
  const isCurrent = row.secret_fingerprint === (await secretFingerprint(credential))
  return { version: row.version, tokens: isCurrent ? await decrypt(name, credential, row) : null }
}

/** 読んだ version のままのときだけ書く。ほかの tick が先に書いていれば false */
export async function writeTokens(exec: Executor, name: string, credential: RotatingCredential, version: number, tokens: RotatedTokens, now: number): Promise<boolean> {
  const next = version + 1
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const { refreshToken, accessToken, accessExpiresAt } = tokens
  const plain = utf8(JSON.stringify({ refreshToken, accessToken, accessExpiresAt }))
  const ciphertext = await crypto.subtle.encrypt({ name: CIPHER, iv, additionalData: boundTo(name, next) }, await keyOf(name, credential.clientSecret), plain)
  const [written] = await exec.batch([
    {
      sql:
        "INSERT INTO source_credentials (name, version, secret_fingerprint, ciphertext, iv, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) " +
        "ON CONFLICT(name) DO UPDATE SET version = excluded.version, secret_fingerprint = excluded.secret_fingerprint, ciphertext = excluded.ciphertext, iv = excluded.iv, updated_at = excluded.updated_at " +
        "WHERE source_credentials.version = ?7 RETURNING version",
      params: [name, next, await secretFingerprint(credential), toBase64(new Uint8Array(ciphertext)), toBase64(iv), now, version],
    },
  ])
  return written.rows.length > 0
}
