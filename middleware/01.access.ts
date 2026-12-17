// Cloudflare Access の JWT を Worker でも確かめる。
// 人を通すかは Access のポリシーが決める。サービストークンは、デプロイの readiness（/__void/）と、src/server/access.ts の一覧にある /api/ だけ通す。
// /mcp は別の Access のアプリの aud だけを受け、呼び手を agent にする。ほかの path は、いままでの aud だけを受ける（docs/design/phase-5-ai.md の9.2）
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose"
import { defineMiddleware } from "void"
import { authorizeAgent, authorizePerson, authorizeToken, isMcpRequest, sourceWebhookId, type AccessLists, type Verdict } from "../src/server/access"
import { webhookAdapter, type SourceEnv } from "../src/sources/registry"

type AccessEnv = AccessLists & SourceEnv & { CF_ACCESS_TEAM_DOMAIN?: string; CF_ACCESS_AUD?: string; CF_ACCESS_MCP_AUD?: string; ACCESS_MCP_PROPOSERS?: string; DEV_NO_AUTH?: string }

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
  // sources の Webhook の受け口も Access の外。認証は Adapter の accept が署名で行う
  const hooked = sourceWebhookId(c.req.method, url.pathname)
  if (hooked !== null && webhookAdapter(env, hooked) !== null) return next()
  const request = {
    method: c.req.method,
    pathname: url.pathname,
    path: c.req.path,
    contentType: c.req.header("content-type"),
    fetchSite: c.req.header("sec-fetch-site"),
    origin: c.req.header("origin"),
    ownOrigin: url.origin,
  }
  const settle = (verdict: Verdict) => {
    if (!verdict.ok) return c.text(verdict.reason, 403)
    c.set("caller", verdict.caller)
    return next()
  }
  const toMcp = Boolean(env.CF_ACCESS_MCP_AUD) && isMcpRequest(request)
  // MCP のクライアントは JSON の POST で始めるので、access.mcp が無いときの 404（docs/design/phase-5-ai.md の6.4）は、
  // 人の書き込みの決まり（docs/design/phase-6-dashboard.md の6.2）より先に返す。後に置くと 403 になる
  const asPerson = (email: string | null) => (!env.CF_ACCESS_MCP_AUD && isMcpRequest(request) ? c.notFound() : settle(authorizePerson(request, email)))
  // 手元の開発サーバーだけ。.env に DEV_NO_AUTH=1 を書いたときに Access の確認を飛ばし、人として扱う。/mcp では提案の権限を持つ agent にする
  if (env.DEV_NO_AUTH === "1" && (url.hostname === "localhost" || url.hostname === "127.0.0.1"))
    return toMcp ? settle({ ok: true, caller: { kind: "agent", id: null, source: null, role: "propose" } }) : asPerson(null)

  const teamDomain = env.CF_ACCESS_TEAM_DOMAIN
  const audience = toMcp ? env.CF_ACCESS_MCP_AUD : env.CF_ACCESS_AUD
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
  if (toMcp) return settle(authorizeAgent(request, payload, env))
  // deploy の readiness 確認はサービストークン（email なし）で来る
  if (url.pathname.startsWith("/__void/")) return next()
  if (typeof payload.email === "string" && payload.email) return asPerson(payload.email)
  return settle(authorizeToken(request, payload.common_name, env))
})
