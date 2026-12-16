// 権限を分ける前（Phase 2 の前）の middleware/01.access.ts と isApiClient の写し。test/access.test.ts が、いまの middleware と並べて比べる。直さない
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose"
import { defineMiddleware } from "void"

type AccessEnv = { CF_ACCESS_TEAM_DOMAIN?: string; CF_ACCESS_AUD?: string; DEV_NO_AUTH?: string; ACCESS_API_CLIENT_IDS?: string }

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined
let jwksTeam = ""
function keysFor(teamDomain: string) {
  if (!jwks || jwksTeam !== teamDomain) {
    jwks = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`))
    jwksTeam = teamDomain
  }
  return jwks
}

export default defineMiddleware(async (c, next) => {
  const env = c.env as AccessEnv
  const url = new URL(c.req.url)
  // GitHub の webhook だけは Access の外（bypass のアプリ）。認証は routes/webhook/github.ts が X-Hub-Signature-256 で行う
  if (url.pathname === "/webhook/github" && c.req.method === "POST") return next()
  // 手元の開発サーバーだけ。.env に DEV_NO_AUTH=1 を書いたときに Access の確認を飛ばす
  if (env.DEV_NO_AUTH === "1" && (url.hostname === "localhost" || url.hostname === "127.0.0.1")) return next()

  const teamDomain = env.CF_ACCESS_TEAM_DOMAIN
  const audience = env.CF_ACCESS_AUD
  if (!teamDomain || !audience) return c.text("forbidden: access not configured", 403)
  const token = c.req.header("cf-access-jwt-assertion")
  if (!token) return c.text("forbidden: no access token", 403)
  let payload: JWTPayload
  try {
    ;({ payload } = await jwtVerify(token, keysFor(teamDomain), { issuer: teamDomain, audience }))
  } catch (error) {
    console.warn(`access jwt rejected: ${error}`)
    return c.text("forbidden: invalid access token", 403)
  }
  // deploy の readiness 確認はサービストークン（email なし）で来る
  if (url.pathname.startsWith("/__void/")) return next()
  if (typeof payload.email === "string" && payload.email) return next()
  // 読む口（/api/）は、ACCESS_API_CLIENT_IDS に client id があるサービストークンだけ通す。JWT の common_name に client id が入る
  if (url.pathname.startsWith("/api/") && isApiClient(payload.common_name, env.ACCESS_API_CLIENT_IDS)) return next()
  return c.text("forbidden: service token is limited to deploy checks and /api/", 403)
})

function isApiClient(commonName: unknown, list: string | undefined): boolean {
  if (typeof commonName !== "string" || !commonName) return false
  return (list ?? "")
    .split(",")
    .map((v) => v.trim())
    .includes(commonName)
}
