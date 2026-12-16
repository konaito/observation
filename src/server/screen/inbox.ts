// 自分の番の読み取りと言葉（docs/design/phase-6-dashboard.md の4章）
import { exposeResource, type Boundaries } from "../../core/boundary"
import { matchesTrigger, type EventRow } from "../../core/hooks/dispatch"
import type { HookDefinition, Targets } from "../../core/hooks/types"
import { readIntervention, readInterventions, type Decision, type Intervention, type InterventionKind, type InterventionStatus } from "../../core/interventions"
import { pollJobName } from "../../core/poll"
import type { Executor } from "../../core/types"
import { sourcesIn } from "../../sources/kinds"
import { isWebhookSource, type SourceEnv } from "../../sources/registry"
import { WATCH_SOURCE, type WatchSpec } from "../../sources/watch/adapter"
import type { Screen } from "./context"

export const LIST_LIMIT = 50
const PROPOSALS_MAX = 20

export const KIND_WORD: Record<InterventionKind, string> = { approval: "承認", question: "質問", review: "確認" }

export const STATUS_WORD: Record<InterventionStatus, string> = { pending: "待っている", resolved: "答えた", expired: "期限切れ", cancelled: "取り消した" }

export const decisionWord = (kind: InterventionKind, decision: Decision): string =>
  ({ approve: kind === "review" ? "確認した" : "承認した", reject: kind === "review" ? "差し戻した" : "断った", answer: "答えた", dismiss: "閉じた" })[decision]

/** 答えた後に /inbox の上に出す文の後半 */
export const afterWord = (kind: InterventionKind, decision: Decision): string => {
  if (kind === "approval") return decision === "approve" ? "次の毎分の処理で送る" : "送らずに終わる"
  return "intervention.resolvedのEventに書いた"
}

/** 題と URL も、見せる境界で絞ってから使う */
export function shownIntervention(intervention: Intervention, shown: Boundaries): Intervention {
  const { resource } = intervention
  if (resource === null) return intervention
  const kept = exposeResource({ source: resource.source, title: resource.title, url: resource.url }, shown)
  return { ...intervention, resource: { ...resource, title: typeof kept.title === "string" ? kept.title : null, url: typeof kept.url === "string" ? kept.url : null } }
}

export type ListFilter = { ok: true; status: "pending" | "all" } | { ok: false; message: string }

export const listFilterOf = (status: string | undefined): ListFilter =>
  status === undefined ? { ok: true, status: "pending" } : status === "all" ? { ok: true, status: "all" } : { ok: false, message: "all にするか、付けない" }

export type Proposal = { id: string; version: number; name: string; createdBy: string; createdAt: number }

// 付録 A-2。active_since は作ったときと有効にしたときに書かれ、作ったときは版の時刻と同じ値になる
const PROPOSALS = `SELECT h.id, v.version, json_extract(v.definition, '$.name') AS name, v.created_by AS createdBy, v.created_at AS createdAt
FROM hooks h JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version
WHERE h.enabled = 0 AND v.created_by LIKE 'mcp:%' AND v.created_at >= h.active_since
ORDER BY v.created_at DESC LIMIT ${PROPOSALS_MAX}`

/** AI が作って止まっていて、人がまだ動かしていない Hook */
export async function proposals(exec: Executor): Promise<Proposal[]> {
  const [found] = await exec.batch([{ sql: PROPOSALS, params: [] }])
  return found.rows as Proposal[]
}

export type StoppedEnv = SourceEnv & { WATCHES?: string }
export type Stopped = { hooks: number; sources: number }

/** GET /api/sources と同じ名前の作り方。設定から外した Source の job は数えない */
export function pollJobNames(env: StoppedEnv): string[] {
  const watches: WatchSpec[] = env.WATCHES ? JSON.parse(env.WATCHES) : []
  return [...sourcesIn(env).flatMap((source) => (isWebhookSource(source) ? [] : [pollJobName({ name: source.id })])), ...watches.map((watch) => pollJobName({ name: `${WATCH_SOURCE}:${watch.id}` }))]
}

/** 自動で止まった Hook と、止まった Source。人が止めた Hook は stopped_reason が null なので数えない */
export async function stoppedCounts(exec: Executor, env: StoppedEnv): Promise<Stopped> {
  const [hooks, sources] = await exec.batch([
    { sql: "SELECT count(*) AS n FROM hooks WHERE enabled = 0 AND stopped_reason IS NOT NULL", params: [] },
    { sql: "SELECT count(*) AS n FROM jobs WHERE name IN (SELECT value FROM json_each(?1)) AND stopped_at IS NOT NULL", params: [JSON.stringify(pollJobNames(env))] },
  ])
  return { hooks: hooks.rows[0].n as number, sources: sources.rows[0].n as number }
}

export type Answered = { intervention: Intervention; decision: Decision }

export type InboxList = { interventions: Intervention[]; done: Answered | null; proposals: Proposal[]; stopped: Stopped }

/** done は、URL の文を信じず D1 から読む */
export async function readInbox(screen: Screen, env: StoppedEnv, query: { status: "pending" | "all"; done: string | undefined }): Promise<InboxList> {
  const { exec, shown, now } = screen
  const interventions = (await readInterventions(exec, { status: query.status, limit: LIST_LIMIT }, now)).map((i) => shownIntervention(i, shown))
  const found = query.done ? await readIntervention(exec, query.done, now) : null
  const done = found !== null && found.decision !== null ? { intervention: shownIntervention(found, shown), decision: found.decision } : null
  return { interventions, done, proposals: await proposals(exec), stopped: await stoppedCounts(exec, env) }
}

/** 一覧の行の1行。質問は呼ぶ側が2行で切る */
export function requestLine(intervention: Intervention): string {
  if (intervention.kind === "approval") return `${intervention.request?.target ?? "宛先"}へ送ってよいか`
  if (intervention.kind === "review") return `相手の仕事が終わった。成果物${intervention.artifactUrls.length}件`
  return intervention.question ?? ""
}

export type OwnHook = { enabled: boolean; stoppedReason: string | null; stoppedAt: number | null }

export type InboxItem = {
  intervention: Intervention
  /** Hook が消えていれば null */
  hook: OwnHook | null
  /** 有効な Hook のうち、きっかけに intervention.resolved を持つもの。条件までは見ない */
  resolvedHooks: { id: string; name: string }[]
  /** きっかけの Event。消えていても id は残る */
  event: { id: number; kept: boolean }
  /** 宛先のホスト名。設定から消えた宛先は null */
  host: string | null
}

type HookRow = { id: string; enabled: number; stoppedReason: string | null; stoppedAt: number | null; name: string; definition: string }

// 有効な Hook は ENABLED_HOOKS_MAX 個までなので、hooks を全部読んでも小さい
const HOOKS = `SELECT h.id, h.enabled, h.stopped_reason AS stoppedReason, h.stopped_at AS stoppedAt, json_extract(v.definition, '$.name') AS name, v.definition
FROM hooks h JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version
WHERE h.id = ?1 OR h.enabled = 1 ORDER BY h.created_at, h.id`

const EVENT = "SELECT e.event_id AS eventId, o.id IS NOT NULL AS kept FROM executions e LEFT JOIN observation_events o ON o.id = e.event_id WHERE e.id = ?1"

const RESOLVED: EventRow = {
  id: 0,
  source: "intervention",
  type: "intervention.resolved",
  dedup_key: "",
  resource_id: null,
  actor: null,
  occurred_at: 0,
  received_at: 0,
  before: null,
  after: null,
  payload: null,
  depth: 0,
}

export function hostOf(targets: Targets, target: string | undefined): string | null {
  if (target === undefined || !Object.hasOwn(targets, target)) return null
  return URL.parse(targets[target].origin)?.host ?? null
}

export async function readItem(screen: Screen, id: string): Promise<InboxItem | null> {
  const { exec, shown, deps, now } = screen
  const found = await readIntervention(exec, id, now)
  if (found === null) return null
  const intervention = shownIntervention(found, shown)
  const [hooks, events] = await exec.batch([
    { sql: HOOKS, params: [intervention.hook.id] },
    { sql: EVENT, params: [intervention.executionId] },
  ])
  const rows = hooks.rows as HookRow[]
  const own = rows.find((row) => row.id === intervention.hook.id)
  const event = events.rows[0] as { eventId: number; kept: number }
  return {
    intervention,
    hook: own ? { enabled: own.enabled === 1, stoppedReason: own.stoppedReason, stoppedAt: own.stoppedAt } : null,
    resolvedHooks: rows
      .filter((row) => row.enabled === 1 && matchesTrigger({ id: row.id, definition: JSON.parse(row.definition) as HookDefinition }, RESOLVED))
      .map(({ id, name }) => ({ id, name })),
    event: { id: event.eventId, kept: event.kept === 1 },
    host: hostOf(deps.targets, intervention.request?.target),
  }
}
