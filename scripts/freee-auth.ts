// 自分の freee の事業所を認可し、SOURCE_FREEE に入れる JSON を出す。導入する人が、自分の手元で流す。
// 更新トークンは使うたびに入れ替わるので、Worker が auth で止まったときも、これで認可し直す。
// 使い方: FREEE_CLIENT_ID=... FREEE_CLIENT_SECRET=... bun scripts/freee-auth.ts [credential の名前] [--port <番号>]
//   freee のアプリのコールバック URL に、http://127.0.0.1:54321/callback を登録しておく。--port を変えたら、登録する番号も変える
import { parseArgs } from "node:util"
import { readSettings } from "../lib/settings"
import { FREEE_TOKEN_URL } from "../src/sources/freee/oauth"
import { freeeSettings, type FreeeSource } from "../src/sources/freee/settings"
import type { SourceSetting } from "../src/sources/kinds"

const ADDRESS = "127.0.0.1"
const CALLBACK = "/callback"
// freee は登録したコールバック URL と同じものだけを受けるので、番号を決めておく
const PORT = 54321
const WAIT_MS = 5 * 60_000
const CODE = /^[a-z_]{1,40}$/

export type Authorization = {
  clientId: string
  clientSecret: string
  /** 設定の companyId。ほかの事業所を認可したら断る */
  companyIds: number[]
  port?: number
  /** 認可の画面の URL を人に見せる */
  show(url: string): void
  authorizeUrl?: string
  tokenUrl?: string
  waitMs?: number
}

export const freeeSources = (sources: SourceSetting[] | undefined) => (sources ?? []).filter((s): s is FreeeSource => s.kind === "freee")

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
      if (request.method !== "GET" || url.pathname !== CALLBACK) return page(404, "ここには何も無い")
      if (url.searchParams.get("state") !== state) return page(400, "この認可の続きではない")
      const code = url.searchParams.get("code")
      if (code) resolve(code)
      else reject(new Error(`認可されなかった（${codeOf(url.searchParams.get("error"))}）`))
      return page(200, code ? "受け取った。このタブを閉じて、端末に戻る" : "認可されなかった。端末に戻る")
    },
  })
  return { redirectUri: `http://${ADDRESS}:${server.port}${CALLBACK}`, code: promise, stop: () => void server.stop() }
}

async function exchange(tokenUrl: string, fields: Record<string, string>): Promise<{ refreshToken: string; companyId: string }> {
  const response = await fetch(tokenUrl, { method: "POST", body: new URLSearchParams(fields), redirect: "manual", signal: AbortSignal.timeout(30_000) })
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
  // 応答にはトークンが入るので、エラーの種類のほかは出さない
  if (!response.ok) throw new Error(`コードをトークンに換えられない（${response.status}、${codeOf(body?.error)}）`)
  if (typeof body?.refresh_token !== "string" || body.refresh_token === "") throw new Error("応答に更新トークンが無い")
  const companyId = String(body.company_id)
  if (!/^\d{1,16}$/.test(companyId)) throw new Error("応答に、認可した事業所の id が無い")
  return { refreshToken: body.refresh_token, companyId }
}

/** 更新トークンを返す */
export async function authorize({ clientId, clientSecret, companyIds, port = PORT, show, authorizeUrl = "https://accounts.secure.freee.co.jp/public_api/authorize", tokenUrl = FREEE_TOKEN_URL, waitMs = WAIT_MS }: Authorization): Promise<string> {
  const state = random()
  const verifier = random()
  const { redirectUri, code, stop } = listen(port, state)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const params = {
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      state,
      code_challenge: await challengeOf(verifier),
      code_challenge_method: "S256",
      // トークンは、ここで選んだ1つの事業所だけに使える
      prompt: "select_company",
    }
    show(`${authorizeUrl}?${new URLSearchParams(params)}`)
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${waitMs / 1000} 秒待っても認可されない`)), waitMs)
    })
    const given = await Promise.race([code, late])
    const token = await exchange(tokenUrl, { grant_type: "authorization_code", code: given, code_verifier: verifier, redirect_uri: redirectUri, client_id: clientId, client_secret: clientSecret })
    const others = companyIds.filter((id) => String(id) !== token.companyId)
    if (others.length > 0) throw new Error(`認可した事業所の id は ${token.companyId} で、設定の companyId（${others.join("、")}）と違う。事業所を選び直すか、設定を直してから、もう一度流す`)
    return token.refreshToken
  } finally {
    clearTimeout(timer)
    stop()
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { port: { type: "string" } } })
  const credential = positionals[0] ?? "default"
  const { FREEE_CLIENT_ID: clientId, FREEE_CLIENT_SECRET: clientSecret } = process.env
  if (!clientId || !clientSecret) throw new Error("環境変数 FREEE_CLIENT_ID と FREEE_CLIENT_SECRET に、freee のアプリの値を入れる")
  const port = values.port === undefined ? PORT : Number(values.port)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("--port は1から65535までの整数にする")
  const sources = freeeSources(readSettings()?.sources)
  const companyIds = [...new Set(sources.filter((s) => s.credential === credential).map((s) => s.companyId))]
  if (companyIds.length === 0) throw new Error(`observation.config.json の sources に、credential が ${credential} の freee が無い`)
  if (companyIds.length > 1) throw new Error(`credential が ${credential} の freee に、companyId が2つ以上ある。トークンは1つの事業所だけに使えるので、credential を分ける`)

  const refreshToken = await authorize({ clientId, clientSecret, companyIds, port, show: (url) => console.error(`次の URL をブラウザで開き、観測する事業所を選んで認可する。\n\n${url}\n`) })
  console.log(JSON.stringify({ [credential]: { clientId, clientSecret, refreshToken } }))
  const { name } = freeeSettings.secret
  const others = [...new Set(sources.map((s) => s.credential))].filter((other) => other !== credential)
  if (others.length > 0) console.error(`${name} は全体が置き換わる。${others.join("、")} の値も、同じ JSON の中に並べて入れる。値が手元に無ければ、その名前でも認可し直す`)
  console.error(`上の JSON の1行を、bunx void secret put ${name} に入れる。パスワードと同じ扱いにし、ファイルや repo に残さない`)
}

if (import.meta.main) {
  await main().catch((error: Error) => {
    console.error(error.message)
    process.exit(1)
  })
}
