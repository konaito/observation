// /executions と /executions/:id が読む値（docs/design/phase-6-dashboard.md の3.2、11章、付録A-3、A-4）
import { readExecution, readExecutions, RECENT_EXECUTIONS, type Execution, type ExecutionSummary } from "../../core/hooks/store"
import type { ExecutionStatus, PreparedRequest, RunState, Targets } from "../../core/hooks/types"
import type { InterventionKind, InterventionStatus } from "../../core/interventions"
import type { Executor, Statement } from "../../core/types"
import type { Problem } from "../hook-api"

export const PAGE = 50

const STATUS_KEYS = { waiting: 0, pending: 0, sending: 0, sent: 0, failed: 0, skipped: 0, cancelled: 0, expired: 0 } satisfies Record<ExecutionStatus, 0>
const RUN_STATE_KEYS = { queued: 0, running: 0, needs_input: 0, succeeded: 0, failed: 0, cancelled: 0, unknown: 0 } satisfies Record<RunState, 0>
export const STATUSES = Object.keys(STATUS_KEYS) as ExecutionStatus[]
export const RUN_STATES = Object.keys(RUN_STATE_KEYS) as RunState[]

export type ListQuery = { hook?: string; status?: string; runState?: string; before?: string }
export type ListFilter = { hookId?: string; status?: ExecutionStatus; runState?: RunState; before?: string }

/** 絞り込みの選択肢の「すべて」は空の値で届くので、無いのと同じに読む。ほかは GET /api/executions と同じ検査 */
export function filterOf(query: ListQuery): { filter: ListFilter; problems: Problem[] } {
  const given = (value: string | undefined) => (value === "" ? undefined : value)
  const [hook, status, runState, before] = [given(query.hook), given(query.status), given(query.runState), given(query.before)]
  const problems: Problem[] = []
  const knownStatus = STATUSES.find((s) => s === status)
  if (status !== undefined && !knownStatus) problems.push({ path: "status", message: `${STATUSES.join("、")} のどれかにする` })
  const knownRunState = RUN_STATES.find((s) => s === runState)
  if (runState !== undefined && !knownRunState) problems.push({ path: "runState", message: `${RUN_STATES.join("、")} のどれかにする` })
  return { filter: { hookId: hook, status: knownStatus, runState: knownRunState, before }, problems }
}

export const listPath = (filter: ListFilter, before?: string): string => {
  const query = new URLSearchParams()
  if (filter.hookId !== undefined) query.set("hook", filter.hookId)
  if (filter.status !== undefined) query.set("status", filter.status)
  if (filter.runState !== undefined) query.set("runState", filter.runState)
  if (before !== undefined) query.set("before", before)
  const text = query.toString()
  return text === "" ? "/executions" : `/executions?${text}`
}

export type HookName = { id: string; name: string; enabled: boolean }

const HOOK_NAMES: Statement = {
  sql: "SELECT h.id, json_extract(v.definition, '$.name') AS name, h.enabled FROM hooks h JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version ORDER BY h.created_at, h.id",
  params: [],
}

/**
 * 状態で絞った窓の、いちばん古い行と、それより古い行があるか。窓の作りは readExecutions と同じで、
 * 当たりが PAGE 件に足りないときは、ここから続きを読む（付録A-3。窓の中に当たりが無くても続きがある）
 */
function edgeOf({ hookId, before }: ListFilter): Statement {
  if (hookId === undefined) {
    const top = before === undefined ? "(SELECT max(rowid) FROM executions) + 1" : "(SELECT rowid FROM executions WHERE id = ?)"
    return {
      sql: `SELECT w.id, EXISTS (SELECT 1 FROM executions o WHERE o.rowid < w.rowid) AS older FROM executions w WHERE w.rowid >= ${top} - ? AND w.rowid < ${top} ORDER BY w.rowid LIMIT 1`,
      params: before === undefined ? [RECENT_EXECUTIONS] : [before, RECENT_EXECUTIONS, before],
    }
  }
  const older = before === undefined ? "" : " AND (created_at, rowid) < (SELECT created_at, rowid FROM executions WHERE id = ?)"
  return {
    sql: `SELECT id FROM executions WHERE hook_id = ?${older} ORDER BY created_at DESC, rowid DESC LIMIT 2 OFFSET ?`,
    params: [hookId, ...(before === undefined ? [] : [before]), RECENT_EXECUTIONS - 1],
  }
}

function olderFrom(filter: ListFilter, rows: Record<string, unknown>[]): string | null {
  const [edge] = rows as { id: string; older?: number }[]
  if (filter.hookId === undefined) return edge?.older === 1 ? edge.id : null
  return rows.length === 2 ? edge.id : null
}

export type ExecutionList = { executions: ExecutionSummary[]; hooks: HookName[]; older: string | null }

/** older は「もっと古い実行」の before。無ければ、それより古い実行は無い */
export async function readExecutionList(exec: Executor, filter: ListFilter): Promise<ExecutionList> {
  const narrowed = filter.status !== undefined || filter.runState !== undefined
  const [rows, [hooks, edge]] = await Promise.all([readExecutions(exec, { ...filter, limit: PAGE + 1 }), exec.batch([HOOK_NAMES, ...(narrowed ? [edgeOf(filter)] : [])])])
  const executions = rows.slice(0, PAGE)
  const older = rows.length > PAGE ? executions[PAGE - 1].id : narrowed ? olderFrom(filter, edge.rows) : null
  return {
    executions,
    hooks: (hooks.rows as { id: string; name: string; enabled: number }[]).map(({ id, name, enabled }) => ({ id, name, enabled: enabled === 1 })),
    older,
  }
}

export type CauseEvent = { id: number; source: string; type: string; receivedAt: number; resource: { id: string; source: string; title: string | null } | null }
export type WrittenEvent = { id: number; source: string; type: string; receivedAt: number }
export type ExecutionIntervention = { id: string; kind: InterventionKind; status: InterventionStatus; decision: string | null; respondedBy: string | null; respondedAt: number | null }
export type RanHook = { name: string | null; exists: boolean; enabled: boolean; currentVersion: number | null; asksApproval: boolean }

export type ExecutionPage = {
  execution: Execution
  request: PreparedRequest | null
  hook: RanHook
  event: CauseEvent | null
  written: WrittenEvent[]
  interventions: ExecutionIntervention[]
}

// 承認の要る Hook は、要求を作った版といまの版のどちらかで決まる（src/core/hooks/store.ts の retryExecution と同じ）
const RAN_HOOK = `SELECT json_extract(v.definition, '$.name') AS name, h.id IS NOT NULL AS hookExists, coalesce(h.enabled, 0) AS enabled, h.version AS currentVersion,
  coalesce(json_extract(v.definition, '$.policy.approval') = 1, 0) OR coalesce((SELECT json_extract(c.definition, '$.policy.approval') = 1 FROM hook_versions c WHERE c.hook_id = v.hook_id AND c.version = h.version), 0) AS asksApproval
FROM hook_versions v LEFT JOIN hooks h ON h.id = v.hook_id WHERE v.hook_id = ? AND v.version = ?`

const CAUSE_EVENT = `SELECT o.id, o.source, o.type, o.received_at AS receivedAt, r.id AS resourceId, r.source AS resourceSource, r.title AS resourceTitle
FROM observation_events o LEFT JOIN resources r ON r.id = o.resource_id WHERE o.id = ?`

const WRITTEN = "SELECT id, source, type, received_at AS receivedAt FROM observation_events WHERE cause_execution_id = ?1 ORDER BY id LIMIT 20"

const INTERVENTIONS = `SELECT id, kind, status, decision, responded_by AS respondedBy, responded_at AS respondedAt FROM interventions
WHERE id IN (?1 || ':approval', ?1 || ':review', ?1 || ':question') ORDER BY created_at, id`

export async function readExecutionPage(exec: Executor, id: string): Promise<ExecutionPage | null> {
  const execution = await readExecution(exec, id)
  if (!execution) return null
  const [hook, event, written, interventions] = await exec.batch([
    { sql: RAN_HOOK, params: [execution.hookId, execution.hookVersion] },
    { sql: CAUSE_EVENT, params: [execution.eventId] },
    { sql: WRITTEN, params: [id] },
    { sql: INTERVENTIONS, params: [id] },
  ])
  const ran = hook.rows[0] as { name: string | null; hookExists: number; enabled: number; currentVersion: number | null; asksApproval: number } | undefined
  const cause = event.rows[0] as { id: number; source: string; type: string; receivedAt: number; resourceId: string | null; resourceSource: string | null; resourceTitle: string | null } | undefined
  return {
    execution,
    request: execution.request === null ? null : (JSON.parse(execution.request) as PreparedRequest),
    hook: {
      name: ran?.name ?? null,
      exists: ran?.hookExists === 1,
      enabled: ran?.enabled === 1,
      currentVersion: ran?.currentVersion ?? null,
      asksApproval: ran?.asksApproval === 1,
    },
    event: cause
      ? {
          id: cause.id,
          source: cause.source,
          type: cause.type,
          receivedAt: cause.receivedAt,
          resource: cause.resourceId === null ? null : { id: cause.resourceId, source: cause.resourceSource ?? cause.source, title: cause.resourceTitle },
        }
      : null,
    written: written.rows as WrittenEvent[],
    interventions: interventions.rows as ExecutionIntervention[],
  }
}

const RETRYABLE: readonly ExecutionStatus[] = ["failed", "cancelled", "expired"]

export type Retry = { can: true; target: string; backToApproval: boolean } | { can: false; reason: string }

/** やり直しの節。null なら、この状態ではやり直しの節を出さない。断る条件は retryExecution と同じ */
export function retryOf({ execution, request, hook }: ExecutionPage, targets: Targets): Retry | null {
  if (!RETRYABLE.includes(execution.status)) return null
  if (!hook.exists) return { can: false, reason: "Hookが消されているので、やり直せない" }
  if (!hook.enabled) return { can: false, reason: "Hookが止まっているので、やり直せない。Hookを有効にしてから押す" }
  if (execution.approval === "rejected") return { can: false, reason: "人が断った実行は、やり直せない" }
  if (request === null) return { can: false, reason: "送る要求が無いので、やり直せない。Hookの画面の「1回送る」で、同じEventから作り直す" }
  const asks = targets[request.target]?.approval === true || hook.asksApproval
  return { can: true, target: request.target, backToApproval: asks && execution.approval !== "approved" }
}
