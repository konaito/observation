import type { Executor, Statement } from "../types"
import { classify } from "./classify"
import { fillPath, fillSecrets, masker, PATH_SECRET_RULE, requestMasker, UNTRUSTED_HEADER, untrustedHeader } from "./template"
import { type AcceptedRun, acceptedRun, nextCheckAt } from "./track"
import { ACTIVE, type ErrorCode, type ExecutionStatus, type HookDeps, type PreparedRequest, type Track } from "./types"

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE

// 判定の段に問い合わせ2回と外への要求2回を回すため、8から減らした。1時間に300件の上限は変わらない（docs/design/phase-5-ai.md の12章）
export const SENDS_PER_TICK = 6
export const PARALLEL_SENDS = 3
export const RELEASE_PER_TICK = SENDS_PER_TICK
export const START_WITHIN_MS = 40 * SECOND
export const LEASE_MS = 30 * SECOND
export const SEND_TIMEOUT_MS = 10 * SECOND
export const RESPONSE_READ_BYTES = 64 * 1024
export const EXCERPT_CHARS = 2000
export const RETRY_DELAYS_MS = [MINUTE, 5 * MINUTE]
export const STOP_AFTER_FAILURES = 3
export const HOURLY_DEFAULT = 20
export const HOURLY_TOTAL = 300
const ERROR_CHARS = 500

type Claimed = { id: string; hook_id: string; attempts: number; max_attempts: number; request: string | null; error: string | null; lease_until: number; started_at: number; approval: string | null }

type Outcome = {
  status: Extract<ExecutionStatus, "sent" | "pending" | "failed">
  errorCode: ErrorCode | null
  error: string | null
  responseStatus: number | null
  excerpt: string | null
  dueAt: number | null
  pausedUntil: number | null
  refund: 0 | 1
  /** sent のときの応答の本文。秘密の値を伏せる前の値なので、このまま保存しない */
  received?: string
}

type Tracked = { track: string | null; stop_on_run_failures: number | null }

export type Delivery = { kind: "config"; error: string } | { kind: "failure"; error: string } | { kind: "response"; status: number; headers: Headers; text: string }

export const LOST = `UPDATE executions SET status = 'failed', error_code = 'lost', finished_at = ?, updated_at = ?
WHERE ${ACTIVE} AND due_at <= ? AND status = 'sending' AND lease_until < ? AND attempts >= max_attempts RETURNING id, hook_id`

export const EXPIRED = `UPDATE executions SET status = 'expired', finished_at = ?, updated_at = ?
WHERE ${ACTIVE} AND due_at <= ? AND expires_at <= ? AND (status <> 'sending' OR lease_until < ?)`

// EXPIRED と同じ batch で、その直前に流す。track のある実行は、読み取りの段が execution.failed にするので書かない
const EXPIRED_EVENT = `INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth)
SELECT 'execution', 'execution.expired', e.id || ':expired:' || ?1, o.resource_id, NULL, ?1, ?1, NULL,
  json_object('executionId', e.id, 'hookId', e.hook_id, 'hookName', json_extract(v.definition, '$.name'),
    'status', 'expired', 'runState', NULL, 'runId', NULL, 'url', NULL, 'artifactUrls', json('[]'), 'error', e.error, 'responseStatus', e.response_status, 'count', 1),
  NULL, e.id, e.depth + 1
FROM executions e
LEFT JOIN observation_events o ON o.id = e.event_id
JOIN hook_versions v ON v.hook_id = e.hook_id AND v.version = e.hook_version
WHERE e.${ACTIVE} AND e.due_at <= ?1 AND e.expires_at <= ?1 AND (e.status <> 'sending' OR e.lease_until < ?1) AND e.check_at IS NULL
ON CONFLICT(source, dedup_key) DO NOTHING`

const STARTED = `SELECT hook_id FROM executions WHERE started_at > ? LIMIT ${HOURLY_TOTAL + 1}`

const LIMITS = `SELECT h.id, json_extract(v.definition, '$.policy.maxPerHour') AS max_per_hour, h.paused_until
FROM hooks h JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version WHERE h.enabled = 1`

export const claimSql = (overHourlyLimit: number) => `UPDATE executions SET status = 'sending', attempts = attempts + 1, lease_until = ?, started_at = coalesce(started_at, ?), updated_at = ?
WHERE id = (
  SELECT e.id FROM executions e JOIN hooks h ON h.id = e.hook_id
  WHERE e.${ACTIVE} AND e.due_at <= ? AND e.expires_at > ?
    AND (e.status = 'pending' OR (e.status = 'sending' AND e.lease_until < ? AND e.attempts < e.max_attempts))
    AND h.enabled = 1 AND coalesce(h.paused_until, 0) <= ?
    AND NOT EXISTS (SELECT 1 FROM executions b
      WHERE b.${ACTIVE} AND b.hook_id = e.hook_id AND b.due_at <= ? AND b.status = 'sending' AND b.lease_until >= ?)
    ${overHourlyLimit > 0 ? `AND (e.started_at IS NOT NULL OR e.hook_id NOT IN (${Array(overHourlyLimit).fill("?").join(", ")}))` : ""}
  ORDER BY e.due_at, e.event_id LIMIT 1)
RETURNING id, hook_id, attempts, max_attempts, request, error, lease_until, started_at, approval`

const CLAIMED_TRACK = `,
  (SELECT json_extract(v.definition, '$.action.track') FROM hook_versions v WHERE v.hook_id = executions.hook_id AND v.version = executions.hook_version) AS track,
  (SELECT json_extract(v.definition, '$.policy.stopOnRunFailures') FROM hook_versions v WHERE v.hook_id = executions.hook_id AND v.version = executions.hook_version) AS stop_on_run_failures`

// 取り直された実行は attempts と lease_until が変わる。遅れて戻った tick の結果で書き換えない
const writeResult = (run: string) => `UPDATE executions SET status = ?1, response_status = ?2, response_excerpt = ?3, error_code = ?4, error = ?5,
  due_at = coalesce(?6, due_at), attempts = ?7, lease_until = NULL, finished_at = ?8, updated_at = ?9${run}
WHERE id = ?10 AND status = 'sending' AND attempts = ?11 AND lease_until = ?12`
const WRITE_RESULT = writeResult("")
const WRITE_ACCEPTED_RUN = writeResult(", run_id = ?13, run_state = ?14, result = ?15, check_at = ?16")

const STOPS_NOW = `?2 = 1 AND enabled = 1 AND consecutive_failures + 1 >= ${STOP_AFTER_FAILURES}`
const countFailure = (whenSent: string) => `UPDATE hooks SET
  consecutive_failures = CASE WHEN ?1 = 'sent' THEN ${whenSent} ELSE consecutive_failures + ?2 END,
  paused_until = coalesce(?3, paused_until),
  enabled = CASE WHEN ${STOPS_NOW} THEN 0 ELSE enabled END,
  stopped_reason = CASE WHEN ${STOPS_NOW} THEN 'consecutive_failures' ELSE stopped_reason END,
  stopped_at = CASE WHEN ${STOPS_NOW} THEN ?4 ELSE stopped_at END
WHERE id = ?5 AND (?1 <> 'pending' OR ?3 IS NOT NULL)`
const COUNT_FAILURE = countFailure("0")
// track の結果で数える。読み取りの段が、結果を書く文より前に流す。取ったときの check_at が残っていれば、この tick が結果を書く。
// 同じ鍵の Event が既にあれば、結果の Event は書かれないので数えない。409 で同じ仕事を追う2つ目の実行は、ここで外れる
const RUN_STOPS = `?1 = 1 AND consecutive_failures + 1 >= ${STOP_AFTER_FAILURES}`
export const COUNT_RUN = `UPDATE hooks SET
  consecutive_failures = CASE WHEN ?1 = 1 THEN consecutive_failures + 1 ELSE 0 END,
  enabled = CASE WHEN ${RUN_STOPS} THEN 0 ELSE enabled END,
  stopped_reason = CASE WHEN ${RUN_STOPS} THEN 'consecutive_run_failures' ELSE stopped_reason END,
  stopped_at = CASE WHEN ${RUN_STOPS} THEN ?2 ELSE stopped_at END
WHERE id = ?3 AND enabled = 1
  AND EXISTS (SELECT 1 FROM executions WHERE id = ?5 AND status = 'sent' AND check_at = ?6)
  AND NOT EXISTS (SELECT 1 FROM observation_events WHERE source = 'execution' AND dedup_key = ?4)`

// 同じ batch の1つ目の文がこの実行を書いたときだけ数える。時刻が偶然そろっても、取り直した側の行は attempts か status が違う
const WROTE_RESULT = `
  AND EXISTS (SELECT 1 FROM executions WHERE id = ?6 AND status = ?1 AND error_code IS ?7 AND attempts = ?8 AND updated_at = ?4 AND lease_until IS NULL)`
const AFTER_RESULT = `${COUNT_FAILURE}${WROTE_RESULT}`
// 仕事の結果で数える Hook で受け付けを0に戻すと、受け付けで0、仕事の失敗で1をくり返し、止めるところまで数えない
const AFTER_RESULT_RUN_DECIDES = `${countFailure("consecutive_failures")}${WROTE_RESULT}`
const AFTER_LOST = `${COUNT_FAILURE}
  AND EXISTS (SELECT 1 FROM executions WHERE id = ?6 AND status = 'failed' AND error_code = ?7 AND finished_at = ?4)`

// 止めた batch でだけ1行が入る。人が止めた Hook は stopped_reason が null、前に止まった Hook は stopped_at が違う
const STOPPED_EVENT = `INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload)
SELECT 'hook', 'hook.stopped', h.id || ':' || h.stopped_at, 'hook:' || h.id, NULL, h.stopped_at, h.stopped_at, NULL,
  json_object('hookId', h.id, 'name', json_extract(v.definition, '$.name'), 'version', h.version, 'reason', h.stopped_reason,
    'consecutiveFailures', h.consecutive_failures, 'executionId', ?1, 'errorCode', ?2),
  NULL
FROM hooks h JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version
WHERE h.id = ?3 AND h.enabled = 0 AND h.stopped_at = ?4 AND h.stopped_reason IS NOT NULL
ON CONFLICT(source, dedup_key) DO NOTHING`

export const CANCEL = `UPDATE executions SET status = 'cancelled', error_code = ?1, finished_at = ?2, updated_at = ?2
WHERE ${ACTIVE} AND hook_id = ?3 AND status <> 'sending' AND (SELECT enabled FROM hooks WHERE id = ?3) = 0`

// 送れない pending を、送る時刻の来た行の索引の範囲から外す（docs/design/phase-2-hooks.md の7.2、8.3）。
// paused_until へ送ると、429 が続く間、止めた時刻が来るたびに溜まった全部を書き換える（#55）
const HOLD_PAUSED = `UPDATE executions SET due_at = expires_at, updated_at = ?2
WHERE ${ACTIVE} AND hook_id = ?3 AND status = 'pending' AND due_at < ?1 AND due_at < expires_at
  AND EXISTS (SELECT 1 FROM executions WHERE id = ?4 AND status = 'pending' AND error_code = 'limited' AND attempts = ?5 AND updated_at = ?2 AND lease_until IS NULL)`

// 止め置いた行を戻すのは、429 を受けた行を宛先が受け付けた後にする。戻した行が送られずに残っている数も、Hook ごとに区切る（7.2）。
// 区切りを全部の Hook で1つにすると、先に並んだ Hook が毎回取り、ほかの Hook の送信が遅れる
const RELEASE_HELD = `UPDATE executions SET due_at = ?2, updated_at = ?1
WHERE id IN (
  SELECT id FROM executions
  WHERE ${ACTIVE} AND hook_id = ?3 AND status = 'pending' AND due_at > ?1 AND due_at = expires_at
    AND EXISTS (SELECT 1 FROM hooks WHERE id = ?3 AND enabled = 1 AND paused_until = ?2)
    AND NOT EXISTS (SELECT 1 FROM executions b
      WHERE b.${ACTIVE} AND b.hook_id = ?3 AND b.status IN ('pending', 'sending') AND b.due_at <= ?2 AND b.error_code = 'limited')
    AND (SELECT count(*) FROM executions b
      WHERE b.${ACTIVE} AND b.hook_id = ?3 AND b.status IN ('pending', 'sending') AND b.due_at <= ?2) < ${RELEASE_PER_TICK}
  ORDER BY due_at LIMIT ${RELEASE_PER_TICK})`

const HOURLY_STOP = `UPDATE hooks SET enabled = 0, stopped_reason = 'hourly_limit', stopped_at = ?1
WHERE id = ?2 AND enabled = 1
  AND EXISTS (SELECT 1 FROM executions WHERE ${ACTIVE} AND hook_id = ?2 AND status = 'pending' AND due_at <= ?1 AND started_at IS NULL)`

export function stopStatements(hookId: string, now: number, cause: { executionId: string; errorCode: ErrorCode | null } | null, cancelCode: ErrorCode): Statement[] {
  return [
    { sql: STOPPED_EVENT, params: [cause?.executionId ?? null, cause?.errorCode ?? null, hookId, now] },
    { sql: CANCEL, params: [cancelCode, now, hookId] },
  ]
}

const describe = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error))
export const firstChars = (text: string, count: number) => Array.from(text).slice(0, count).join("")

async function readBody(response: Response, aborted: Promise<never>): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ""
  const decoder = new TextDecoder()
  let text = ""
  let bytes = 0
  try {
    while (bytes < RESPONSE_READ_BYTES) {
      const { done, value } = await Promise.race([reader.read(), aborted])
      if (done) break
      const chunk = value.subarray(0, RESPONSE_READ_BYTES - bytes)
      bytes += chunk.length
      text += decoder.decode(chunk, { stream: true })
    }
    return text + decoder.decode()
  } finally {
    reader.cancel().catch(() => {})
  }
}

export async function deliver(request: PreparedRequest, executionId: string, deps: Pick<HookDeps, "targets" | "secrets" | "fetch">, timeoutMs = SEND_TIMEOUT_MS): Promise<Delivery> {
  const target = Object.hasOwn(deps.targets, request.target) ? deps.targets[request.target] : undefined
  if (!target) return { kind: "config", error: `宛先 ${request.target} が設定に無い` }
  const secrets = Object.hasOwn(deps.secrets, request.target) ? deps.secrets[request.target] : {}
  const path = fillPath(request.path, secrets)
  const filled = fillSecrets(request.headers, secrets)
  const missing = new Set([...(path.ok ? [] : path.missing), ...(filled.ok ? [] : filled.missing)])
  if (!filled.ok || missing.size > 0) return { kind: "config", error: `HOOK_SECRETS の ${request.target} に ${[...missing].join(", ")} が無い` }
  if (!path.ok) return { kind: "config", error: `HOOK_SECRETS の ${request.target} の ${path.refused.join(", ")} は path に入れられない。${PATH_SECRET_RULE}` }
  const url = URL.parse(path.path, target.origin)
  if (url?.origin !== target.origin) return { kind: "config", error: `組み立てた URL の origin が宛先 ${request.target} と違う` }
  const headers = new Headers({ "content-type": "application/json", "user-agent": "observation", "idempotency-key": executionId, "x-observation-execution": executionId })
  try {
    for (const [name, value] of Object.entries(filled.headers)) headers.set(name, value)
    if (request.untrusted?.length) headers.set(UNTRUSTED_HEADER, untrustedHeader(request.untrusted))
  } catch {
    return { kind: "config", error: "header に使えない名前か値がある" }
  }
  const controller = new AbortController()
  const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }))
  aborted.catch(() => {})
  const timer = setTimeout(() => controller.abort(new DOMException(`${timeoutMs} ミリ秒で応答が終わらなかった`, "TimeoutError")), timeoutMs)
  try {
    // 転送を追うと、宛先の一覧に無い相手へ秘密の値の入った header を送る（6.1）
    const init: RequestInit = { method: request.method, headers, redirect: "manual", signal: controller.signal }
    if (request.body !== null) init.body = JSON.stringify(request.body)
    const fetching = deps.fetch(url.href, init)
    fetching.catch(() => {})
    const response = await Promise.race([fetching, aborted])
    const text = await readBody(response, aborted)
    return { kind: "response", status: response.status, headers: response.headers, text }
  } catch (error) {
    return { kind: "failure", error: describe(controller.signal.aborted ? controller.signal.reason : error) }
  } finally {
    clearTimeout(timer)
  }
}

export function parseRequest(text: string): PreparedRequest | null {
  try {
    const value = JSON.parse(text) as PreparedRequest
    return typeof value?.target === "string" && typeof value.path === "string" && typeof value.method === "string" && typeof value.headers === "object" && value.headers !== null ? { ...value, acceptStatus: value.acceptStatus ?? [] } : null
  } catch {
    return null
  }
}

const failed = (errorCode: ErrorCode, error: string | null, response: { status: number | null; excerpt: string | null } = { status: null, excerpt: null }): Outcome => ({
  status: "failed",
  errorCode,
  error,
  responseStatus: response.status,
  excerpt: response.excerpt,
  dueAt: null,
  pausedUntil: null,
  refund: 0,
})

// 承認が要るかを決める所が増えても、送る所はここ1つなので、最後にもう一度見る（docs/design/phase-3-executions.md の6.2）
const lacksApproval = (request: PreparedRequest, claimed: Claimed, deps: HookDeps) =>
  Object.hasOwn(deps.targets, request.target) && deps.targets[request.target].approval === true && claimed.approval !== "approved"

async function attempt(claimed: Claimed, deps: HookDeps): Promise<Outcome> {
  if (claimed.request === null) return failed("template", claimed.error)
  const request = parseRequest(claimed.request)
  if (request === null) return failed("config", "request を読めない")
  if (lacksApproval(request, claimed, deps)) return failed("approval_required", `宛先 ${request.target} は人の承認が要るが、この実行は承認されていない`)
  const delivery = await deliver(request, claimed.id, deps)
  const mask = requestMasker(request, deps.secrets)
  if (delivery.kind === "config") return failed("config", mask(delivery.error))
  const now = deps.now()
  const response =
    delivery.kind === "response" ? { status: delivery.status, excerpt: firstChars(mask(delivery.text), EXCERPT_CHARS) || null } : { status: null, excerpt: null }
  const error = delivery.kind === "failure" ? firstChars(mask(delivery.error), ERROR_CHARS) : null
  const kind = classify(response.status, delivery.kind === "response" ? delivery.headers : null, request.acceptStatus, now)
  const base = { error, responseStatus: response.status, excerpt: response.excerpt }
  switch (kind.kind) {
    case "sent":
      return { ...base, status: "sent", errorCode: null, dueAt: null, pausedUntil: null, refund: 0, received: delivery.kind === "response" ? delivery.text : "" }
    case "limited":
      return { ...base, status: "pending", errorCode: "limited", dueAt: kind.until, pausedUntil: kind.until, refund: 1 }
    case "rejected":
      return failed("rejected", error, response)
    case "transient": {
      if (claimed.attempts >= claimed.max_attempts) return failed("transient", error, response)
      const delay = RETRY_DELAYS_MS[Math.min(claimed.attempts, RETRY_DELAYS_MS.length) - 1]
      return { ...base, status: "pending", errorCode: "transient", dueAt: Math.max(now + delay, kind.notBefore ?? 0), pausedUntil: null, refund: 0 }
    }
  }
}

function runOf({ track }: Tracked, { status, responseStatus, received }: Outcome, mask: (text: string) => string): AcceptedRun | null {
  if (track === null || status !== "sent" || responseStatus === null || received === undefined) return null
  return acceptedRun(JSON.parse(track) as Track, responseStatus, received, mask)
}

// id の無い仕事は読む先が無い。次の tick が、決めた状態のまま結果の Event にする
const runParams = ({ runId, runState, result }: AcceptedRun, now: number) => [runId, runState, JSON.stringify(result), runId === null ? now : nextCheckAt(now, now)]

function resultStatements(claimed: Claimed & Tracked, outcome: Outcome, run: AcceptedRun | null, now: number): { statements: Statement[]; stoppedEventAt: number | null } {
  const attempts = claimed.attempts - outcome.refund
  // 宛先を承認必須にした設定を出し直しただけで Hook を止めない（docs/design/phase-3-executions.md の6.2）
  const countsAsFailure = outcome.status === "failed" && outcome.errorCode !== "approval_required" ? 1 : 0
  const statements: Statement[] = [
    {
      sql: run === null ? WRITE_RESULT : WRITE_ACCEPTED_RUN,
      params: [
        outcome.status,
        outcome.responseStatus,
        outcome.excerpt,
        outcome.errorCode,
        outcome.error,
        outcome.dueAt,
        attempts,
        outcome.status === "pending" ? null : now,
        now,
        claimed.id,
        claimed.attempts,
        claimed.lease_until,
        ...(run === null ? [] : runParams(run, now)),
      ],
    },
    {
      sql: claimed.stop_on_run_failures === 1 ? AFTER_RESULT_RUN_DECIDES : AFTER_RESULT,
      params: [outcome.status, countsAsFailure, outcome.pausedUntil, now, claimed.hook_id, claimed.id, outcome.errorCode, attempts],
    },
  ]
  // 取り消しの文は Hook が有効でもその Hook の動いている行を全部たどるので、失敗のときだけ入れる（15.6）
  const stoppedEventAt = countsAsFailure ? statements.length : null
  if (countsAsFailure) statements.push(...stopStatements(claimed.hook_id, now, { executionId: claimed.id, errorCode: outcome.errorCode ?? "rejected" }, "hook_stopped"))
  if (outcome.pausedUntil !== null) statements.push({ sql: HOLD_PAUSED, params: [outcome.pausedUntil, now, claimed.hook_id, claimed.id, attempts] })
  return { statements, stoppedEventAt }
}

type HookLimit = { id: string; max_per_hour: number | null; paused_until: number | null }

type Budget = { claims: number; claiming: number; total: number; perHook: Map<string, number>; limits: Map<string, number>; overLimit: Set<string> }

async function sweep(exec: Executor, deps: HookDeps, now: number): Promise<Budget> {
  const [lost, , , started, limits] = await exec.batch([
    { sql: LOST, params: [now, now, now, now] },
    { sql: EXPIRED_EVENT, params: [now] },
    { sql: EXPIRED, params: [now, now, now, now, now] },
    { sql: STARTED, params: [now - HOUR] },
    { sql: LIMITS, params: [] },
  ])
  const perHook = new Map<string, number>()
  for (const row of started.rows as { hook_id: string }[]) perHook.set(row.hook_id, (perHook.get(row.hook_id) ?? 0) + 1)
  const budget: Budget = {
    claims: 0,
    claiming: 0,
    total: started.rows.length,
    perHook,
    limits: new Map((limits.rows as HookLimit[]).map((r) => [r.id, r.max_per_hour ?? HOURLY_DEFAULT])),
    overLimit: new Set(),
  }
  for (const [hookId, limit] of budget.limits) if ((perHook.get(hookId) ?? 0) >= limit) budget.overLimit.add(hookId)

  const statements: Statement[] = []
  const stops: { at: number; hookId: string; reason: string }[] = []
  for (const row of lost.rows as { id: string; hook_id: string }[]) {
    statements.push({ sql: AFTER_LOST, params: ["failed", 1, null, now, row.hook_id, row.id, "lost"] })
    stops.push({ at: statements.length, hookId: row.hook_id, reason: "consecutive_failures" })
    statements.push(...stopStatements(row.hook_id, now, { executionId: row.id, errorCode: "lost" }, "hook_stopped"))
  }
  // 1時間の上限で止める文より前に置く。戻した行が送る時刻の来た新しい実行になり、上限に達した Hook を今までどおり止める
  for (const { id, paused_until } of limits.rows as HookLimit[])
    if (paused_until !== null && paused_until <= now) statements.push({ sql: RELEASE_HELD, params: [now, paused_until, id] })
  for (const hookId of budget.overLimit) {
    statements.push({ sql: HOURLY_STOP, params: [now, hookId] })
    stops.push({ at: statements.length, hookId, reason: "hourly_limit" })
    statements.push(...stopStatements(hookId, now, null, "hourly_limit"))
  }
  if (statements.length === 0) return budget
  const results = await exec.batch(statements)
  for (const stop of stops) if (results[stop.at].changes > 0) deps.log(`hook ${stop.hookId} を止めた: ${stop.reason}`)
  return budget
}

async function claim(exec: Executor, budget: Budget, now: number): Promise<(Claimed & Tracked) | null> {
  const overLimit = [...budget.overLimit]
  budget.claiming += 1
  const [result] = await exec.batch([{ sql: claimSql(overLimit.length) + CLAIMED_TRACK, params: [now + LEASE_MS, now, now, now, now, now, now, now, now, ...overLimit] }]).finally(() => {
    budget.claiming -= 1
  })
  const row = result.rows[0] as (Claimed & Tracked) | undefined
  if (!row) return null
  if (row.started_at === now) {
    budget.total += 1
    const count = (budget.perHook.get(row.hook_id) ?? 0) + 1
    budget.perHook.set(row.hook_id, count)
    if (count >= (budget.limits.get(row.hook_id) ?? HOURLY_DEFAULT)) budget.overLimit.add(row.hook_id)
  }
  return row
}

export async function sendDue(exec: Executor, deps: HookDeps): Promise<void> {
  const startedAt = deps.now()
  const mask = masker(deps.secrets)
  const budget = await sweep(exec, deps, startedAt)
  const worker = async () => {
    // 取る文の結果が返るまで新しい開始かが分からないので、返っていない分も全体の数に入れて見る
    while (budget.claims < SENDS_PER_TICK && budget.total + budget.claiming < HOURLY_TOTAL && deps.now() - startedAt < START_WITHIN_MS) {
      budget.claims += 1
      const claimed = await claim(exec, budget, deps.now())
      if (!claimed) return
      const outcome = await attempt(claimed, deps)
      const finishedAt = deps.now()
      const { statements, stoppedEventAt } = resultStatements(claimed, outcome, runOf(claimed, outcome, mask), finishedAt)
      const results = await exec.batch(statements)
      if (stoppedEventAt !== null && results[stoppedEventAt].changes > 0) deps.log(`hook ${claimed.hook_id} を止めた: consecutive_failures`)
    }
  }
  const settled = await Promise.allSettled(Array.from({ length: PARALLEL_SENDS }, worker))
  const rejected = settled.find((s): s is PromiseRejectedResult => s.status === "rejected")
  if (rejected) throw rejected.reason
}
