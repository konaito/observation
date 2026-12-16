// GET /api/sources の中身（docs/design/phase-4-sources.md の11章）。1回の batch で、jobs を主キーで引き、source ごとの最後の Event の時刻を索引で引く
import { pollJobName } from "../core/poll"
import { lastReceived, lastReceivedStatements } from "../core/store"
import type { Executor, Json } from "../core/types"
import { GITHUB_SOURCE } from "../sources/github/map"
import { KINDS, sourcesIn } from "../sources/kinds"
import { isWebhookSource, type SourceEnv } from "../sources/registry"
import { WATCH_SOURCE, type WatchSpec } from "../sources/watch/adapter"

export type SourcesEnv = SourceEnv & { WATCHES?: string; ACCESS_EVENT_CLIENTS?: string }

type JobRow = { name: string; next_at: number | null; failures: number; last_error: string | null; updated_at: number; stopped_reason: string | null; stopped_at: number | null; last_success_at: number | null }

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())

const MAIL = /([A-Za-z0-9._%+-]+)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)/g

/** トークンの利用者（Phase 5 の AI と MCP を含む）が読むので、設定の値と last_error にあるメールアドレスは、@ の前を伏せる */
export const maskMail = (text: string) => text.replace(MAIL, (_, local: string, domain: string) => `${local[0]}***@${domain}`)

function masked(value: Json): Json {
  if (typeof value === "string") return maskMail(value)
  if (Array.isArray(value)) return value.map(masked)
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, masked(v)]))
  return value
}

const pushedSources = (list: string | undefined) => (list ?? "").split(",").flatMap((entry) => entry.trim().split("=")[1] || [])

function stateOf(job: JobRow | undefined): "stopped" | "failing" | "active" {
  if (job?.stopped_at != null) return "stopped"
  return (job?.failures ?? 0) > 0 ? "failing" : "active"
}

function polled(job: JobRow | undefined) {
  return {
    state: stateOf(job),
    lastRunAt: iso(job?.updated_at ?? null),
    lastSuccessAt: iso(job?.last_success_at ?? null),
    nextAt: iso(job?.next_at ?? null),
    failures: job?.failures ?? 0,
    lastError: job?.last_error == null ? null : maskMail(job.last_error),
    stoppedReason: job?.stopped_reason ?? null,
    stoppedAt: iso(job?.stopped_at ?? null),
  }
}

export async function listSources(exec: Executor, env: SourcesEnv): Promise<{ [key: string]: Json }> {
  const sources = sourcesIn(env)
  const watches: WatchSpec[] = env.WATCHES ? JSON.parse(env.WATCHES) : []
  const pushed = [...new Set([...pushedSources(env.ACCESS_EVENT_CLIENTS), "manual"])]
  const watchJob = (watch: WatchSpec) => pollJobName({ name: `${WATCH_SOURCE}:${watch.id}` })
  const jobNames = ["tick", ...sources.filter((s) => !isWebhookSource(s)).map((s) => pollJobName({ name: s.id })), ...watches.map(watchJob)]
  const received = [...new Set([...sources.map((s) => s.id), GITHUB_SOURCE, ...(watches.length > 0 ? [WATCH_SOURCE] : []), ...pushed])]

  const [jobRows, ...lasts] = await exec.batch([
    {
      sql: "SELECT name, next_at, failures, last_error, updated_at, stopped_reason, stopped_at, last_success_at FROM jobs WHERE name IN (SELECT value FROM json_each(?))",
      params: [JSON.stringify(jobNames)],
    },
    ...lastReceivedStatements(received),
  ])
  const jobs = new Map((jobRows.rows as JobRow[]).map((row) => [row.name, row]))
  const lastEventAt = lastReceived(received, lasts)

  const configured = sources.map((source) => {
    const scope = Object.fromEntries(KINDS[source.kind].scope.flatMap((key) => (Object.hasOwn(source, key) ? [[key, masked((source as Record<string, Json>)[key])]] : [])))
    const common = { id: source.id, kind: source.kind, scope, retentionDays: source.retentionDays }
    if (isWebhookSource(source)) return { ...common, method: "webhook", state: "active", lastEventAt: lastEventAt.get(source.id) ?? null }
    return { ...common, method: "poll", everyMinutes: source.everyMinutes, ...polled(jobs.get(pollJobName({ name: source.id }))), lastEventAt: lastEventAt.get(source.id) ?? null }
  })
  const tick = jobs.get("tick")
  return {
    sources: [
      ...configured,
      { id: GITHUB_SOURCE, kind: GITHUB_SOURCE, method: "webhook", state: "active", lastEventAt: lastEventAt.get(GITHUB_SOURCE) ?? null },
      ...watches.map((watch) => ({ id: WATCH_SOURCE, kind: WATCH_SOURCE, name: watch.id, method: "poll", everyMinutes: watch.everyMinutes, ...polled(jobs.get(watchJob(watch))), lastEventAt: lastEventAt.get(WATCH_SOURCE) ?? null })),
      ...pushed.map((id) => ({ id, kind: "push", method: "push", state: "active", lastEventAt: lastEventAt.get(id) ?? null })),
    ],
    tick: { lastAt: iso(tick?.updated_at ?? null) },
  }
}
