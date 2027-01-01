import { CAUSE_COLUMNS, causeOf, type Cause, type CauseRow } from "../cause"
import { ANSWER_WITHIN_MS, approvalTargets, needsApproval, openApproval } from "../interventions"
import type { JudgedInput, Outcome } from "../judgment"
import type { Executor, Statement } from "../types"
import { needs, splitJudge } from "./conditions"
import { DEFAULT_MAX_ATTEMPTS, DEPTH_MAX, EVENT_COLUMNS, EXPIRES_AFTER_MS, firstCheckAt, matchedScopes, matchesTrigger, type EventRow } from "./dispatch"
import { nextRun } from "./schedule"
import { prepareWithin } from "./template"
import { ACTIVE, CHECKABLE, type ErrorCode, type ExecutionStatus, type Hook, type HookDefinition, type HookDeps, type RunResult, type RunState, type Targets } from "./types"

export type HookVersion = { hookId: string; version: number; definition: HookDefinition; createdAt: number; createdBy: string | null }

export type ExecutionSummary = {
  id: string
  hookId: string
  hookVersion: number
  eventId: number
  depth: number
  status: ExecutionStatus
  attempts: number
  maxAttempts: number
  dueAt: number
  expiresAt: number
  responseStatus: number | null
  errorCode: ErrorCode | null
  error: string | null
  createdAt: number
  updatedAt: number
  startedAt: number | null
  finishedAt: number | null
  approval: "pending" | "approved" | "rejected" | null
  runId: string | null
  runState: RunState | null
  runUrl: string | null
  artifactUrls: string[]
  runError: string | null
  checkError: string | null
  /** 読む時刻が来れば拾われる行だけ。取り消した実行と skipped の実行に残った check_at は返さない */
  nextCheckAt: number | null
  runFinishedAt: number | null
  resource: (Cause & { repo: string | null }) | null
  /** 動いた版の名前。Hook を消した後も残る */
  hookName: string | null
  runErrorCode: string | null
  retryAt: number | null
}

/** AI の判定の記録（docs/design/phase-5-ai.md の4.2）。reason と input.data は未信頼の本文から作られた値。input と reason は30日で null になる */
export type ExecutionJudgment = {
  outcome: Outcome | null
  reason: string | null
  question: string | null
  fields: string[]
  input: Pick<JudgedInput, "data" | "untrusted" | "truncated"> | null
  model: string | null
  attempts: number
  costNusd: number | null
  decidedAt: number | null
}

/** judgment は、判定の条件のある Hook の実行にだけある */
export type Execution = ExecutionSummary & { request: string | null; responseExcerpt: string | null; judgment?: ExecutionJudgment }

export type Job = { name: string; nextAt: number | null; failures: number; lastError: string | null; updatedAt: number; lastSuccessAt: number | null }

export type Refusal = { ok: false; status: 403 | 404 | 409; error: string }

export const ENABLED_HOOKS_MAX = 50
export const RECENT_EXECUTIONS = 1_000

const refuse = (status: Refusal["status"], error: string): Refusal => ({ ok: false, status, error })
const NO_HOOK = refuse(404, "その id の Hook は無い")
const NO_EXECUTION = refuse(404, "その id の実行は無い")
const STOPPED = refuse(409, "Hook が止まっている。有効にしてから動かす")
const TOO_MANY = refuse(409, `有効な Hook は ${ENABLED_HOOKS_MAX} 個まで。どれかを止めてから有効にする`)

const randomPart = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12)

type HookRow = {
  id: string
  version: number
  enabled: number
  after_event_id: number
  active_since: number
  next_run_at: number | null
  consecutive_failures: number
  paused_until: number | null
  stopped_reason: string | null
  stopped_at: number | null
  definition: string
}

const SELECT_HOOK =
  "SELECT h.id, h.version, h.enabled, h.after_event_id, h.active_since, h.next_run_at, h.consecutive_failures, h.paused_until, h.stopped_reason, h.stopped_at, v.definition " +
  "FROM hooks h JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version"

const toHook = (row: HookRow): Hook => ({
  id: row.id,
  version: row.version,
  enabled: row.enabled === 1,
  definition: JSON.parse(row.definition) as HookDefinition,
  afterEventId: row.after_event_id,
  activeSince: row.active_since,
  nextRunAt: row.enabled === 1 ? row.next_run_at : null,
  consecutiveFailures: row.consecutive_failures,
  pausedUntil: row.paused_until,
  stoppedReason: row.stopped_reason,
  stoppedAt: row.stopped_at,
})

const hookStatement = (id: string): Statement => ({ sql: `${SELECT_HOOK} WHERE h.id = ?`, params: [id] })
const hookIn = (rows: Record<string, unknown>[]): Hook | null => (rows[0] ? toHook(rows[0] as HookRow) : null)

const nextRunOf = ({ trigger }: HookDefinition, now: number): number | null => ("schedule" in trigger ? nextRun(trigger.schedule.cron, trigger.schedule.timezone, now) : null)

// WHERE を付けると、最大値を端から取れず全部の行を読む（docs/design/phase-2-hooks.md の8.3）
const NEWEST_EVENT = "coalesce((SELECT max(id) FROM observation_events), 0)"
const HAS_ROOM = `(SELECT count(*) FROM hooks WHERE enabled = 1) < ${ENABLED_HOOKS_MAX}`

// 持ち時間の切れた sending は、送っていた tick が落ちた行。残すと、有効に戻した後に送り直される（同じ4.7）
const CANCELLABLE = `${ACTIVE} AND hook_id = ? AND (status <> 'sending' OR lease_until < ?)`

const cancelActive = (hookId: string, now: number, when: { sql: string; params: Statement["params"] } = { sql: "true", params: [] }): Statement => ({
  sql: `UPDATE executions SET status = 'cancelled', error_code = 'hook_stopped', lease_until = NULL, finished_at = ?, updated_at = ? WHERE ${CANCELLABLE} AND ${when.sql}`,
  params: [now, now, hookId, now, ...when.params],
})

/** いま止めると取り消す実行の数。行は n の1列 */
export const countCancellable = (hookId: string, now: number): Statement => ({ sql: `SELECT count(*) AS n FROM executions WHERE ${CANCELLABLE}`, params: [hookId, now] })

const insertVersion = (hookId: string, version: number, definition: HookDefinition, createdBy: string | null, now: number, when: { sql: string; params: Statement["params"] }): Statement => ({
  sql: `INSERT INTO hook_versions (hook_id, version, definition, created_at, created_by) SELECT ?, ?, ?, ?, ? WHERE ${when.sql}`,
  params: [hookId, version, JSON.stringify(definition), now, createdBy, ...when.params],
})

export async function createHook(exec: Executor, input: { definition: HookDefinition; enabled: boolean; createdBy: string | null }, now: number): Promise<{ ok: true; hook: Hook } | Refusal> {
  const id = `h_${randomPart()}`
  const [, , created] = await exec.batch([
    {
      sql:
        "INSERT INTO hooks (id, version, enabled, after_event_id, active_since, next_run_at, created_at, updated_at) " +
        `SELECT ?, 1, ?, ${NEWEST_EVENT}, ?, ?, ?, ? WHERE ${input.enabled ? HAS_ROOM : "true"}`,
      params: [id, input.enabled ? 1 : 0, now, nextRunOf(input.definition, now), now, now],
    },
    insertVersion(id, 1, input.definition, input.createdBy, now, { sql: "EXISTS (SELECT 1 FROM hooks WHERE id = ?)", params: [id] }),
    hookStatement(id),
  ])
  const hook = hookIn(created.rows)
  return hook ? { ok: true, hook } : TOO_MANY
}

export async function updateHook(
  exec: Executor,
  id: string,
  input: { version: number; definition?: HookDefinition; enabled?: boolean; createdBy: string | null; lockedApproval?: boolean; onlyStopped?: boolean },
  now: number,
): Promise<{ ok: true; hook: Hook; cancelled: number } | Refusal> {
  const [found] = await exec.batch([hookStatement(id)])
  const before = hookIn(found.rows)
  if (!before) return NO_HOOK
  const conflict = (current: number) => refuse(409, `版が違う。いまの版は ${current}。読み直してから変える`)
  if (before.version !== input.version) return conflict(before.version)
  // MCP でつないだ外の AI は、動いている Hook を変えられない。先に止め、人が中身を見て有効にする（docs/design/phase-5-ai.md の9.4）
  if (input.onlyStopped && before.enabled) return refuse(409, "動いている Hook は変えられない。先に止める")
  // 間違って外すのを防ぐ印で、守りの本体は設定の targets にある（docs/design/phase-3-executions.md の6.2）
  if (input.lockedApproval && input.definition && before.definition.policy?.approval === true && input.definition.policy?.approval !== true)
    return refuse(403, "policy.approval を外せるのは人だけ")

  const { definition = before.definition, enabled = before.enabled } = input
  const version = before.version + (input.definition ? 1 : 0)
  const starts = enabled && !before.enabled
  const keepsSchedule = before.enabled && JSON.stringify(definition.trigger) === JSON.stringify(before.definition.trigger)
  // 読んだ後に別の PATCH が版を進めたか、tick が自動で止めたか、人が有効にしたら、どの文も0行になる
  const unchanged = {
    sql: `EXISTS (SELECT 1 FROM hooks WHERE id = ? AND version = ? AND enabled = ?)${starts ? ` AND ${HAS_ROOM}` : ""}`,
    params: [id, before.version, before.enabled ? 1 : 0],
  }
  const set: [sql: string, value?: number | null][] = [["version = ?", version], ["enabled = ?", enabled ? 1 : 0], ["updated_at = ?", now]]
  if (enabled && !keepsSchedule) set.push(["next_run_at = ?", nextRunOf(definition, now)])
  if (starts) set.push([`after_event_id = ${NEWEST_EVENT}`], ["active_since = ?", now], ["consecutive_failures = 0"], ["paused_until = NULL"], ["stopped_reason = NULL"], ["stopped_at = NULL"])
  const cancels = enabled !== before.enabled
  const written = await exec.batch([
    ...(input.definition ? [insertVersion(id, version, definition, input.createdBy, now, unchanged)] : []),
    ...(cancels ? [cancelActive(id, now, unchanged)] : []),
    { sql: `UPDATE hooks SET ${set.map(([sql]) => sql).join(", ")} WHERE id = ? AND ${unchanged.sql}`, params: [...set.flatMap(([, value]) => (value === undefined ? [] : [value])), id, ...unchanged.params] },
    hookStatement(id),
  ])
  const after = hookIn(written[written.length - 1].rows)
  if (written[written.length - 2].changes > 0 && after) return { ok: true, hook: after, cancelled: cancels ? written[written.length - 3].changes : 0 }
  if (!after) return NO_HOOK
  if (after.version !== before.version) return conflict(after.version)
  if (after.enabled !== before.enabled) return refuse(409, "読んだ後に Hook の状態が変わった。読み直してから変える")
  return TOO_MANY
}

export async function deleteHook(exec: Executor, id: string, now: number): Promise<boolean> {
  const [, deleted] = await exec.batch([cancelActive(id, now), { sql: "DELETE FROM hooks WHERE id = ?", params: [id] }])
  return deleted.changes > 0
}

export async function readHooks(exec: Executor): Promise<{ hooks: Hook[]; jobs: Job[] }> {
  const [hooks, jobs] = await exec.batch([
    { sql: `${SELECT_HOOK} ORDER BY h.created_at, h.id`, params: [] },
    { sql: "SELECT name, next_at AS nextAt, failures, last_error AS lastError, updated_at AS updatedAt, last_success_at AS lastSuccessAt FROM jobs WHERE name = 'tick' OR name LIKE 'poll:%' ORDER BY name", params: [] },
  ])
  return { hooks: (hooks.rows as HookRow[]).map(toHook), jobs: jobs.rows as Job[] }
}

export async function readHook(exec: Executor, id: string): Promise<{ hook: Hook; versions: HookVersion[] } | null> {
  const [found, versions] = await exec.batch([
    hookStatement(id),
    { sql: "SELECT version, definition, created_at, created_by FROM hook_versions WHERE hook_id = ? ORDER BY version DESC", params: [id] },
  ])
  const hook = hookIn(found.rows)
  if (!hook) return null
  const rows = versions.rows as { version: number; definition: string; created_at: number; created_by: string | null }[]
  return {
    hook,
    versions: rows.map((v) => ({ hookId: id, version: v.version, definition: JSON.parse(v.definition) as HookDefinition, createdAt: v.created_at, createdBy: v.created_by })),
  }
}

const SUMMARY_COLUMNS =
  "id, hook_id AS hookId, hook_version AS hookVersion, event_id AS eventId, depth, status, attempts, max_attempts AS maxAttempts, due_at AS dueAt, expires_at AS expiresAt, " +
  "response_status AS responseStatus, error_code AS errorCode, error, created_at AS createdAt, updated_at AS updatedAt, started_at AS startedAt, finished_at AS finishedAt, " +
  `approval, run_id AS runId, run_state AS runState, result, CASE WHEN ${CHECKABLE} THEN check_at END AS nextCheckAt, run_finished_at AS runFinishedAt`

// 返す行を LIMIT で決めた後に結ぶ。先に結ぶと、状態で絞るときに窓の1,000行の全部で Event と Resource を引く
const withCause = (executions: string, order = "") => `SELECT e.*, json_extract(v.definition, '$.name') AS hookName, ${CAUSE_COLUMNS}, json_extract(r.data, '$.repo') AS resource_repo
FROM (${executions}) e
LEFT JOIN hook_versions v ON v.hook_id = e.hookId AND v.version = e.hookVersion
LEFT JOIN observation_events o ON o.id = e.eventId
LEFT JOIN resources r ON r.id = o.resource_id${order}`

const SELECT_EXECUTION = withCause(`SELECT ${SUMMARY_COLUMNS}, request, response_excerpt AS responseExcerpt FROM executions WHERE id = ?`)

type FromResult = "runUrl" | "artifactUrls" | "runError" | "checkError" | "runErrorCode" | "retryAt"
type SummaryRow = Omit<ExecutionSummary, FromResult | "resource"> & CauseRow & { resource_repo: unknown; result: string | null }

function summaryOf<T extends SummaryRow>({ result, resource_id, resource_source, resource_title, resource_url, resource_repo, ...row }: T) {
  const run = result === null ? null : (JSON.parse(result) as Partial<RunResult>)
  const cause = causeOf({ resource_id, resource_source, resource_title, resource_url })
  return {
    ...row,
    runUrl: run?.url ?? null,
    artifactUrls: run?.artifactUrls ?? [],
    runError: run?.error ?? null,
    checkError: run?.checkError ?? null,
    resource: cause && { ...cause, repo: typeof resource_repo === "string" ? resource_repo : null },
    runErrorCode: run?.errorCode ?? null,
    retryAt: run?.retryAt ?? null,
  }
}

const executionIn = (rows: Record<string, unknown>[]): Execution | null => (rows[0] ? summaryOf(rows[0] as SummaryRow & { request: string | null; responseExcerpt: string | null }) : null)

// Hook で絞らない文は rowid の範囲で読むので、ページの境目で並びが変わらないよう、1ページ目も rowid の順にする（docs/design/phase-6-dashboard.md の付録A-3）
function windowOf(hookId: string | undefined, before: string | undefined, count: number): { sql: string; params: Statement["params"]; order: string; orderOut: string } {
  if (hookId === undefined) {
    const order = { order: "rowid DESC", orderOut: "e.seq DESC" }
    if (before === undefined) return { sql: "rowid > (SELECT max(rowid) FROM executions) - ?", params: [count], ...order }
    const at = "(SELECT rowid FROM executions WHERE id = ?)"
    return { sql: `rowid < ${at} AND rowid >= ${at} - ?`, params: [before, before, count], ...order }
  }
  const older = before === undefined ? { sql: "", params: [] } : { sql: " AND (created_at, rowid) < (SELECT created_at, rowid FROM executions WHERE id = ?)", params: [before] }
  return {
    sql: `rowid IN (SELECT rowid FROM executions WHERE hook_id = ?${older.sql} ORDER BY created_at DESC, rowid DESC LIMIT ?)`,
    params: [hookId, ...older.params, count],
    order: "created_at DESC, rowid DESC",
    orderOut: "e.createdAt DESC, e.seq DESC",
  }
}

/**
 * status と runState は、新しい順に RECENT_EXECUTIONS 件の中から絞る。当たる行が少ないときに、終わった実行を全部読まないため。
 * before は実行の id で、それより古い行だけを読む。無い id なら何も返さない
 */
export async function readExecutions(exec: Executor, filter: { hookId?: string; status?: ExecutionStatus; runState?: RunState; before?: string; limit: number }): Promise<ExecutionSummary[]> {
  const { hookId, status, runState, before, limit } = filter
  const count = status === undefined && runState === undefined ? limit : RECENT_EXECUTIONS
  const recent = windowOf(hookId, before, count)
  const matching = [
    ...(status === undefined ? [] : [{ sql: "AND status = ?", value: status }]),
    ...(runState === undefined ? [] : [{ sql: "AND run_state = ?", value: runState }]),
  ]
  const [result] = await exec.batch([
    {
      sql: withCause(
        `SELECT rowid AS seq, ${SUMMARY_COLUMNS} FROM executions WHERE ${recent.sql} ${matching.map((m) => m.sql).join(" ")} ORDER BY ${recent.order} LIMIT ?`,
        `\nORDER BY ${recent.orderOut}`,
      ),
      params: [...recent.params, ...matching.map((m) => m.value), limit],
    },
  ])
  return (result.rows as (SummaryRow & { seq: number })[]).map(({ seq: _seq, ...row }) => summaryOf(row))
}

const SELECT_JUDGMENT = `SELECT j.outcome, j.reason, j.input, j.model, j.attempts, j.cost_nusd, j.finished_at, v.definition
FROM judgments j LEFT JOIN hook_versions v ON v.hook_id = j.hook_id AND v.version = j.hook_version WHERE j.execution_id = ?`

type JudgmentRow = { outcome: Outcome | null; reason: string | null; input: string | null; model: string | null; attempts: number; cost_nusd: number | null; finished_at: number | null; definition: string | null }

function judgmentOf(row: JudgmentRow): ExecutionJudgment {
  const judge = row.definition === null ? null : splitJudge((JSON.parse(row.definition) as HookDefinition).conditions).judge
  const input = row.input === null ? null : (JSON.parse(row.input) as JudgedInput)
  return {
    outcome: row.outcome,
    reason: row.reason,
    question: judge?.question ?? null,
    fields: judge?.fields ?? [],
    input: input && { data: input.data, untrusted: input.untrusted, truncated: input.truncated },
    model: row.model,
    attempts: row.attempts,
    costNusd: row.cost_nusd,
    decidedAt: row.finished_at,
  }
}

export async function readExecution(exec: Executor, id: string): Promise<Execution | null> {
  const [result, judged] = await exec.batch([
    { sql: SELECT_EXECUTION, params: [id] },
    { sql: SELECT_JUDGMENT, params: [id] },
  ])
  const execution = executionIn(result.rows)
  const judgment = judged.rows[0] as JudgmentRow | undefined
  return execution && judgment ? { ...execution, judgment: judgmentOf(judgment) } : execution
}

/** 条件を見ずに、いまの版の定義で1回動かす。送るのは次の tick */
export async function runHook(exec: Executor, deps: HookDeps, id: string, eventId: number): Promise<{ ok: true; execution: Execution } | Refusal> {
  const now = deps.now()
  const [found, events] = await exec.batch([hookStatement(id), { sql: `SELECT ${EVENT_COLUMNS.join(", ")} FROM observation_events WHERE id = ?`, params: [eventId] }])
  const hook = hookIn(found.rows)
  const event = events.rows[0] as EventRow | undefined
  if (!hook) return NO_HOOK
  if (!hook.enabled) return STOPPED
  if (!event) return refuse(404, `id が ${eventId} の Event は無い`)
  if (!matchesTrigger(hook, event)) return refuse(409, `${event.type} は、この Hook の trigger に当たらない`)
  const depth = event.depth ?? 0
  if (depth >= DEPTH_MAX) return refuse(409, `Event の深さが ${depth} で、${DEPTH_MAX} 以上の Event では送らない`)

  const { definition } = hook
  const executionId = `${id}:m${randomPart()}`
  const subject = { event, hook: { id, name: definition.name }, executionId, filter: [], needs: needs(definition) }
  const { value: matched } = await matchedScopes(exec, deps, [subject]).next()
  if (!matched) throw new Error("条件の無い組が返らなかった")
  const prepared = prepareWithin(deps.boundaries, definition.action, matched.scope, deps.notify)
  if (!prepared.ok) return refuse(409, `要求を組み立てられない: ${prepared.error}`)
  // 判定と同じ関数で決める。明示した1回でも、承認は飛ばせない（docs/design/phase-3-executions.md の6.2）
  const asks = needsApproval(definition, deps.targets, deps.notify)
  const until = now + ANSWER_WITHIN_MS
  const written = await exec.batch([
    {
      sql:
        "INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, request, created_at, updated_at, check_at, approval) " +
        `SELECT ?, id, version, ?, ?, ?, 0, ?, ${asks ? "?" : "max(?, coalesce(paused_until, 0))"}, ?, ?, ?, ?, ?, ? FROM hooks WHERE id = ? AND version = ? AND enabled = 1`,
      params: [
        executionId,
        event.id,
        depth,
        asks ? "waiting" : "pending",
        definition.policy?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        asks ? until : now,
        asks ? until : now + EXPIRES_AFTER_MS,
        JSON.stringify(prepared.request),
        now,
        now,
        firstCheckAt(definition, now),
        asks ? "pending" : null,
        id,
        hook.version,
      ],
    },
    ...(asks ? openApproval(executionId, now) : []),
    { sql: SELECT_EXECUTION, params: [executionId] },
  ])
  const execution = executionIn(written[written.length - 1].rows)
  return execution ? { ok: true, execution } : refuse(409, "読んだ後に Hook の状態が変わった。読み直してから動かす")
}

const RETRYABLE: readonly ExecutionStatus[] = ["failed", "cancelled", "expired"]

// 送る宛先は保存した要求の target で決める。policy.approval は、要求を作った版といまの版のどちらかが求めれば要る
const ASKS_APPROVAL = `(json_extract(request, '$.target') IN (SELECT value FROM json_each(?5))
  OR EXISTS (SELECT 1 FROM hook_versions v WHERE v.hook_id = executions.hook_id
    AND v.version IN (executions.hook_version, (SELECT version FROM hooks WHERE id = executions.hook_id))
    AND json_extract(v.definition, '$.policy.approval') = 1))`
const BACK_TO_APPROVAL = `${ASKS_APPROVAL} AND approval IS NOT 'approved'`

const RETRY = `UPDATE executions SET
  status = CASE WHEN ${BACK_TO_APPROVAL} THEN 'waiting' ELSE 'pending' END,
  approval = CASE WHEN ${BACK_TO_APPROVAL} THEN 'pending' ELSE approval END,
  due_at = CASE WHEN ${BACK_TO_APPROVAL} THEN ?3 ELSE max(?1, coalesce((SELECT paused_until FROM hooks WHERE id = executions.hook_id), 0)) END,
  expires_at = CASE WHEN ${BACK_TO_APPROVAL} THEN ?3 ELSE ?2 END,
  attempts = 0, lease_until = NULL, response_status = NULL, response_excerpt = NULL, error_code = NULL, error = NULL,
  started_at = NULL, finished_at = NULL, run_id = NULL, run_state = NULL, run_finished_at = NULL, result = NULL,
  check_at = (SELECT CASE WHEN json_extract(v.definition, '$.action.track') IS NULL THEN NULL ELSE ?1 END
    FROM hook_versions v WHERE v.hook_id = executions.hook_id AND v.version = executions.hook_version),
  updated_at = ?1
WHERE id = ?4 AND status IN (${RETRYABLE.map((s) => `'${s}'`).join(", ")}) AND approval IS NOT 'rejected'
  AND request IS NOT NULL AND (SELECT enabled FROM hooks WHERE id = executions.hook_id) = 1`

/** 要求と id を変えずに送り直す。started_at も消すのは、1時間の上限に数えるため。承認が要って承認されていなければ、承認待ちに戻す */
export async function retryExecution(exec: Executor, id: string, now: number, targets: Targets): Promise<{ ok: true; execution: Execution } | Refusal> {
  const results = await exec.batch([
    { sql: RETRY, params: [now, now + EXPIRES_AFTER_MS, now + ANSWER_WITHIN_MS, id, JSON.stringify(approvalTargets(targets))] },
    ...openApproval(id, now),
    { sql: SELECT_EXECUTION, params: [id] },
    { sql: "SELECT enabled FROM hooks WHERE id = (SELECT hook_id FROM executions WHERE id = ?)", params: [id] },
  ])
  const [updated, hook] = [results[0], results[results.length - 1]]
  const execution = executionIn(results[results.length - 2].rows)
  if (!execution) return NO_EXECUTION
  if (updated.changes > 0) return { ok: true, execution }
  if (hook.rows.length === 0) return refuse(409, "Hook が消されている")
  if (hook.rows[0].enabled !== 1) return STOPPED
  if (!RETRYABLE.includes(execution.status)) return refuse(409, `${execution.status} の実行は送り直せない。送り直せるのは ${RETRYABLE.join("、")}`)
  if (execution.approval === "rejected") return refuse(409, "人が断った実行は送り直せない")
  return refuse(409, "送る要求が無い。run で、同じ Event から作り直す")
}
