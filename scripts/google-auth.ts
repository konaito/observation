// 自分の Google アカウントを認可し、SOURCE_GOOGLE に入れる JSON を出す。導入する人が、自分の手元で1回だけ流す。
// 求めるスコープは、observation.config.json の sources にある種類の分だけになる。
// 使い方: GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... bun scripts/google-auth.ts [credential の名前] [--port <番号>]
//   --port は、OAuth クライアントにリダイレクト先を登録するときに使う。省くと、空いている番号で待つ
import { parseArgs } from "node:util"
import { readSettings } from "../lib/settings"
import { GOOGLE_SECRET, GOOGLE_TOKEN_URL } from "../src/sources/google/oauth"
import type { SourceKind, SourceSetting } from "../src/sources/kinds"

const GMAIL = "https://www.googleapis.com/auth/gmail.readonly"
const SCOPES: Partial<Record<SourceKind, string>> = { gmail: GMAIL, meeting: GMAIL, gcal: "https://www.googleapis.com/auth/calendar.readonly" }

const ADDRESS = "127.0.0.1"
const WAIT_MS = 5 * 60_000
const CODE = /^[a-z_]{1,40}$/

export type Authorization = {
  clientId: string
  clientSecret: string
  scopes: string[]
  port?: number
  /** 認可の画面の URL を人に見せる */
  show(url: string): void
  authorizeUrl?: string
  tokenUrl?: string
  waitMs?: number
}

export const googleSources = (sources: SourceSetting[] | undefined) => (sources ?? []).filter((s) => s.kind in SCOPES)

export const scopesFor = (sources: SourceSetting[] | undefined, credential: string): string[] => [
  ...new Set(googleSources(sources).flatMap((s) => (s.credential === credential ? (SCOPES[s.kind] ?? []) : []))),
]

const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")
const challengeOf = async (verifier: string) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url")
const codeOf = (value: unknown) => (typeof value === "string" && CODE.test(value) ? value : "理由は不明")

const page = (status: number, text: string) =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", connection: "close", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" } })

/** 認可のコードは、state が合う要求だけから受け取る。合わない要求が来ても、待つのをやめない */
function listen(port: number, state: string): { redirectUri: string; code: Promise<string>; stop(): void } {
  const { promise, resolve, reject } = Promise.withResolvers<string>()
  const server = Bun.serve({
    hostname: ADDRESS,
    port,
    development: false,
    fetch(request) {
      const url = new URL(request.url)
      if (request.method !== "GET" || url.pathname !== "/") return page(404, "ここには何も無い")
      if (url.searchParams.get("state") !== state) return page(400, "この認可の続きではない")
      const code = url.searchParams.get("code")
      if (code) resolve(code)
      else reject(new Error(`認可されなかった（${codeOf(url.searchParams.get("error"))}）`))
      return page(200, code ? "受け取った。このタブを閉じて、端末に戻る" : "認可されなかった。端末に戻る")
    },
  })
  return { redirectUri: `http://${ADDRESS}:${server.port}`, code: promise, stop: () => void server.stop() }
}

async function exchange(tokenUrl: string, fields: Record<string, string>): Promise<{ refreshToken: string; scope: string | null }> {
  const response = await fetch(tokenUrl, { method: "POST", body: new URLSearchParams(fields), redirect: "manual", signal: AbortSignal.timeout(30_000) })
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
  // 応答にはトークンが入るので、エラーの種類のほかは出さない
  if (!response.ok) throw new Error(`コードをトークンに換えられない（${response.status}、${codeOf(body?.error)}）`)
  if (typeof body?.refresh_token !== "string" || body.refresh_token === "") throw new Error("応答に更新トークンが無い。https://myaccount.google.com/permissions でこのアプリのアクセスを消してから、もう一度流す")
  return { refreshToken: body.refresh_token, scope: typeof body.scope === "string" ? body.scope : null }
}

/** 更新トークンを返す */
export async function authorize({ clientId, clientSecret, scopes, port = 0, show, authorizeUrl = "https://accounts.google.com/o/oauth2/v2/auth", tokenUrl = GOOGLE_TOKEN_URL, waitMs = WAIT_MS }: Authorization): Promise<string> {
  const state = random()
  const verifier = random()
  const { redirectUri, code, stop } = listen(port, state)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const params = {
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: scopes.join(" "),
      state,
      code_challenge: await challengeOf(verifier),
      code_challenge_method: "S256",
      access_type: "offline",
      // 2回目からの認可では、これが無いと更新トークンが返らない
      prompt: "consent",
    }
    show(`${authorizeUrl}?${new URLSearchParams(params)}`)
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${waitMs / 1000} 秒待っても認可されない`)), waitMs)
    })
    const given = await Promise.race([code, late])
    const token = await exchange(tokenUrl, { grant_type: "authorization_code", code: given, code_verifier: verifier, redirect_uri: redirectUri, client_id: clientId, client_secret: clientSecret })
    const granted = token.scope?.split(" ")
    const missing = granted ? scopes.filter((s) => !granted.includes(s)) : []
    if (missing.length > 0) throw new Error(`認可の画面で許されなかったスコープがある: ${missing.join("、")}`)
    return token.refreshToken
  } finally {
    clearTimeout(timer)
    stop()
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { port: { type: "string" } } })
  const credential = positionals[0] ?? "default"
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret } = process.env
  if (!clientId || !clientSecret) throw new Error("環境変数 GOOGLE_CLIENT_ID と GOOGLE_CLIENT_SECRET に、OAuth クライアントの値を入れる")
  const port = values.port === undefined ? 0 : Number(values.port)
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("--port は0から65535までの整数にする")
  const sources = readSettings()?.sources
  const scopes = scopesFor(sources, credential)
  if (scopes.length === 0) throw new Error(`observation.config.json の sources に、credential が ${credential} の gmail、meeting、gcal が無い`)

  const refreshToken = await authorize({ clientId, clientSecret, scopes, port, show: (url) => console.error(`次の URL をブラウザで開き、観測するアカウントで認可する。\n\n${url}\n`) })
  console.log(JSON.stringify({ [credential]: { clientId, clientSecret, refreshToken } }))
  const others = [...new Set(googleSources(sources).map((s) => s.credential))].filter((name) => name !== credential)
  if (others.length > 0) console.error(`${GOOGLE_SECRET.name} は全体が置き換わる。${others.join("、")} の値も、同じ JSON の中に並べて入れる`)
  console.error(`上の JSON の1行を、bunx void secret put ${GOOGLE_SECRET.name} に入れる。パスワードと同じ扱いにし、ファイルや repo に残さない`)
}

if (import.meta.main) {
  await main().catch((error: Error) => {
    console.error(error.message)
    process.exit(1)
  })
}
