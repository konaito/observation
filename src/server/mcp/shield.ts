// 実行と介入を MCP に返す前に、AI に渡さない source の値を落とす（docs/design/phase-5-ai.md の7.4の表と9.3）
import { exposeScope, type AiBoundaries } from "../../core/boundary"
import { sourceOfResourceId } from "../../core/ids"
import { knownCause, type ReadDeps } from "../../core/read"
import type { Executor, Json } from "../../core/types"

type View = Record<string, unknown>
export type Shielded = View & { withheld: string[]; untrusted: string[] }

/**
 * AI に値を返さない実行の id。きっかけの Event から元の Event までのどれかの、source か指す Resource の source に決まりが無いか、消えて元が分からなければ隠す。
 * 判定は read.ts の knownCause だけで行い、その実行から生まれた Event を返すかと同じ答えにする
 */
export async function hiddenExecutions(exec: Executor, read: ReadDeps, executionIds: string[]): Promise<Set<string>> {
  const ids = [...new Set(executionIds)]
  if (ids.length === 0) return new Set()
  // D1 は1つの文に100個までしか値を束ねられない。一覧の limit は200まである
  const conditions = [{ sql: "e.id IN (SELECT value FROM json_each(?))", params: [JSON.stringify(ids)] }, ...knownCause(read, "e.id")]
  const [result] = await exec.batch([{ sql: `SELECT e.id AS id FROM executions e WHERE ${conditions.map((c) => `(${c.sql})`).join(" AND ")}`, params: conditions.flatMap((c) => c.params) }])
  const shown = new Set(result.rows.map((row) => row.id))
  return new Set(ids.filter((id) => !shown.has(id)))
}

const present = (value: unknown) => value !== null && value !== undefined

const keysWith = (view: View, keys: readonly string[]) => keys.filter((key) => present(view[key]))

// RFC 6901 の JSON Pointer を、withheld と同じ . の path にする
const pointerPath = (pointer: string) =>
  pointer
    .split("/")
    .slice(1)
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"))

function requestUntrusted(request: unknown, at: string): string[] {
  const pointers = (request as { untrusted?: unknown } | null)?.untrusted
  if (!Array.isArray(pointers)) return []
  return pointers.filter((p): p is string => typeof p === "string").map((p) => [at, "body", ...pointerPath(p)].join("."))
}

function keepOnly(view: View, kept: readonly string[], at: string): { kept: View; withheld: string[] } {
  const withheld = Object.keys(view).filter((key) => !kept.includes(key) && present(view[key]))
  return { kept: Object.fromEntries(Object.entries(view).filter(([key]) => kept.includes(key))), withheld: withheld.map((key) => `${at}.${key}`) }
}

// 隠す実行で返す値。id、状態、時刻、error_code と、数だけを返す。ほかの値は、ここに無ければ返さない
const HIDDEN_EXECUTION_KEYS = [
  "id",
  "hookId",
  "hookVersion",
  "hookName",
  "eventId",
  "depth",
  "status",
  "attempts",
  "maxAttempts",
  "dueAt",
  "expiresAt",
  "responseStatus",
  "errorCode",
  "createdAt",
  "updatedAt",
  "startedAt",
  "finishedAt",
  "approval",
  "runState",
  "nextCheckAt",
  "runFinishedAt",
  "judgment",
] as const
// 問いと fields は Hook の定義にあり、get_hook でも読める
const HIDDEN_JUDGMENT_KEYS = ["outcome", "question", "fields", "model", "attempts", "costUsd", "decidedAt"] as const
// 宛先の応答と Phase 3 の結果は、宛先の向こうの人か AI が書いた文である
const UNTRUSTED_EXECUTION_KEYS = ["responseExcerpt", "runId", "runUrl", "artifactUrls", "runError", "checkError", "runErrorCode"] as const

// 入れ物ごと未信頼の source では、印が resource.data に付く
const RESOURCE_PATHS = { title: ["resource.title"], url: ["resource.url"], repo: ["resource.data", "resource.data.repo"] } as const

/** 値のある題、URL、repo のうち、source の決まりで未信頼のもの */
function untrustedIn(resource: { source: string; title: string | null; url: string | null; repo?: string | null } | null, boundaries: AiBoundaries): string[] {
  if (resource === null) return []
  const { source, title, url, repo = null } = resource
  const { untrusted } = exposeScope({ event: { source }, resource: { source, title, url, data: { repo } } as Record<string, Json> }, boundaries)
  const values = { title, url, repo }
  return (["title", "url", "repo"] as const).filter((key) => present(values[key]) && RESOURCE_PATHS[key].some((path) => untrusted.includes(path)))
}

export function shieldExecution({ untrusted: _ownMarks, ...view }: View, hidden: boolean, boundaries: AiBoundaries): Shielded {
  const at = "execution"
  const judgment = view.judgment as View | null | undefined
  if (hidden) {
    const { kept, withheld } = keepOnly(view, HIDDEN_EXECUTION_KEYS, at)
    if (!judgment) return { ...kept, withheld, untrusted: [] }
    const inner = keepOnly(judgment, HIDDEN_JUDGMENT_KEYS, `${at}.judgment`)
    return { ...kept, judgment: inner.kept, withheld: [...withheld, ...inner.withheld], untrusted: [] }
  }
  const resource = view.resource as { id: string; title: string | null; url: string | null; repo: string | null } | null
  const untrusted = [
    ...keysWith(view, UNTRUSTED_EXECUTION_KEYS).map((key) => `${at}.${key}`),
    ...untrustedIn(resource && { ...resource, source: sourceOfResourceId(resource.id) ?? resource.id }, boundaries).map((key) => `${at}.resource.${key}`),
    ...requestUntrusted(view.request, `${at}.request`),
    ...(judgment && present(judgment.reason) ? [`${at}.judgment.reason`] : []),
    ...(judgment && present(judgment.input) ? [`${at}.judgment.input.data`] : []),
  ]
  return { ...view, withheld: [], untrusted }
}

const HIDDEN_INTERVENTION_KEYS = ["id", "kind", "status", "title", "executionId", "hook", "runState", "createdAt", "expiresAt", "decision", "respondedBy", "respondedAt"] as const
const UNTRUSTED_INTERVENTION_KEYS = ["question", "runId", "sessionUrl", "artifactUrls"] as const

/** 題は Hook の名前と Resource の題をつないだもの。隠す介入では Hook の名前だけにする */
export function shieldIntervention(view: View, hidden: boolean, boundaries: AiBoundaries): Shielded {
  const at = "intervention"
  const hook = view.hook as { name?: unknown } | undefined
  if (hidden) {
    const { kept, withheld } = keepOnly(view, HIDDEN_INTERVENTION_KEYS, at)
    return { ...kept, title: typeof hook?.name === "string" ? hook.name : null, withheld, untrusted: [] }
  }
  const resource = view.resource as { source: string; title: string | null; url: string | null } | null
  const marked = untrustedIn(resource, boundaries)
  const untrusted = [
    ...keysWith(view, UNTRUSTED_INTERVENTION_KEYS).map((key) => `${at}.${key}`),
    ...requestUntrusted(view.request, `${at}.request`),
    ...marked.map((key) => `${at}.resource.${key}`),
    ...(marked.includes("title") ? [`${at}.title`] : []),
  ]
  return { ...view, withheld: [], untrusted }
}
