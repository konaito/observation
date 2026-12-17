// middleware/01.access.ts の判定のうち、純粋な関数（test/access.test.ts で確かめる）。設計は docs/design/phase-2-hooks.md の10.2。

/** /api/ の route が c.get("caller") で読む。id はメールか client id で、手元で確認を飛ばしたときは null。source は POST /api/events の Event に書く値で、名乗れないトークンは null */
export type Caller = PersonOrToken | Agent
type PersonOrToken = { kind: "person" | "token"; id: string | null; source: string | null }
/** /mcp の呼び手。email があっても person にしない。propose だけが、止めた Hook を作る道具を使える（docs/design/phase-5-ai.md の9.2と9.4） */
export type Agent = { kind: "agent"; id: string | null; source: null; role: "read" | "propose" }

declare module "void" {
  interface CloudContextVariables {
    caller: Caller
  }
}

export type AccessLists = { ACCESS_API_CLIENT_IDS?: string; ACCESS_HOOK_CLIENT_IDS?: string; ACCESS_EVENT_CLIENTS?: string }

export type AccessRequest = {
  method: string
  /** 届いた URL のまま。%68 のような書き方が残る */
  pathname: string
  /** Hono の router が route と合わせた path（c.req.path） */
  path: string
  contentType: string | undefined
  fetchSite: string | undefined
  /** Origin の header のまま */
  origin: string | undefined
  /** 届いた URL の origin（scheme、ホスト、ポート） */
  ownOrigin: string
}

export type Verdict = { ok: true; caller: Caller } | { ok: false; reason: string }

type Role = "api" | "hook" | "event"
type Rule = { path: string; read?: Role[]; write?: Role[]; post?: Role[] }

// サービストークンで呼べる /api/ の一覧。ここに無い path とメソッドは、どのトークンも断る。/api/ に口を足すときは、ここに1行足す。
// path の末尾の /* は、その path と下の全部に当たる。read は GET と HEAD（Hono は HEAD を GET の route に渡す）、write はそのほかの全部、post は POST だけ
const TOKEN_RULES: Rule[] = [
  { path: "/api/hooks/*", read: ["api", "hook"], write: ["hook"] },
  { path: "/api/executions/*", read: ["api", "hook"], write: ["hook"] },
  // write を書かないので、どのトークンも介入に答えられない（docs/design/phase-3-executions.md の6.2）
  { path: "/api/interventions/*", read: ["api", "hook"] },
  // Event を送るトークンは読めない（docs/design/phase-5-ai.md の8.5）
  { path: "/api/events", read: ["api", "hook"], post: ["event"] },
  { path: "/api/events/*", read: ["api", "hook"] },
  { path: "/api/resources/*", read: ["api", "hook"] },
  { path: "/api/relations", read: ["api", "hook"] },
  { path: "/api/ai", read: ["api", "hook"] },
  { path: "/api/sources", read: ["api", "hook"] },
]

// 権限を分ける前からある口。配ったトークンで動いている呼び出しを変えないよう、メソッドも書き方も問わず前と同じに扱う
const UNCHANGED = /^\/api\/+(?:items|links)\/*$/i

const isRead = (method: string) => method === "GET" || method === "HEAD"

const entries = (list: string | undefined) => (list ?? "").split(",").map((v) => v.trim())

// サービストークンの Access JWT は email を持たず、common_name に client id が入る（2026-12-12、本番で確かめた）。
// list は ACCESS_API_CLIENT_IDS（カンマ区切り）。
export function isApiClient(commonName: unknown, list: string | undefined): boolean {
  if (typeof commonName !== "string" || !commonName) return false
  return entries(list).includes(commonName)
}

function eventSource(clientId: string, list: string | undefined): string | null {
  const entry = entries(list).find((v) => v.startsWith(`${clientId}=`))
  return entry?.slice(clientId.length + 1) || null
}

function covers(rule: Rule, path: string): boolean {
  if (!rule.path.endsWith("/*")) return path === rule.path
  const base = rule.path.slice(0, -2)
  return path === base || path.startsWith(`${base}/`)
}

function rolesFor(method: string, path: string): Role[] {
  return TOKEN_RULES.filter((rule) => covers(rule, path)).flatMap((rule) =>
    isRead(method) ? (rule.read ?? []) : [...(rule.write ?? []), ...(method === "POST" ? (rule.post ?? []) : [])],
  )
}

function decodable(pathname: string): boolean {
  try {
    decodeURIComponent(pathname)
    return true
  } catch {
    return false
  }
}

// Source の id の形（lib/settings.ts）。届いた URL のままの pathname で見るので、%68 のように書き方を変えた path は当たらない
const SOURCE_WEBHOOK = /^\/webhook\/([a-z][a-z0-9-]{1,31})$/

/** POST /webhook/<id> の id。Access の外に出すのは、この id が sources にある Webhook の種類の実体のときだけ（docs/design/phase-4-sources.md の3.5） */
export function sourceWebhookId(method: string, pathname: string): string | null {
  if (method !== "POST") return null
  return SOURCE_WEBHOOK.exec(pathname)?.[1] ?? null
}

const mediaType = (contentType: string | undefined) => contentType?.split(";")[0].trim().toLowerCase()

// それぞれの受け口が自分の決まりで守る。/webhook/ は署名、/__void/ は Void の口で、手元の tick（POST /__void/scheduled）もここを通る
const OWN_GUARD = /^\/(?:webhook|__void)\//

// 画面のフォームは application/json を送れないので、/api/ の決まりを使えない。送り主を Sec-Fetch-Site か Origin で確かめる（docs/design/phase-6-dashboard.md の6.2）。
// Go の http.CrossOriginProtection と違い、Sec-Fetch-Site の none と、どちらの header も無い要求を断る。ここに書くのはブラウザの画面だけで、ほかの呼び手には /api/ がある
function screenWriteRefusal(r: AccessRequest): string | null {
  if (mediaType(r.contentType) !== "application/x-www-form-urlencoded") return "forbidden: writes need content-type: application/x-www-form-urlencoded"
  if (r.fetchSite !== undefined) return r.fetchSite === "same-origin" ? null : "forbidden: writes from another site"
  if (r.origin !== undefined) return r.origin === r.ownOrigin ? null : "forbidden: writes from another origin"
  return "forbidden: writes need sec-fetch-site or origin"
}

/** 人は Access のポリシーが通した時点で全部を読める。書き込みは、ログイン中のブラウザで開いた別のサイトから送られたものを断る */
export function authorizePerson(r: AccessRequest, email: string | null): Verdict {
  if (!isRead(r.method) && r.path.startsWith("/api/")) {
    if (!UNCHANGED.test(r.path)) {
      if (mediaType(r.contentType) !== "application/json") return { ok: false, reason: "forbidden: writes need content-type: application/json" }
      if (r.fetchSite !== undefined && r.fetchSite !== "same-origin" && r.fetchSite !== "none") return { ok: false, reason: "forbidden: writes from another site" }
    }
  } else if (!isRead(r.method) && !OWN_GUARD.test(r.path)) {
    const refusal = screenWriteRefusal(r)
    if (refusal !== null) return { ok: false, reason: refusal }
  }
  return { ok: true, caller: { kind: "person", id: email, source: "manual" } }
}

/** /mcp の Access のアプリだけが受ける path。router が合わせた path と、届いた URL のままの path の両方が一致したときだけ、/mcp の JWT を受ける */
export const MCP_PATH = "/mcp"

export const isMcpRequest = (r: Pick<AccessRequest, "pathname" | "path">) => r.pathname === MCP_PATH && r.path === MCP_PATH

/** /mcp の aud で通った呼び手。email があっても person にしない（docs/design/phase-5-ai.md の9.2） */
export function authorizeAgent(r: AccessRequest, claims: Record<string, unknown>, env: { ACCESS_MCP_PROPOSERS?: string }): Verdict {
  if (!isMcpRequest(r)) return { ok: false, reason: "forbidden: an MCP token is limited to /mcp" }
  const named = (value: unknown) => (typeof value === "string" && value ? value : null)
  const id = named(claims.email) ?? named(claims.common_name)
  const role = id !== null && entries(env.ACCESS_MCP_PROPOSERS).includes(id) ? "propose" : "read"
  return { ok: true, caller: { kind: "agent", id, source: null, role } }
}

export function authorizeToken(r: AccessRequest, clientId: unknown, lists: AccessLists): Verdict {
  const outside: Verdict = { ok: false, reason: "forbidden: service token is limited to deploy checks and /api/" }
  if (typeof clientId !== "string" || !clientId || !r.pathname.startsWith("/api/")) return outside

  const source = eventSource(clientId, lists.ACCESS_EVENT_CLIENTS)
  const pass: Verdict = { ok: true, caller: { kind: "token", id: clientId, source } }
  const has: Record<Role, boolean> = {
    api: isApiClient(clientId, lists.ACCESS_API_CLIENT_IDS),
    hook: isApiClient(clientId, lists.ACCESS_HOOK_CLIENT_IDS),
    event: source !== null,
  }
  if (UNCHANGED.test(r.path)) return has.api ? pass : outside
  if (decodable(r.pathname) && rolesFor(r.method, r.path).some((role) => has[role])) return pass
  return { ok: false, reason: "forbidden: service token is not allowed to use this method and path" }
}
