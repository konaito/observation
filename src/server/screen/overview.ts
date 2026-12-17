// /overview が読む値（docs/design/phase-6-dashboard.md の3.2、11章、付録A-6）
import { RECENT_EXECUTIONS } from "../../core/hooks/store"
import type { ErrorCode, ExecutionStatus } from "../../core/hooks/types"
import { awaitingJudgment } from "../../core/judgment"
import { pollJobName } from "../../core/poll"
import type { Executor } from "../../core/types"
import { sourcesIn } from "../../sources/kinds"
import { isWebhookSource } from "../../sources/registry"
import { WATCH_SOURCE, type WatchSpec } from "../../sources/watch/adapter"
import { readAi, type AiEnv, type AiView } from "./ai"
import { together } from "./hooks"
import { heldPending, unbuiltPending } from "./words"

/** これより前に動いたきりなら、Cron が動いていない */
export const TICK_LATE_MS = 5 * 60_000
export const RECENT_FAILURES = 10

export const tickLate = (tickAt: number | null, now: number): boolean => tickAt === null || now - tickAt > TICK_LATE_MS

export type StoppedHook = { id: string; name: string; reason: string; stoppedAt: number | null }
export type SourceJob = { name: string; state: "stopped" | "failing"; failures: number; lastError: string | null; reason: string | null; at: number }
export type StatusCount = { status: ExecutionStatus; approval: "pending" | null; judging: boolean; held: boolean; unbuilt: boolean; count: number }
export type RecentFailure = { id: string; hookId: string; name: string | null; status: ExecutionStatus; errorCode: ErrorCode | null; responseStatus: number | null; createdAt: number }

export type Overview = { tickAt: number | null; hooks: StoppedHook[]; sources: SourceJob[]; counts: StatusCount[]; failures: RecentFailure[]; ai: AiView | null }
export type OverviewEnv = AiEnv & { SOURCES?: string; WATCHES?: string }

/** 名前の作り方は GET /api/sources と同じ。設定から外した Source の行は数えない */
export function sourceJobs(env: { SOURCES?: string; WATCHES?: string }): Map<string, string> {
  const watches: WatchSpec[] = env.WATCHES ? JSON.parse(env.WATCHES) : []
  return new Map([
    ...sourcesIn(env).flatMap((source) => (isWebhookSource(source) ? [] : [[pollJobName({ name: source.id }), source.id] as const])),
    ...watches.map((watch) => [pollJobName({ name: `${WATCH_SOURCE}:${watch.id}` }), `${WATCH_SOURCE}:${watch.id}`] as const),
  ])
}

// 人が止めた Hook は stopped_reason が null なので出さない
const STOPPED_HOOKS = `SELECT h.id, json_extract(v.definition, '$.name') AS name, h.stopped_reason AS reason, h.stopped_at AS stoppedAt
FROM hooks h JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version
WHERE h.enabled = 0 AND h.stopped_reason IS NOT NULL ORDER BY h.stopped_at DESC, h.id`

const JOBS = "SELECT name, failures, last_error AS lastError, stopped_reason AS reason, stopped_at AS stoppedAt, updated_at AS updatedAt FROM jobs WHERE name IN (SELECT value FROM json_each(?))"

const RECENT = `rowid > (SELECT max(rowid) FROM executions) - ${RECENT_EXECUTIONS}`

const COUNTS = `SELECT status, status = 'waiting' AND approval IS 'pending' AS asking, ${awaitingJudgment()} AS judging, ${heldPending()} AS held, ${unbuiltPending()} AS unbuilt, count(*) AS n FROM executions WHERE ${RECENT} GROUP BY status, asking, judging, held, unbuilt`

const FAILURES = `SELECT e.id, e.hook_id AS hookId, json_extract(v.definition, '$.name') AS name, e.status, e.error_code AS errorCode, e.response_status AS responseStatus, e.created_at AS createdAt
FROM executions e LEFT JOIN hook_versions v ON v.hook_id = e.hook_id AND v.version = e.hook_version
WHERE e.${RECENT} AND e.status IN ('failed', 'expired') ORDER BY e.created_at DESC, e.rowid DESC LIMIT ${RECENT_FAILURES}`

type JobRow = { name: string; failures: number; lastError: string | null; reason: string | null; stoppedAt: number | null; updatedAt: number }

export async function readOverview(exec: Executor, env: OverviewEnv, now: number): Promise<Overview> {
  const x = together(exec)
  const names = sourceJobs(env)
  const [[hooks, jobs, counts, failures], ai] = await Promise.all([
    x.batch([
      { sql: STOPPED_HOOKS, params: [] },
      { sql: JOBS, params: [JSON.stringify(["tick", ...names.keys()])] },
      { sql: COUNTS, params: [] },
      { sql: FAILURES, params: [] },
    ]),
    readAi(x, env, now),
  ])
  const rows = jobs.rows as JobRow[]
  const sources = rows.flatMap((job): SourceJob[] => {
    const name = names.get(job.name)
    if (name === undefined) return []
    if (job.stoppedAt !== null) return [{ name, state: "stopped", failures: job.failures, lastError: job.lastError, reason: job.reason, at: job.stoppedAt }]
    return job.failures > 0 ? [{ name, state: "failing", failures: job.failures, lastError: job.lastError, reason: null, at: job.updatedAt }] : []
  })
  return {
    tickAt: rows.find((job) => job.name === "tick")?.updatedAt ?? null,
    hooks: hooks.rows as StoppedHook[],
    sources: sources.sort((a, b) => (a.state === b.state ? a.name.localeCompare(b.name) : a.state === "stopped" ? -1 : 1)),
    counts: (counts.rows as { status: ExecutionStatus; asking: number; judging: number; held: number; unbuilt: number; n: number }[]).map(({ status, asking, judging, held, unbuilt, n }) => ({ status, approval: asking === 1 ? "pending" : null, judging: judging === 1, held: held === 1, unbuilt: unbuilt === 1, count: n })),
    failures: failures.rows as RecentFailure[],
    ai,
  }
}
