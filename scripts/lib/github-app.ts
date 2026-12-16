// 自分の GitHub App として GitHub の API を呼ぶ。次の環境変数を読む。
//   GITHUB_APP_ID                  App の設定画面の App ID
//   GITHUB_APP_PRIVATE_KEY_PATH    GitHub から落とした秘密鍵（.pem）のパス
//   GITHUB_APP_PRIVATE_KEY         秘密鍵の中身そのもの。鍵をファイルに置きたくないときに、PATH の代わりに渡す
import { importPKCS8, SignJWT } from "jose"
import { createPrivateKey } from "node:crypto"
import { readFileSync } from "node:fs"

function credentials(): { appId: string; pem: string } {
  const { GITHUB_APP_ID: appId, GITHUB_APP_PRIVATE_KEY: key, GITHUB_APP_PRIVATE_KEY_PATH: path } = process.env
  if (!appId) throw new Error("環境変数 GITHUB_APP_ID が無い")
  if (key) return { appId, pem: key }
  if (!path) throw new Error("環境変数 GITHUB_APP_PRIVATE_KEY_PATH（.pem のパス）か GITHUB_APP_PRIVATE_KEY（中身）が無い")
  return { appId, pem: readFileSync(path, "utf8") }
}

const HEADERS = { accept: "application/vnd.github+json", "user-agent": "observation", "x-github-api-version": "2022-11-28" }

export async function appJwt(): Promise<string> {
  const { appId, pem } = credentials()
  // GitHub の鍵は PKCS#1。jose は PKCS#8 を読むので変換する
  const pkcs8 = createPrivateKey(pem).export({ type: "pkcs8", format: "pem" }).toString()
  const key = await importPKCS8(pkcs8, "RS256")
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({}).setProtectedHeader({ alg: "RS256" }).setIssuer(appId).setIssuedAt(now - 60).setExpirationTime(now + 540).sign(key)
}

// 200 以外は投げる。一覧は Link の next を最後まで辿る
export async function ghGet(token: string, url: string, scheme: "Bearer" | "token" = "token"): Promise<any> {
  const res = await fetch(url, { headers: { ...HEADERS, authorization: `${scheme} ${token}` } })
  if (!res.ok) throw new Error(`GET ${url} が ${res.status}: ${(await res.text()).slice(0, 300)}`)
  return res.json()
}

export async function ghList<T>(token: string, url: string, pick: (page: any) => T[] = (p) => p, scheme: "Bearer" | "token" = "token"): Promise<T[]> {
  const all: T[] = []
  let next: string | null = url
  while (next) {
    const res: Response = await fetch(next, { headers: { ...HEADERS, authorization: `${scheme} ${token}` } })
    if (!res.ok) throw new Error(`GET ${next} が ${res.status}: ${(await res.text()).slice(0, 300)}`)
    all.push(...pick(await res.json()))
    next = res.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1] ?? null
  }
  return all
}

export type Installation = { id: number; account: { login: string; type: string }; repository_selection: string; created_at: string }

export async function installations(jwt: string): Promise<Installation[]> {
  return ghList<Installation>(jwt, "https://api.github.com/app/installations?per_page=100", (p) => p, "Bearer")
}

export async function installationToken(jwt: string, id: number): Promise<string> {
  const res = await fetch(`https://api.github.com/app/installations/${id}/access_tokens`, {
    method: "POST",
    headers: { ...HEADERS, authorization: `Bearer ${jwt}` },
  })
  if (!res.ok) throw new Error(`installation ${id} の token が ${res.status}: ${(await res.text()).slice(0, 300)}`)
  return ((await res.json()) as { token: string }).token
}
