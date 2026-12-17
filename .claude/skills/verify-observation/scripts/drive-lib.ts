// hooks-drive.ts のような *-drive.ts が使う道具。webhook、API、tick を送り、起きたことを読んで facts.json に書く。良し悪しは *-check.ts が決める。
// 引数: <証拠の dir> <版の dir> <開発サーバーの URL か -> <場面>
import { Database } from "bun:sqlite"
import { createHmac } from "node:crypto"
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename } from "node:path"
import { Glob } from "bun"

export const [out, app, base, scene, ...rest] = process.argv.slice(2)
if (!out || !app || !base || !scene) {
  console.error(`usage: bun ${basename(process.argv[1])} <証拠の dir> <版の dir> <開発サーバーの URL か -> <場面>`)
  process.exit(2)
}

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR
export const WEBHOOK_SECRET = "local-test-secret"
export const ACTIVE = "status IN ('waiting', 'pending', 'sending')"

export type Row = Record<string, any>
export type Facts = Record<string, any>
export type Call = { at: number; method: string; path: string; headers: Record<string, string>; raw: string }

const factsFile = `${out}/facts.json`
export const facts: Facts = existsSync(factsFile) ? JSON.parse(readFileSync(factsFile, "utf8")) : { ticks: [] }
export const save = () => writeFileSync(factsFile, JSON.stringify(facts, null, 1))

let opened: Database | undefined
export function db(): Database {
  if (opened) return opened
  const files = [...new Glob(".void/v3/d1/**/*.sqlite").scanSync({ cwd: app, dot: true })].filter((f) => !f.endsWith("metadata.sqlite"))
  if (files.length !== 1) throw new Error(`手元の D1 が1つでない: ${files.join(", ")}`)
  opened = new Database(`${app}/${files[0]}`)
  opened.exec("PRAGMA busy_timeout = 5000")
  return opened
}
export const rows = (sql: string, ...params: (string | number | null)[]): Row[] => db().query(sql).all(...params) as Row[]
export const one = (sql: string, ...params: (string | number | null)[]): Row => rows(sql, ...params)[0] ?? {}
export const run = (sql: string, ...params: (string | number | null)[]): void => void db().prepare(sql).run(...params)

export const callsOf = (file: string, path: string): Call[] =>
  readFileSync(`${out}/${file}.jsonl`, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Call)
    .filter((c) => c.path === path || c.path.startsWith(`${path}/`))

export const executions = (hookId: string) =>
  rows(
    "SELECT id, event_id, hook_version, depth, status, attempts, due_at, expires_at, lease_until, request, response_status, response_excerpt, error_code, created_at, updated_at, started_at, finished_at FROM executions WHERE hook_id = ? ORDER BY event_id, id",
    hookId,
  )
export const statuses = (hookId: string) => executions(hookId).map((e) => `${e.status}${e.error_code ? `/${e.error_code}` : ""}`)
export const hookRow = (id: string) => one("SELECT * FROM hooks WHERE id = ?", id)

export async function until(what: string, ready: () => boolean, ms = 20_000): Promise<void> {
  for (const end = Date.now() + ms; !ready(); await Bun.sleep(50)) if (Date.now() > end) throw new Error(`${ms / 1000} 秒待っても ${what}にならない`)
}

export async function tick(): Promise<void> {
  const token = readFileSync(`${app}/.void/dev-trigger-token`, "utf8").trim()
  const at = Date.now()
  const res = await fetch(`${base}/__void/scheduled`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-void-dev-trigger": token },
    body: JSON.stringify({ cron: "* * * * *", scheduledTime: at }),
  })
  facts.ticks.push({ scene, status: res.status, body: await res.text(), lateness: one("SELECT updated_at AS at FROM jobs WHERE name = 'tick'").at - at })
}
export async function ticks(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await tick()
}
/** 送る時刻の来た行が無くなるまで tick を呼ぶ */
export async function settle(...hookIds: string[]): Promise<void> {
  const due = () => hookIds.some((id) => rows(`SELECT 1 FROM executions WHERE ${ACTIVE} AND hook_id = ? AND due_at <= ?`, id, Date.now()).length > 0)
  await tick()
  for (let i = 0; i < 15 && due(); i++) await tick()
}

export type Answer = { status: number; body: any }
export async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const raw = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body)
  const res = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: raw })
  const text = await res.text()
  appendFileSync(`${out}/api.jsonl`, `${JSON.stringify({ scene, method, path, sent: raw?.slice(0, 4000), status: res.status, answer: text })}\n`)
  try {
    return { status: res.status, body: JSON.parse(text) }
  } catch {
    return { status: res.status, body: text }
  }
}
export async function must(method: string, path: string, body?: unknown): Promise<any> {
  const res = await api(method, path, body)
  if (res.status !== 200 && res.status !== 201) throw new Error(`${method} ${path} が ${res.status}: ${JSON.stringify(res.body)}`)
  return res.body
}
export const addHook = async (definition: unknown, enabled = true): Promise<Row> => (await must("POST", "/api/hooks", { definition, enabled })).hook
export const patch = async (id: string, change: Row): Promise<Row> => (await must("PATCH", `/api/hooks/${id}`, { version: hookRow(id).version, ...change })).hook
/** 偽の Access（fake-access.ts、住所は ACCESS_AT）が署名した JWT の header。claims が null なら付けない。aud は、別のアプリの JWT にするとき */
export async function accessHeaders(claims: Row | null, aud?: string): Promise<Record<string, string>> {
  return claims ? { "cf-access-jwt-assertion": await (await fetch(`${process.env.ACCESS_AT}/sign${aud ? `?aud=${aud}` : ""}`, { method: "POST", body: JSON.stringify(claims) })).text() } : {}
}
export const person = (email: string) => ({ email })
export const token = (clientId: string) => ({ common_name: clientId })
export const refusal = ({ status, body }: Answer) => ({ status, details: Array.isArray(body?.details) ? body.details.length : null, error: typeof body?.error })

/** 後の場面の tick で動かないよう、場面で作った Hook を止める */
export function retire(...hookIds: string[]): void {
  for (const id of hookIds) {
    run("UPDATE hooks SET enabled = 0 WHERE id = ?", id)
    run(`UPDATE executions SET status = 'cancelled' WHERE ${ACTIVE} AND hook_id = ?`, id)
  }
}

/** 状態を読む時刻を、いまにする。1分から60分の間隔を待たない */
export const checkNow = (hookId: string) => run("UPDATE executions SET check_at = ? WHERE hook_id = ? AND status = 'sent' AND check_at IS NOT NULL", Date.now(), hookId)
export const unread = (hookId: string) => rows("SELECT 1 FROM executions WHERE hook_id = ? AND status = 'sent' AND check_at IS NOT NULL", hookId).length
/** 後の場面で状態を読む枠を使わないよう、場面で作った Hook の読む時刻も消す */
export function clear(...hookIds: string[]): void {
  retire(...hookIds)
  for (const id of hookIds) run("UPDATE executions SET check_at = NULL WHERE hook_id = ?", id)
}

let numbers = facts.numbers ?? 100
export type Issue = { repo: string; action?: string; number?: number; title?: string; state?: string; label?: string; sender?: string; assignees?: string[]; pull?: boolean; delivery?: string; url?: string }
export async function webhook(issue: Issue): Promise<{ delivery: string; number: number; eventId: number | null; answer: any }> {
  const number = issue.number ?? ++numbers
  facts.numbers = numbers
  const delivery = issue.delivery ?? `${scene.replace(":", "-")}-${number}-${issue.action ?? "opened"}-${issue.label ?? "none"}`
  const labels = issue.label ? [{ name: issue.label }] : []
  const body = JSON.stringify({
    action: issue.action ?? "opened",
    installation: { id: 1 },
    repository: { full_name: issue.repo, owner: { login: "example" } },
    sender: { login: issue.sender ?? "example" },
    ...(issue.label && { label: { name: issue.label } }),
    issue: {
      number,
      title: issue.title ?? `題 ${number}`,
      state: issue.state ?? "open",
      updated_at: new Date().toISOString(),
      created_at: "2026-12-01T00:00:00Z",
      html_url: issue.url ?? `https://github.com/${issue.repo}/issues/${number}`,
      user: { login: "example" },
      labels,
      assignees: (issue.assignees ?? []).map((login) => ({ login })),
      ...(issue.pull && { pull_request: { url: `https://api.github.com/repos/${issue.repo}/pulls/${number}` } }),
    },
  })
  const res = await fetch(`${base}/webhook/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "issues",
      "x-github-delivery": delivery,
      "x-hub-signature-256": `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex")}`,
    },
    body,
  })
  const answer = await res.json()
  appendFileSync(`${out}/webhook.jsonl`, `${JSON.stringify({ scene, delivery, status: res.status, answer })}\n`)
  if (res.status !== 200) throw new Error(`webhook ${delivery} が ${res.status}: ${JSON.stringify(answer)}`)
  return { delivery, number, eventId: one("SELECT id FROM observation_events WHERE source = 'github' AND dedup_key = ?", delivery).id ?? null, answer }
}

/** 証拠のファイルに、署名つきの JWT が残っていないか */
const jwtsIn = () => readdirSync(out, { withFileTypes: true }).filter((file) => file.isFile() && /eyJ[\w-]+\.eyJ[\w-]+\.[\w-]{20,}/.test(readFileSync(`${out}/${file.name}`, "latin1"))).map((file) => file.name)

/** 全部の場面が終わり、サーバーを止めた後に、残った物を見る */
export function finish(secrets: string[]): void {
  const tables = rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").map((r) => r.name as string)
  const leaks = tables.filter((table) => rows(`SELECT * FROM "${table}"`).some((row) => secrets.some((s) => JSON.stringify(row).includes(s))))
  const text = (file: string) => (existsSync(`${out}/${file}`) ? readFileSync(`${out}/${file}`, "utf8") : "")
  const devLog = text("dev.log")
  facts.end = {
    tables: tables.length,
    leaks: [...leaks, ...["api.jsonl", "webhook.jsonl", "screen.jsonl", "dev.log"].filter((file) => secrets.some((s) => text(file).includes(s)))],
    delivered: secrets.map((s) => text("dest.jsonl").includes(s)),
    jwts: jwtsIn(),
    stageErrors: devLog.split("\n").filter((line) => /^(?:tick |core |yonabe )\S+: /.test(line)),
    stopLines: devLog.split("\n").filter((line) => /^hook h_\w+ を止めた/.test(line)).length,
    integrity: one("PRAGMA integrity_check").integrity_check,
  }
  db().exec(`VACUUM INTO '${out}/d1.sqlite'`)
}

/** 場面を1つ流し、どこまで流れたかを facts に残す */
export async function play(scenes: Record<string, (f: Facts) => Promise<void> | void>): Promise<void> {
  const name = scene.split(":")[0]
  const f = (facts[name] ??= { errors: [], parts: [] })
  const part = scenes[scene]
  try {
    if (part) await part(f)
    f.parts.push(scene)
  } catch (error) {
    f.errors.push(`${scene}: ${error instanceof Error ? error.message : String(error)}`)
    console.error(`${scene}: ${error instanceof Error ? error.stack : String(error)}`)
  }
  console.log(`${scene}: ${f.errors.length === 0 ? "流した" : "途中で止まった"}`)
}

export function close(): never {
  save()
  opened?.close()
  process.exit(0)
}
