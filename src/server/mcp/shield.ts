// 実行と介入を MCP に返す前に、AI に渡さない source の値を落とす（docs/design/phase-5-ai.md の7.4の表と9.3）
import { exposeScope, isUnknownSource, type AiBoundaries } from "../../core/boundary"
import { knownCause, type ReadDeps } from "../../core/read"
import type { Executor, Json } from "../../core/types"

type View = Record<string, unknown>
export type Shielded = View & { withheld: string[]; untrusted: string[] }

type Origin = { id: string; causeKnown: number | null; resourceId: string | null; resourceSource: string | null }

/**
 * AI に値を返さない実行の id。きっかけの Event を元までさかのぼった source に決まりが無いか、消えて分からなければ隠す（read.ts の knownCause）。
 * きっかけの Event が指す Resource の source に決まりが無いときも隠す。宛先への要求は、その Resource の値を差し込んで組んでいることがある
 */
export async function hiddenExecutions(exec: Executor, read: ReadDeps, executionIds: string[]): Promise<Set<string>> {
  const ids = [...new Set(executionIds)]
  if (ids.length === 0) return new Set()
  const [known] = knownCause(read, "e.id")
  // D1 は1つの文に100個までしか値を束ねられない。一覧の limit は200まである
  const [result] = await exec.batch([
    {
      sql:
        `SELECT e.id AS id, (${known.sql}) AS causeKnown, o.resource_id AS resourceId, r.source AS resourceSource FROM executions e ` +
        "LEFT JOIN observation_events o ON o.id = e.event_id LEFT JOIN resources r ON r.id = o.resource_id WHERE e.id IN (SELECT value FROM json_each(?))",
      params: [...known.params, JSON.stringify(ids)],
    },
  ])
  const rows = new Map((result.rows as Origin[]).map((row) => [row.id, row]))
  const hidden = (row: Origin | undefined) => !row || !row.causeKnown || (row.resourceId !== null && isUnknownSource(read.boundaries, row.resourceSource ?? undefined))
  return new Set(ids.filter((id) => hidden(rows.get(id))))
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
const HIDDEN_JUDGMENT_KEYS = ["state", "outcome", "attempts", "model", "costNusd", "costUsd", "dueAt", "createdAt", "updatedAt", "finishedAt"] as const
// 宛先の応答と Phase 3 の結果は、宛先の向こうの人か AI が書いた文である
const UNTRUSTED_EXECUTION_KEYS = ["responseExcerpt", "runId", "runUrl", "artifactUrls", "runError", "checkError"] as const

export function shieldExecution(view: View, hidden: boolean): Shielded {
  const at = "execution"
  const judgment = view.judgment as View | null | undefined
  if (hidden) {
    const { kept, withheld } = keepOnly(view, HIDDEN_EXECUTION_KEYS, at)
    if (!judgment) return { ...kept, withheld, untrusted: [] }
    const inner = keepOnly(judgment, HIDDEN_JUDGMENT_KEYS, `${at}.judgment`)
    return { ...kept, judgment: inner.kept, withheld: [...withheld, ...inner.withheld], untrusted: [] }
  }
  const untrusted = [
    ...keysWith(view, UNTRUSTED_EXECUTION_KEYS).map((key) => `${at}.${key}`),
    ...requestUntrusted(view.request, `${at}.request`),
    ...(judgment && present(judgment.reason) ? [`${at}.judgment.reason`] : []),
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
  const marked = resource ? exposeScope({ event: { source: resource.source }, resource: { source: resource.source, title: resource.title, url: resource.url } as Record<string, Json> }, boundaries).untrusted : []
  const untrusted = [
    ...keysWith(view, UNTRUSTED_INTERVENTION_KEYS).map((key) => `${at}.${key}`),
    ...requestUntrusted(view.request, `${at}.request`),
    ...marked.filter((path) => present(readResource(resource, path))).map((path) => `${at}.${path}`),
    ...(marked.includes("resource.title") && present(resource?.title) ? [`${at}.title`] : []),
  ]
  return { ...view, withheld: [], untrusted }
}

const readResource = (resource: Record<string, unknown> | null, path: string) => (resource ? resource[path.slice("resource.".length)] : undefined)
