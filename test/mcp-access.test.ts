import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { Hono, type Handler } from "hono"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import access from "../middleware/01.access"
import * as route from "../routes/mcp"
import { migratedDatabase, sqliteD1 } from "./helpers/sqlite"

const ORIGIN = "https://observation.example.com"
const LOCAL = "http://127.0.0.1:5317"
const AUD = "0".repeat(64)
const MCP_AUD = "1".repeat(64)
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]

const warn = spyOn(console, "warn").mockImplementation(() => {})
let jwksServer: ReturnType<typeof Bun.serve>
let base: Record<string, unknown>
const tokens = {} as Record<"person" | "service" | "agent", Record<string, string>>

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256")
  const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" }
  jwksServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ keys: [jwk] }) })
  const team = `http://127.0.0.1:${jwksServer.port}`
  const sign = async (claims: Record<string, unknown>, audience: string) => ({
    "cf-access-jwt-assertion": await new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(team).setAudience(audience).setExpirationTime("1h").sign(privateKey),
  })
  Object.assign(tokens, {
    person: await sign({ email: "person@example.com" }, AUD),
    service: await sign({ common_name: "api.access" }, AUD),
    agent: await sign({ email: "person@example.com" }, MCP_AUD),
  })
  base = { DB: sqliteD1(migratedDatabase()).binding, CF_ACCESS_TEAM_DOMAIN: team, CF_ACCESS_AUD: AUD, ACCESS_API_CLIENT_IDS: "api.access" }
})
afterAll(() => {
  warn.mockRestore()
  return jwksServer.stop(true)
})

const app = new Hono()
app.use(access as never)
for (const [method, handler] of Object.entries(route)) app.on(method, "/mcp", handler as unknown as Handler)

type Sent = { method: string; headers?: Record<string, string>; body?: string }
const send = async (origin: string, path: string, sent: Sent, vars: Record<string, unknown>) => {
  const res = await app.request(`${origin}${path}`, sent, vars)
  return { status: res.status, text: await res.text() }
}

const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" }, "io.modelcontextprotocol/clientCapabilities": {} }
const listTools = (extra: Record<string, string> = {}): Sent => ({
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list", ...extra },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } }),
})
const bare = (method: string, extra: Record<string, string> = {}): Sent => (method === "POST" ? listTools(extra) : { method, headers: extra })

// 人の Access の JWT で届いた要求と、手元の開発サーバーで確認を飛ばした要求
const people = () =>
  [
    ["JWT の人", ORIGIN, tokens.person, base],
    ["DEV_NO_AUTH", LOCAL, {}, { ...base, DEV_NO_AUTH: "1" }],
  ] as [string, string, Record<string, string>, Record<string, unknown>][]

describe("middleware を通した /mcp（docs/design/phase-5-ai.md の6.4と9.1）", () => {
  test("設定に access.mcp が無ければ、人と手元の開発サーバーが /mcp へ送るどのメソッドも、route の無い path と同じ 404", async () => {
    const seen: unknown[] = []
    const expected: unknown[] = []
    for (const [who, origin, token, vars] of people()) {
      const missing = await send(origin, "/nothing", { method: "GET", headers: token }, vars)
      const missingHead = await send(origin, "/nothing", { method: "HEAD", headers: token }, vars)
      expect({ who, status: missing.status }).toEqual({ who, status: 404 })
      for (const method of METHODS) {
        seen.push({ who, method, ...(await send(origin, "/mcp", bare(method, token), vars)) })
        expected.push({ who, method, ...(method === "HEAD" ? missingHead : missing) })
      }
    }
    expect(seen).toEqual(expected)
  })

  test("設定に access.mcp が無くても、Access の JWT が無い要求とサービストークンは、/mcp でも今までどおり 403", async () => {
    for (const method of ["GET", "POST", "DELETE"]) {
      expect({ method, ...(await send(ORIGIN, "/mcp", bare(method), base)) }).toEqual({ method, status: 403, text: "forbidden: no access token" })
      expect({ method, ...(await send(ORIGIN, "/mcp", bare(method, tokens.service), base)) }).toEqual({ method, status: 403, text: "forbidden: service token is limited to deploy checks and /api/" })
      expect({ method, ...(await send(ORIGIN, "/mcp", bare(method, tokens.agent), base)) }).toEqual({ method, status: 403, text: "forbidden: invalid access token" })
    }
  })

  test("設定に access.mcp があれば、/mcp の呼び手だけが通り、GET と DELETE は 405、別の Origin は 403", async () => {
    const withMcp = { ...base, CF_ACCESS_MCP_AUD: MCP_AUD }
    const callers = [
      ["/mcp の aud の JWT", ORIGIN, tokens.agent, withMcp],
      ["DEV_NO_AUTH", LOCAL, {}, { ...withMcp, DEV_NO_AUTH: "1" }],
    ] as [string, string, Record<string, string>, Record<string, unknown>][]
    for (const [who, origin, token, vars] of callers) {
      for (const method of ["GET", "DELETE"]) expect({ who, method, ...(await send(origin, "/mcp", bare(method, token), vars)) }).toEqual({ who, method, status: 405, text: "Method not allowed." })
      const listed = await send(origin, "/mcp", listTools(token), vars)
      expect({ who, status: listed.status }).toEqual({ who, status: 200 })
      expect(JSON.parse(listed.text).result.tools.length).toBeGreaterThan(0)
      expect({ who, ...(await send(origin, "/mcp", listTools({ ...token, origin: "https://evil.example.com" }), vars)) }).toEqual({ who, status: 403, text: "forbidden: origin" })
    }
    for (const method of ["GET", "POST", "DELETE"]) {
      expect({ method, ...(await send(ORIGIN, "/mcp", bare(method, tokens.person), withMcp)) }).toEqual({ method, status: 403, text: "forbidden: invalid access token" })
      expect({ method, ...(await send(ORIGIN, "/mcp", bare(method), withMcp)) }).toEqual({ method, status: 403, text: "forbidden: no access token" })
    }
  })

  test("404 にするのは path がちょうど /mcp のときだけで、書き方を変えた path は人の書き込みの決まりで判定する", async () => {
    for (const [who, origin, token, vars] of people())
      for (const path of ["/mcp/", "/%6dcp", "/MCP"])
        expect({ who, path, ...(await send(origin, path, listTools(token), vars)) }).toEqual({ who, path, status: 403, text: "forbidden: writes need content-type: application/x-www-form-urlencoded" })
  })
})
