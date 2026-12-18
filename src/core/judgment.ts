// AI の判定の記録、予約、精算（docs/design/phase-5-ai.md の3.4、4章、5章、付録A）
import { exposeScope, isUnknownSource, withheldReason, type AiBoundaries } from "./boundary"
import { ANSWER_WITHIN_MS, needsApproval, openApproval } from "./interventions"
import { JUDGMENT_INPUT_KEPT_MS, purgeJudgmentInputs } from "./retention"
import { readPath } from "./hooks/template"
import type { ErrorCode, HookDefinition, HookDeps, JudgeSpec, Scope } from "./hooks/types"
import { costCeiling, costOf, DATA_MAX_BYTES, nanoUsd, PROMPT_VERSION, promptBytes, worstCost, type Judge, type JudgeAnswer, type JudgeInput, type JudgeLimits, type JudgeSettings } from "./judge"
import type { Executor, Json, Statement } from "./types"

// judgments_open_idx と judgments_input_idx の WHERE と同じ式。書く所ごとに式を変えると、SQLite が部分索引を使えない（https://sqlite.org/partialindex.html）
export const OPEN_JUDGMENT = "finished_at IS NULL"
export const KEPT_INPUT = "input IS NOT NULL"

/** jobs の行の名前。next_at は 429 と混雑で止めている時刻、failures は続けて止めた回数、stopped_* は鍵か設定の誤りで止めた記録 */
export const JUDGE_JOB = "judge"
/** 費用と回数の上限を数える長さ。予約の文と readUsage が同じ窓で数える */
export const USAGE_WINDOW_MS = 24 * 60 * 60_000

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
/** 1回の tick で呼ぶ判定の数（docs/design/phase-5-ai.md の12章） */
export const JUDGMENTS_PER_TICK = 2
export const JUDGE_TIMEOUT_MS = 15_000
export const JUDGE_LEASE_MS = 60_000
export const JUDGE_ATTEMPTS_MAX = 3
export const JUDGE_RETRY_DELAYS_MS = [MINUTE, 5 * MINUTE]
/** 429 と混雑が続いたときの止めの下限。2回目から5分、10分、20分と延ばし、30分で止める（3.5） */
export const JUDGE_PAUSE_STEP_MS = 5 * MINUTE
export const JUDGE_PAUSE_FLOOR_MAX_MS = 30 * MINUTE
/** 予約の batch が1回で締める判定の数 */
export const CLOSED_PER_TICK = 20
export const LEDGER_KEPT_MS = 35 * DAY
export const LEDGER_PURGED_MAX = 100
export const REASON_MAX_CHARS = 300
const ERROR_MAX_CHARS = 500
/** 30日を過ぎた input と35日を過ぎた台帳の行を消す段を、この時間だけ遅らせてまとめて流す。毎分1行ずつ越えるたびに段を動かさないため */
export const PURGE_SLACK_MS = 60 * MINUTE

export type JudgmentState = "queued" | "calling" | "done"
export type Outcome = "yes" | "no" | "refused" | "malformed" | "failed" | "unavailable" | "limited" | "withheld" | "cancelled"
/** judgments.input の JSON。truncated は data の上限で切った値の path、bytes は promptBytes(data)、prompt は PROMPT_VERSION */
export type JudgedInput = JudgeInput & { truncated: string[]; bytes: number; prompt: string }
export type StopReason = "usdPerDay" | "callsPerDay" | "callsPerHookPerDay" | "auth" | "config" | "unconfigured" | "rate_limited"

const firstChars = (text: string, count: number) => Array.from(text).slice(0, count).join("")

/** 実行が判定を待っている形。承認待ちは approval、待つ Hook は due_at で分かれる（3.3） */
export const awaitingJudgment = (alias = "") => `${alias}status = 'waiting' AND ${alias}due_at = ${alias}expires_at AND ${alias}approval IS NULL`

const sourceOf = (scope: Scope, path: string) => (path.startsWith("resource.") ? scope.resource?.source : scope.event.source)
const isUnder = (path: string, root: string) => path === root || path.startsWith(`${root}.`)

// 長い値から後ろを切る。文字列でない値は JSON の文字列にしてから切る（5.2）
function fit(data: Record<string, Json>): { data: Record<string, Json>; truncated: string[] } {
  const out = { ...data }
  const truncated: string[] = []
  for (let total = promptBytes(out); total > DATA_MAX_BYTES; total = promptBytes(out)) {
    const [path, value] = Object.entries(out).reduce((a, b) => (promptBytes(b[1]) > promptBytes(a[1]) ? b : a))
    const room = DATA_MAX_BYTES - (total - promptBytes(value))
    const chars = Array.from(typeof value === "string" ? value : JSON.stringify(value))
    let [low, high] = [0, chars.length]
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (promptBytes(chars.slice(0, mid).join("")) <= room) low = mid
      else high = mid - 1
    }
    const cut = chars.slice(0, low).join("")
    if (cut === value) throw new Error("data を上限まで切れない")
    out[path] = cut
    if (!truncated.includes(path)) truncated.push(path)
  }
  return { data: out, truncated }
}

/** 境界で出さない値が fields にあれば ok: false。送る側は judge_withheld にする。isUnknownSource の source の値は、path を問わず出さない */
export function judgeInput(scope: Scope, judge: JudgeSpec, boundaries: AiBoundaries): { ok: true; input: JudgedInput } | { ok: false; error: string } {
  for (const path of judge.fields) {
    if (path.startsWith("resource.") && scope.resource === null) continue
    const source = sourceOf(scope, path)
    if (isUnknownSource(boundaries, source)) return { ok: false, error: `${path} を AI に渡さない。source ${String(source)} の値は AI の判定に使えない` }
  }
  const exposed = exposeScope(scope, boundaries)
  const data: Record<string, Json> = {}
  for (const path of judge.fields) {
    const raw = readPath(scope, path)
    const shown = readPath(exposed.scope, path)
    if (raw !== undefined && JSON.stringify(raw) !== JSON.stringify(shown))
      return { ok: false, error: shown === undefined ? withheldReason(scope, boundaries, path) : `${path} の中に、source ${String(sourceOf(scope, path))} の決まりで出さない値がある。出す値の path を書く` }
    data[path] = shown ?? null
  }
  const untrusted = judge.fields.filter((field) => exposed.untrusted.some((path) => isUnder(path, field) || isUnder(field, path)))
  const fitted = fit(data)
  return { ok: true, input: { question: judge.question, data: fitted.data, untrusted, truncated: fitted.truncated, bytes: promptBytes(fitted.data), prompt: PROMPT_VERSION } }
}

type Waiting = { executionId: string; hookId: string; hookVersion: number; eventId: number }

/** 付録Aの A-1。実行の行を作るか書き換える文の後に、同じ batch で流す */
export function queueJudgment(waiting: Waiting & { input: JudgedInput; request: string }, now: number): Statement {
  return {
    sql: `INSERT INTO judgments (execution_id, hook_id, hook_version, event_id, state, input, request, attempts, due_at, created_at, updated_at)
SELECT ?1, ?2, ?3, ?4, 'queued', ?5, ?6, 0, ?7, ?7, ?7
WHERE EXISTS (SELECT 1 FROM executions WHERE id = ?1 AND ${awaitingJudgment()})
ON CONFLICT (execution_id) DO NOTHING`,
    params: [waiting.executionId, waiting.hookId, waiting.hookVersion, waiting.eventId, JSON.stringify(waiting.input), waiting.request, now],
  }
}

/** AI を呼ばずに閉じた判定。実行を skipped（judge_withheld）にする文の後に流す */
export function withheldJudgment(waiting: Waiting & { error: string }, now: number): Statement {
  return {
    sql: `INSERT INTO judgments (execution_id, hook_id, hook_version, event_id, state, outcome, attempts, due_at, error, created_at, updated_at, finished_at)
SELECT ?1, ?2, ?3, ?4, 'done', 'withheld', 0, ?6, ?5, ?6, ?6, ?6
WHERE EXISTS (SELECT 1 FROM executions WHERE id = ?1 AND status = 'skipped' AND error_code = 'judge_withheld')
ON CONFLICT (execution_id) DO NOTHING`,
    params: [waiting.executionId, waiting.hookId, waiting.hookVersion, waiting.eventId, waiting.error, now],
  }
}

export type Settled =
  | { kind: "done"; outcome: Outcome; errorCode: ErrorCode | null }
  | { kind: "again"; afterMs: number }
  | { kind: "paused"; until: number }
  | { kind: "stopped"; reason: "auth" | "config" }

/** 3.5の表。attempts は、この答えの呼び出しを含む回数 */
export function outcomeOf(answer: JudgeAnswer, attempts: number): Settled {
  switch (answer.kind) {
    case "answer":
      return answer.match ? { kind: "done", outcome: "yes", errorCode: null } : { kind: "done", outcome: "no", errorCode: "judged_no" }
    case "refused":
      return { kind: "done", outcome: "refused", errorCode: "judge_refused" }
    case "malformed":
      return { kind: "done", outcome: "malformed", errorCode: "judge_malformed" }
    case "retry":
      return attempts < JUDGE_ATTEMPTS_MAX
        ? { kind: "again", afterMs: JUDGE_RETRY_DELAYS_MS[Math.min(Math.max(attempts, 1), JUDGE_RETRY_DELAYS_MS.length) - 1] }
        : { kind: "done", outcome: "failed", errorCode: "judge_failed" }
    case "paused":
      return { kind: "paused", until: answer.until }
    case "broken":
      return { kind: "stopped", reason: answer.reason }
    default:
      throw new Error(`知らない答え: ${(answer satisfies never as { kind: string }).kind}`)
  }
}

/** markTick の batch に足す1文。判定の段を動かすかを決める。判定を使ったことの無い導入先では、空の索引を3つ見るだけで終わる */
export function judgingDue(now: number): Statement {
  return {
    sql: `SELECT (EXISTS (SELECT 1 FROM judgments WHERE ${OPEN_JUDGMENT} AND state IN ('queued', 'calling') AND due_at <= ?1)
    AND coalesce((SELECT next_at FROM jobs WHERE name = '${JUDGE_JOB}'), 0) <= ?1)
  OR EXISTS (SELECT 1 FROM judgments WHERE ${KEPT_INPUT} AND created_at < ?2)
  OR EXISTS (SELECT 1 FROM ai_calls WHERE at < ?1 - ${LEDGER_KEPT_MS + PURGE_SLACK_MS}) AS due`,
    params: [now, now - JUDGMENT_INPUT_KEPT_MS - PURGE_SLACK_MS],
  }
}

const JOB_STOPPED = `(SELECT stopped_reason FROM jobs WHERE name = '${JUDGE_JOB}')`
const JOB_PAUSED_UNTIL = `coalesce((SELECT next_at FROM jobs WHERE name = '${JUDGE_JOB}'), 0)`
const JOB_PAUSED_RUN = `coalesce((SELECT failures FROM jobs WHERE name = '${JUDGE_JOB}'), 0)`

// ai_calls の judgment_id には索引が無いので、ai_calls_hook_idx で hook_id と時刻から引く。0行なら NULL のまま（呼ばずに閉じた判定）
const OWN_CALLS = "FROM ai_calls c WHERE c.hook_id = judgments.hook_id AND c.at >= judgments.created_at AND c.judgment_id = judgments.execution_id"
const SPENT = `(SELECT sum(c.cost_nusd) ${OWN_CALLS})`
const LAST_MODEL = `(SELECT c.model ${OWN_CALLS} ORDER BY c.at DESC LIMIT 1)`

const ISO = (ms: string) => `strftime('%Y-%m-%dT%H:%M:%fZ', (${ms}) / 1000.0, 'unixepoch')`
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10)

const STOPPED_EVENT_COLUMNS = "INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload)"

/** 予約の batch で使う値。番号は文の中の ?N */
type Window = { now: number; since: number; ceiling: number; usdPerDay: number; callsPerDay: number; callsPerHookPerDay: number; day: string }
const windowParams = (w: Window) => [w.now, w.since, w.ceiling, w.usdPerDay, w.callsPerDay, w.callsPerHookPerDay, w.day]
const USED_NUSD = "(SELECT coalesce(sum(cost_nusd), 0) FROM ai_calls WHERE at > ?2)"
const USED_CALLS = "(SELECT count(*) FROM ai_calls WHERE at > ?2)"
const hookCalls = (hook: string) => `(SELECT count(*) FROM ai_calls c WHERE c.hook_id = ${hook} AND c.at > ?2)`
const USD_OVER = `${USED_NUSD} + ?3 > ?4`
const CALLS_OVER = `${USED_CALLS} >= ?5`
const hookOver = (hook: string) => `${hookCalls(hook)} >= ?6`

/** 文が使う ?N の数だけを渡す。SQLite は、使わない値を渡した文を断る */
const bound = (sql: string, params: Statement["params"]): Statement => ({ sql, params: params.slice(0, Math.max(0, ...[...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])))) })

// 上限か止めで閉じる判定は、先に実行を skipped にし、その実行を目印に判定を閉じる。閉じた判定の行を後から探す索引が無いため
function closeQueued(kind: { outcome: "limited" | "unavailable"; errorCode: ErrorCode; when: string; params: Statement["params"]; event: string }): Statement[] {
  const closing = `SELECT q.execution_id FROM judgments q WHERE q.${OPEN_JUDGMENT} AND q.state = 'queued' AND q.due_at <= ?1 AND (${kind.when}) ORDER BY q.due_at LIMIT ${CLOSED_PER_TICK}`
  const closed = `FROM judgments q JOIN executions e ON e.id = q.execution_id WHERE q.${OPEN_JUDGMENT} AND q.state = 'queued' AND e.status = 'skipped' AND e.error_code = '${kind.errorCode}'`
  return [
    bound(`UPDATE executions SET status = 'skipped', error_code = '${kind.errorCode}', finished_at = ?1, updated_at = ?1 WHERE id IN (${closing}) AND ${awaitingJudgment()}`, kind.params),
    bound(kind.event.replace("$CLOSED", closed), kind.params),
    bound(
      `UPDATE judgments SET state = 'done', outcome = '${kind.outcome}', request = NULL, model = ${LAST_MODEL}, cost_nusd = ${SPENT}, lease_until = NULL, finished_at = ?1, updated_at = ?1
WHERE execution_id IN (SELECT q.execution_id ${closed} LIMIT ${CLOSED_PER_TICK})`,
      kind.params,
    ),
  ]
}

const LIMIT_REASON = `CASE WHEN ${USD_OVER} THEN 'usdPerDay' WHEN ${CALLS_OVER} THEN 'callsPerDay' ELSE 'callsPerHookPerDay' END`

function closeLimited(w: Window): Statement[] {
  return closeQueued({
    outcome: "limited",
    errorCode: "judge_limited",
    when: `${JOB_STOPPED} IS NULL AND (${USD_OVER} OR ${CALLS_OVER} OR ${hookOver("q.hook_id")})`,
    params: windowParams(w),
    event: `${STOPPED_EVENT_COLUMNS}
SELECT 'judgment', 'judgment.stopped', 'stopped:' || r.reason || ':' || r.hook_key || ':' || ?7, NULL, NULL, ?1, ?1, NULL,
  json_object('reason', r.reason, 'hookId', nullif(r.hook_key, '-'),
    'limit', CASE r.reason WHEN 'usdPerDay' THEN ?4 / 1e9 WHEN 'callsPerDay' THEN ?5 ELSE ?6 END,
    'used', CASE r.reason WHEN 'usdPerDay' THEN ${USED_NUSD} / 1e9 WHEN 'callsPerDay' THEN ${USED_CALLS} ELSE ${hookCalls("r.hook_key")} END,
    'until', ${ISO(`CASE r.reason WHEN 'callsPerHookPerDay' THEN (SELECT min(c.at) FROM ai_calls c WHERE c.hook_id = r.hook_key AND c.at > ?2) ELSE (SELECT min(at) FROM ai_calls WHERE at > ?2) END + ${USAGE_WINDOW_MS}`)}),
  NULL
FROM (SELECT DISTINCT x.reason, CASE x.reason WHEN 'callsPerHookPerDay' THEN x.hook_id ELSE '-' END AS hook_key
  FROM (SELECT ${LIMIT_REASON} AS reason, q.hook_id $CLOSED) x) r
WHERE true
ON CONFLICT (source, dedup_key) DO NOTHING`,
  })
}

/** reason は ?3 か、止めた理由を読む式 */
function closeUnavailable(now: number, day: string, reason: { sql: string; when: string; param?: string }): Statement[] {
  return closeQueued({
    outcome: "unavailable",
    errorCode: "judge_unavailable",
    when: reason.when,
    params: [now, day, ...(reason.param === undefined ? [] : [reason.param])],
    event: `${STOPPED_EVENT_COLUMNS}
SELECT 'judgment', 'judgment.stopped', 'stopped:' || r.reason || ':-:' || ?2, NULL, NULL, ?1, ?1, NULL,
  json_object('reason', r.reason, 'hookId', NULL, 'limit', NULL, 'used', NULL, 'until', NULL), NULL
FROM (SELECT ${reason.sql} AS reason WHERE EXISTS (SELECT 1 $CLOSED)) r
WHERE r.reason IS NOT NULL
ON CONFLICT (source, dedup_key) DO NOTHING`,
  })
}

// PAUSE の後に流す。until は答えの時刻でなく、下限で延ばした後の next_at を書く
function rateLimitedEvent(now: number): Statement {
  return {
    sql: `${STOPPED_EVENT_COLUMNS}
VALUES ('judgment', 'judgment.stopped', 'stopped:rate_limited:-:' || ?2, NULL, NULL, ?1, ?1, NULL,
  json_object('reason', 'rate_limited', 'hookId', NULL, 'limit', NULL, 'used', NULL, 'until', ${ISO(JOB_PAUSED_UNTIL)}), NULL)
ON CONFLICT (source, dedup_key) DO NOTHING`,
    params: [now, utcDay(now)],
  }
}

// A-1b。取り消された組と期限の切れた組を締める。途中まで呼んでいた判定は、model と費用を写す
const CLOSE_CANCELLED = `UPDATE judgments SET state = 'done', outcome = 'cancelled', request = NULL, model = ${LAST_MODEL}, cost_nusd = ${SPENT}, lease_until = NULL, finished_at = ?1, updated_at = ?1
WHERE execution_id IN (
  SELECT q.execution_id FROM judgments q JOIN executions e ON e.id = q.execution_id
  WHERE q.${OPEN_JUDGMENT} AND e.status <> 'waiting' LIMIT ${CLOSED_PER_TICK})`

const REQUEUE_LAPSED = `UPDATE judgments SET state = 'queued', lease_until = NULL, updated_at = ?1 WHERE ${OPEN_JUDGMENT} AND state = 'calling' AND lease_until < ?1`

const UNSTOP = `UPDATE jobs SET stopped_reason = NULL, stopped_at = NULL, stopped_fingerprint = NULL, updated_at = ?1
WHERE name = '${JUDGE_JOB}' AND stopped_reason IS NOT NULL AND stopped_fingerprint IS NOT ?2`

// A-2。上限を見る文と書く文を1つにする。重なった tick でも、D1 の batch は順に流れるので上限を超えない（5.3）
const RESERVE = `INSERT INTO ai_calls (id, judgment_id, hook_id, at, cost_nusd, state, model)
SELECT ?8, j.execution_id, j.hook_id, ?1, ?3, 'calling', ?9 FROM judgments j
WHERE j.execution_id = (
  SELECT q.execution_id FROM judgments q
  WHERE q.${OPEN_JUDGMENT} AND q.state = 'queued' AND q.due_at <= ?1
    AND EXISTS (SELECT 1 FROM executions e WHERE e.id = q.execution_id AND ${awaitingJudgment("e.")})
    AND ${hookCalls("q.hook_id")} < ?6
  ORDER BY q.due_at LIMIT 1)
AND ${JOB_PAUSED_UNTIL} <= ?1
AND ${JOB_STOPPED} IS NULL
AND ${USED_NUSD} + ?3 <= ?4
AND ${USED_CALLS} < ?5`

// 429 と混雑が続いている間は、止めが明けた tick で1件だけ呼んで、相手が直ったかを見る
const RESERVE_MORE = `${RESERVE}
AND ${JOB_PAUSED_RUN} = 0`

const TAKE = `UPDATE judgments SET state = 'calling', attempts = attempts + 1, lease_until = ?1 + ${JUDGE_LEASE_MS}, updated_at = ?1
WHERE execution_id = (SELECT judgment_id FROM ai_calls WHERE id = ?2) AND state = 'queued'
RETURNING execution_id, hook_id, input, attempts,
  (SELECT definition FROM hook_versions v WHERE v.hook_id = judgments.hook_id AND v.version = judgments.hook_version) AS definition,
  (SELECT json_extract(v.definition, '$.policy.approval') FROM hooks h JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version WHERE h.id = judgments.hook_id) AS current_approval,
  (SELECT resource_id FROM observation_events WHERE id = judgments.event_id) AS resource_id`

const PURGE_LEDGER = `DELETE FROM ai_calls WHERE rowid IN (SELECT rowid FROM ai_calls WHERE at < ?1 ORDER BY at LIMIT ${LEDGER_PURGED_MAX})`

// A-4。答えの無い呼び出しは、費用が掛かったかを応答から読めないので、予約した額を残す（3.5）
const SETTLE = `UPDATE ai_calls SET cost_nusd = coalesce(?3, cost_nusd), state = 'done', model = ?4, input_tokens = ?5, output_tokens = ?6, stop_reason = ?7, ms = ?8, error = ?9, finished_at = ?1
WHERE id = ?2 AND state = 'calling'`

// 429 と混雑は、相手が処理せずに断った答えなので、予約を消して回数と額に数えない（3.5）。数えると、相手が直った後も24時間の窓が空くまで判定が止まる
const CANCEL_CALL = "DELETE FROM ai_calls WHERE id = ?1 AND state = 'calling'"

const STILL_CALLING = "EXISTS (SELECT 1 FROM judgments WHERE execution_id = ?2 AND state = 'calling' AND attempts = ?3)"

// 3.6。判定待ちの行は数えない。窓は、dispatch の COOLDOWN と同じく作った時刻どうしで比べる。判定した時刻から測ると、429 で窓より長く待った組が全部送られる。
// 後に作られて先に送られた実行も数えるので、前と後の両方を見る
const COOLDOWN_AFTER_YES = `UPDATE executions SET status = 'skipped', error_code = 'cooldown', finished_at = ?1, updated_at = ?1
WHERE id = ?2 AND ${awaitingJudgment()} AND ${STILL_CALLING}
  AND EXISTS (SELECT 1 FROM executions x JOIN observation_events o ON o.id = x.event_id
    WHERE x.hook_id = executions.hook_id AND x.created_at > executions.created_at - ?4 AND x.created_at < executions.created_at + ?4 AND x.id <> ?2
      AND x.status IN ('waiting', 'pending', 'sending', 'sent') AND NOT (${awaitingJudgment("x.")})
      AND o.resource_id IS ?5)`

// A-5。承認が要れば、Phase 3 の承認待ちと同じく、今から ANSWER_WITHIN_MS 待つ
const MOVE_YES = `UPDATE executions SET
  status = CASE WHEN ?4 = 1 THEN 'waiting' ELSE 'pending' END,
  approval = CASE WHEN ?4 = 1 THEN 'pending' ELSE NULL END,
  due_at = CASE WHEN ?4 = 1 THEN ?5 ELSE max(?1, coalesce((SELECT paused_until FROM hooks WHERE id = executions.hook_id), 0)) END,
  expires_at = CASE WHEN ?4 = 1 THEN ?5 ELSE expires_at END,
  request = (SELECT request FROM judgments WHERE execution_id = ?2),
  updated_at = ?1
WHERE id = ?2 AND ${awaitingJudgment()} AND ${STILL_CALLING}`

const CLOSE_YES = `UPDATE judgments SET state = 'done',
  outcome = CASE WHEN (SELECT request IS NOT NULL OR error_code IS 'cooldown' FROM executions WHERE id = ?2) THEN 'yes' ELSE 'cancelled' END,
  reason = ?4, request = NULL, model = ?5, cost_nusd = ${SPENT}, error = NULL, lease_until = NULL, finished_at = ?1, updated_at = ?1
WHERE execution_id = ?2 AND state = 'calling' AND attempts = ?3`

const SKIP_EXECUTION = `UPDATE executions SET status = 'skipped', error_code = ?4, finished_at = ?1, updated_at = ?1
WHERE id = ?2 AND ${awaitingJudgment()} AND ${STILL_CALLING}`

const CLOSE_OTHER = `UPDATE judgments SET state = 'done',
  outcome = CASE WHEN (SELECT error_code IS ?4 FROM executions WHERE id = ?2) THEN ?5 ELSE 'cancelled' END,
  reason = ?6, request = NULL, model = ?7, cost_nusd = ${SPENT}, error = ?8, lease_until = NULL, finished_at = ?1, updated_at = ?1
WHERE execution_id = ?2 AND state = 'calling' AND attempts = ?3`

// 429 と鍵の誤りは、この判定の失敗ではないので、回数を戻す
const REQUEUE = `UPDATE judgments SET state = 'queued', attempts = attempts - ?5, due_at = coalesce(?4, due_at), lease_until = NULL, error = ?6, updated_at = ?1
WHERE execution_id = ?2 AND state = 'calling' AND attempts = ?3`

// 予約を消すと上限が呼び出しの数を抑えなくなるので、retry-after が短くても、続けて止めるたびに下限を延ばす
const PAUSE_FLOOR = `CASE WHEN jobs.failures = 0 THEN 0 ELSE min(${JUDGE_PAUSE_STEP_MS} * (1 << min(jobs.failures - 1, 3)), ${JUDGE_PAUSE_FLOOR_MAX_MS}) END`
const PAUSE = `INSERT INTO jobs (name, next_at, failures, last_error, updated_at) VALUES ('${JUDGE_JOB}', ?2, 1, ?3, ?1)
ON CONFLICT(name) DO UPDATE SET next_at = max(coalesce(jobs.next_at, 0), excluded.next_at, ?1 + ${PAUSE_FLOOR}), failures = jobs.failures + 1,
  last_error = excluded.last_error, updated_at = excluded.updated_at`

const RESUME = `UPDATE jobs SET failures = 0, updated_at = ?1 WHERE name = '${JUDGE_JOB}' AND failures > 0`

const STOP = `INSERT INTO jobs (name, stopped_reason, stopped_at, stopped_fingerprint, last_error, updated_at) VALUES ('${JUDGE_JOB}', ?2, ?1, ?3, ?4, ?1)
ON CONFLICT(name) DO UPDATE SET stopped_reason = excluded.stopped_reason, stopped_at = excluded.stopped_at, stopped_fingerprint = excluded.stopped_fingerprint,
  last_error = excluded.last_error, updated_at = excluded.updated_at`

type Taken = { execution_id: string; hook_id: string; input: string; attempts: number; definition: string | null; current_approval: number | null; resource_id: string | null }

const ledgerId = () => `c_${crypto.randomUUID().replaceAll("-", "")}`

async function ask(judge: Judge, input: JudgeInput, now: () => number): Promise<{ answer: JudgeAnswer; ms: number }> {
  const started = now()
  let answer: JudgeAnswer
  try {
    answer = await judge.judge(input, AbortSignal.timeout(JUDGE_TIMEOUT_MS))
  } catch (error) {
    // 文は鍵や応答の一部を含みうるので、型の名前だけを残す
    answer = { kind: "retry", detail: `Judge が ${error instanceof Error ? error.name : "値"} を投げた` }
  }
  return { answer, ms: now() - started }
}

const usageOf = (answer: JudgeAnswer) => ("usage" in answer ? answer.usage : null)
const detailOf = (answer: JudgeAnswer) => ("detail" in answer ? firstChars(answer.detail, ERROR_MAX_CHARS) : null)

function settleCall(settings: JudgeSettings, ledger: string, answer: JudgeAnswer, ms: number, now: number): Statement {
  if (answer.kind === "paused") return { sql: CANCEL_CALL, params: [ledger] }
  const usage = usageOf(answer)
  return {
    sql: SETTLE,
    params: [
      now,
      ledger,
      usage ? costOf(usage, settings.price) : null,
      settings.judge.model,
      usage?.inputTokens ?? null,
      usage?.outputTokens ?? null,
      "stopReason" in answer ? answer.stopReason : null,
      ms,
      detailOf(answer),
    ],
  }
}

/** 精算した後の、判定と実行の行の書き方（3.4と3.5の表） */
function closeStatements(deps: HookDeps, settings: JudgeSettings, taken: Taken, answer: JudgeAnswer, fingerprint: string, now: number): Statement[] {
  const settled = outcomeOf(answer, taken.attempts)
  const key = [now, taken.execution_id, taken.attempts]
  const detail = detailOf(answer)
  switch (settled.kind) {
    case "again":
      return [{ sql: REQUEUE, params: [...key, now + settled.afterMs, 0, detail] }]
    case "paused":
      return [{ sql: REQUEUE, params: [...key, null, 1, detail] }]
    case "stopped":
      return [{ sql: REQUEUE, params: [...key, null, 1, detail] }, { sql: STOP, params: [now, settled.reason, fingerprint, detail] }]
    case "done": {
      const reason = answer.kind === "answer" ? firstChars(answer.reason, REASON_MAX_CHARS) : null
      if (settled.outcome !== "yes")
        return [
          { sql: SKIP_EXECUTION, params: [...key, settled.errorCode] },
          { sql: CLOSE_OTHER, params: [...key, settled.errorCode, settled.outcome, reason, settings.judge.model, detail] },
        ]
      const definition = taken.definition === null ? null : (JSON.parse(taken.definition) as HookDefinition)
      const asks = definition !== null && (needsApproval(definition, deps.targets, deps.notify) || taken.current_approval === 1)
      const cooldown = definition?.policy?.cooldownMinutes
      return [
        ...(cooldown === undefined ? [] : [{ sql: COOLDOWN_AFTER_YES, params: [...key, cooldown * MINUTE, taken.resource_id] }]),
        { sql: MOVE_YES, params: [...key, asks ? 1 : 0, now + ANSWER_WITHIN_MS] },
        { sql: CLOSE_YES, params: [...key, reason, settings.judge.model] },
        ...(asks ? openApproval(taken.execution_id, now) : []),
      ]
    }
  }
}

function reservation(deps: HookDeps, settings: JudgeSettings | null, fingerprint: string | null, now: number): { statements: Statement[]; ledgers: { id: string; at: number }[] } {
  const day = utcDay(now)
  const statements: Statement[] = []
  if (settings && fingerprint !== null) statements.push({ sql: UNSTOP, params: [now, fingerprint] })
  statements.push({ sql: CLOSE_CANCELLED, params: [now] }, { sql: REQUEUE_LAPSED, params: [now] })
  const ledgers: { id: string; at: number }[] = []
  if (settings) {
    const w: Window = {
      now,
      since: now - USAGE_WINDOW_MS,
      ceiling: costCeiling(settings.price),
      usdPerDay: nanoUsd(settings.limits.usdPerDay),
      callsPerDay: settings.limits.callsPerDay,
      callsPerHookPerDay: settings.limits.callsPerHookPerDay,
      day,
    }
    for (let i = 0; i < JUDGMENTS_PER_TICK; i++) {
      const id = ledgerId()
      statements.push({ sql: i === 0 ? RESERVE : RESERVE_MORE, params: [...windowParams(w), id, settings.judge.model] })
      ledgers.push({ id, at: statements.length })
      statements.push({ sql: TAKE, params: [now, id] })
    }
    statements.push(...closeUnavailable(now, day, { sql: JOB_STOPPED, when: `${JOB_STOPPED} IS NOT NULL` }), ...closeLimited(w))
  } else {
    statements.push(...closeUnavailable(now, day, { sql: "?3", when: "1", param: "unconfigured" satisfies StopReason }))
  }
  statements.push({ sql: PURGE_LEDGER, params: [now - LEDGER_KEPT_MS] }, purgeJudgmentInputs(now))
  return { statements, ledgers }
}

/** tick の judge の段（3.4）。予約の batch、判定ごとに1回の呼び出し、結果の batch の順に行う */
export async function runJudgments(exec: Executor, deps: HookDeps): Promise<void> {
  const settings = deps.judge ?? null
  const fingerprint = settings ? await settings.fingerprint() : null
  const { statements, ledgers } = reservation(deps, settings, fingerprint, deps.now())
  const results = await exec.batch(statements)
  const taken = ledgers.flatMap(({ id, at }) => (results[at].rows as Taken[]).map((row) => ({ ledger: id, row })))
  if (!settings || fingerprint === null || taken.length === 0) return
  const answers = await Promise.all(taken.map(({ row }) => ask(settings.judge, JSON.parse(row.input) as JudgedInput, deps.now)))
  const now = deps.now()
  await exec.batch([
    ...taken.map(({ ledger }, i) => settleCall(settings, ledger, answers[i].answer, answers[i].ms, now)),
    ...taken.flatMap(({ row }, i) => closeStatements(deps, settings, row, answers[i].answer, fingerprint, now)),
    ...pauseOrResume(answers.map((a) => a.answer), now),
  ])
}

// PAUSE を答えごとに流すと、同じ tick の2件の 429 で下限が2段延びる
function pauseOrResume(answers: JudgeAnswer[], now: number): Statement[] {
  const paused = answers.flatMap((answer) => (answer.kind === "paused" ? [answer] : []))
  if (paused.length === 0) return [{ sql: RESUME, params: [now] }]
  const until = Math.max(...paused.map((answer) => answer.until))
  return [{ sql: PAUSE, params: [now, until, detailOf(paused[0])] }, rateLimitedEvent(now)]
}

const RESERVE_TEST = `INSERT INTO ai_calls (id, judgment_id, hook_id, at, cost_nusd, state, model)
SELECT ?8, NULL, ?9, ?1, ?3, 'calling', ?10
WHERE ?3 <= ?11
AND ${JOB_PAUSED_UNTIL} <= ?1
AND ${JOB_STOPPED} IS NULL
AND ${USED_NUSD} + ?3 <= ?4
AND ${USED_CALLS} < ?5
AND ${hookCalls("?9")} < ?6
AND (SELECT count(*) FROM ai_calls WHERE at > ?2 AND judgment_id IS NULL) < ?12`

const TEST_REFUSAL = `SELECT ${JOB_PAUSED_UNTIL} AS paused_until, ${JOB_STOPPED} AS stopped_reason`

/** POST /api/hooks/:id/test の judge: true。台帳に worstCost で予約して1回呼ぶ。judgments と executions には書かない */
export async function judgeOnce(exec: Executor, deps: HookDeps, input: JudgedInput, hookId: string): Promise<{ ok: true; answer: JudgeAnswer; costNusd: number } | { ok: false; errorCode: ErrorCode; error: string }> {
  const settings = deps.judge ?? null
  if (!settings) return { ok: false, errorCode: "judge_unavailable", error: "設定の ai と secret の AI_API_KEY が両方そろうまで、AI を呼ばない" }
  const fingerprint = await settings.fingerprint()
  const now = deps.now()
  const id = ledgerId()
  const worst = worstCost(input, settings.price)
  const { limits } = settings
  const w: Window = { now, since: now - USAGE_WINDOW_MS, ceiling: worst, usdPerDay: nanoUsd(limits.usdPerDay), callsPerDay: limits.callsPerDay, callsPerHookPerDay: limits.callsPerHookPerDay, day: utcDay(now) }
  const [, reserved, state] = await exec.batch([
    { sql: UNSTOP, params: [now, fingerprint] },
    { sql: RESERVE_TEST, params: [...windowParams(w), id, hookId, settings.judge.model, nanoUsd(limits.usdPerCall), limits.testCallsPerDay] },
    { sql: TEST_REFUSAL, params: [] },
  ])
  if (reserved.changes === 0) {
    const job = state.rows[0] as { paused_until: number; stopped_reason: string | null }
    if (job.stopped_reason !== null) return { ok: false, errorCode: "judge_unavailable", error: `AI の判定を止めている: ${job.stopped_reason}。設定の ai か鍵を直すと戻る` }
    if (job.paused_until > now) return { ok: false, errorCode: "judge_unavailable", error: `AI の相手が混んでいるので、${new Date(job.paused_until).toISOString()} まで呼ばない` }
    return { ok: false, errorCode: "judge_limited", error: "AI の判定の上限に達した。GET /api/ai で使った回数と額を読める" }
  }
  const { answer, ms } = await ask(settings.judge, input, deps.now)
  const after = deps.now()
  const settled = outcomeOf(answer, 1)
  await exec.batch([
    settleCall(settings, id, answer, ms, after),
    ...(settled.kind === "paused" ? [{ sql: PAUSE, params: [after, settled.until, detailOf(answer)] }, rateLimitedEvent(after)] : []),
    ...(settled.kind === "stopped" ? [{ sql: STOP, params: [after, settled.reason, fingerprint, detailOf(answer)] }] : []),
  ])
  const usage = usageOf(answer)
  return { ok: true, answer, costNusd: settled.kind === "paused" ? 0 : ((usage && costOf(usage, settings.price)) ?? worst) }
}

export type TestLimit = "testCallsPerDay" | "callsPerDay" | "callsPerHookPerDay"
/** by は、残りがいちばん少ない上限 */
export type TestCallsLeft = { left: number; by: TestLimit }

/** /test の judge で、あと何回 AI を呼べるか。RESERVE_TEST の回数の条件と同じ数え方をする。hookCalls が null なら Hook ごとの上限は見ない。額、止め、待ちは見ない */
export function testCallsLeft(limits: Pick<JudgeLimits, TestLimit>, used: { calls: number; testCalls: number; hookCalls: number | null }): TestCallsLeft {
  const rests: TestCallsLeft[] = [
    { by: "testCallsPerDay", left: limits.testCallsPerDay - used.testCalls },
    { by: "callsPerDay", left: limits.callsPerDay - used.calls },
    ...(used.hookCalls === null ? [] : [{ by: "callsPerHookPerDay" as const, left: limits.callsPerHookPerDay - used.hookCalls }]),
  ]
  const least = rests.reduce((a, b) => (b.left < a.left ? b : a))
  return { ...least, left: Math.max(0, least.left) }
}

/** 直近24時間に、この Hook で呼んだ回数。testCallsLeft の hookCalls */
export async function readHookCalls(exec: Executor, hookId: string, now: number): Promise<number> {
  const [result] = await exec.batch([{ sql: "SELECT count(*) AS n FROM ai_calls WHERE hook_id = ? AND at > ?", params: [hookId, now - USAGE_WINDOW_MS] }])
  return (result.rows[0] as { n: number }).n
}

/** 直近24時間。testCalls は calls に含む */
export type Usage ={ calls: number; testCalls: number; costNusd: number; pausedUntil: number | null; stopped: { reason: string; at: number } | null }

export async function readUsage(exec: Executor, now: number): Promise<Usage> {
  const [counted, jobs] = await exec.batch([
    { sql: "SELECT count(*) AS calls, coalesce(sum(judgment_id IS NULL), 0) AS testCalls, coalesce(sum(cost_nusd), 0) AS costNusd FROM ai_calls WHERE at > ?", params: [now - USAGE_WINDOW_MS] },
    { sql: "SELECT next_at, stopped_reason, stopped_at FROM jobs WHERE name = ?", params: [JUDGE_JOB] },
  ])
  const { calls, testCalls, costNusd } = counted.rows[0] as { calls: number; testCalls: number; costNusd: number }
  const job = jobs.rows[0] as { next_at: number | null; stopped_reason: string | null; stopped_at: number | null } | undefined
  return {
    calls,
    testCalls,
    costNusd,
    pausedUntil: job?.next_at != null && job.next_at > now ? job.next_at : null,
    stopped: job?.stopped_reason != null && job.stopped_at != null ? { reason: job.stopped_reason, at: job.stopped_at } : null,
  }
}
