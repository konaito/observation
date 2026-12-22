import { closeDue, openAfterResult, PENDING } from "../interventions"
import type { Executor, Json, Statement } from "../types"
import { classify } from "./classify"
import { COUNT_RUN, deliver, EXCERPT_CHARS, firstChars, parseRequest, stopStatements } from "./send"
import { JSON_DEPTH_MAX, masker, pathProblem, readPath, splitTemplate } from "./template"
import { CHECKABLE, type ExecutionStatus, type HookDeps, type RunResult, type RunState, type Track } from "./types"

const MINUTE = 60_000
const HOUR = 60 * MINUTE

export const CHECKS_PER_TICK = 10
export const PARALLEL_CHECKS = 5
/** 取った tick が落ちたときに、別の tick が取り直すまでの時間。10秒で切る GET を5件ずつ2回送るより長い */
export const RECHECK_AFTER_MS = 2 * MINUTE
export const TRACK_WITHIN_MS = 24 * HOUR
export const RUN_ID_CHARS = 200
export const URL_CHARS = 2000
/** 人の答えの text と同じ長さ */
export const QUESTION_CHARS = 10_000
const REASON_CHARS = 500
const SHOWN_STATE_CHARS = 100
const ERROR_CODE_CHARS = 200
// 秒で書かれた時刻を1970年1月の時刻と読まないよう、2001年から2286年までのミリ秒だけを受ける
const EPOCH_MS = { from: 1e12, before: 1e13 }

export { JSON_DEPTH_MAX }

const UNFINISHED: readonly (RunState | null)[] = ["queued", "running"]

/** state は、読めないか、値が track.states に無ければ null */
export type RunReading = { state: RunState | null; url: string | null; artifactUrls: string[]; question: string | null; error: string | null } & Codes

type Codes = Pick<RunResult, "errorCode" | "retryAt">

export type AcceptedRun = { runId: string | null; runState: Extract<RunState, "queued" | "unknown" | "failed">; result: RunResult }

type Mask = (text: string) => string

const NOTHING_READ: RunReading = { state: null, url: null, artifactUrls: [], question: null, error: null }

function masked(value: Json, mask: Mask, depth = 0): Json {
  if (value === null) return null
  // 組になっていないサロゲートは、UTF-8 で書けない
  if (typeof value === "string") return mask(value).replace(/[\ud800-\udfff]/gu, "\ufffd")
  if (typeof value !== "object") return mask(String(value)) === String(value) ? value : mask(String(value))
  if (depth >= JSON_DEPTH_MAX) throw new RangeError("深すぎる")
  if (Array.isArray(value)) return value.map((child) => masked(child, mask, depth + 1))
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [mask(key), masked(child, mask, depth + 1)]))
}

/** 秘密の値を伏せた JSON。読めなければ undefined。\u0041 の形で書かれた値にも当たるよう、読んだ後の値を伏せる */
function readJson(text: string, mask: Mask): Json | undefined {
  try {
    return masked(JSON.parse(text) as Json, mask)
  } catch {
    return undefined
  }
}

function textAt(body: Json, path: string | undefined, chars: number): string | null {
  const value = path === undefined ? undefined : readPath(body, path)
  if (value === undefined || value === null || value === "") return null
  return firstChars(typeof value === "string" ? value : JSON.stringify(value), chars)
}

function urlAt(body: Json, path: string | undefined): string | null {
  const value = path === undefined ? undefined : readPath(body, path)
  if (typeof value !== "string" || value.length > URL_CHARS) return null
  return ["http:", "https:"].includes(URL.parse(value)?.protocol ?? "") ? value : null
}

/** 途中で切ると別の符号になるので、長すぎれば null にする */
function codeAt(body: Json, path: string): string | null {
  const value = readPath(body, path)
  const code = typeof value === "number" ? String(value) : value
  return typeof code === "string" && code !== "" && code.length <= ERROR_CODE_CHARS ? code : null
}

function timeAt(body: Json, path: string): number | null {
  const value = readPath(body, path)
  return typeof value === "number" && Number.isInteger(value) && value >= EPOCH_MS.from && value < EPOCH_MS.before ? value : null
}

const codesAt = (track: Track, body: Json): Codes => ({
  ...(track.errorCode !== undefined && { errorCode: codeAt(body, track.errorCode) }),
  ...(track.retryAt !== undefined && { retryAt: timeAt(body, track.retryAt) }),
})

function stateAt(track: Track, body: Json): RunState | null {
  const states = new Map(Object.entries(track.states).flatMap(([state, values]) => values.map((value) => [value, state as RunState] as const)))
  for (const path of [track.state].flat()) {
    const value = readPath(body, path)
    const state = typeof value === "object" || value === undefined ? undefined : states.get(String(value))
    if (state !== undefined) return state
  }
  return null
}

export function readRun(track: Track, body: Json): RunReading {
  return {
    state: stateAt(track, body),
    url: urlAt(body, track.url),
    artifactUrls: (track.artifactUrls ?? []).flatMap((path) => urlAt(body, path) ?? []),
    question: textAt(body, track.question, QUESTION_CHARS),
    error: textAt(body, track.error, EXCERPT_CHARS),
    ...codesAt(track, body),
  }
}

/** 状態を読む GET の path。相手の決めた id で別の path になるなら null */
function runPath(track: Track, runId: string): string | null {
  const path = splitTemplate(track.path)?.map((piece) => (piece.path === null ? piece.text : encodeURIComponent(runId))).join("") ?? ""
  return pathProblem(path) === null ? path : null
}

function runIdAt(track: Track, body: Json): string | null {
  const value = readPath(body, track.id)
  // 2の53乗を超える数は、JSON を読んだ時点で別の数に丸まっている
  const id = typeof value === "number" && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? String(value) : value
  return typeof id === "string" && id !== "" && id.length <= RUN_ID_CHARS && runPath(track, id) !== null ? id : null
}

/** 受け付けられた要求（2xx か acceptStatus）の応答から、仕事の id と最初の状態を決める（docs/design/phase-3-executions.md の3.3） */
export function acceptedRun(track: Track, status: number, text: string, mask: Mask): AcceptedRun {
  const body = readJson(text, mask)
  const { state: _state, question: _question, ...read } = body === undefined ? NOTHING_READ : readRun(track, body)
  const result: RunResult = { ...read, checkError: null }
  const runId = body === undefined ? null : runIdAt(track, body)
  if (runId !== null) return { runId, runState: "queued", result }
  if (status < 200 || status >= 300) return { runId, runState: "failed", result }
  return { runId, runState: "unknown", result: { ...result, checkError: `応答の ${track.id} から仕事の id を読めない` } }
}

/** 受け付けられてから24時間を過ぎていれば null（同じ4.2） */
export function nextCheckAt(acceptedAt: number, now: number): number | null {
  const elapsed = now - acceptedAt
  if (elapsed >= TRACK_WITHIN_MS) return null
  const interval = Math.min(Math.max(elapsed / 10, MINUTE), HOUR)
  // Cron は毎分の頭から数秒ずれて動く。分の頭にそろえないと、1分後の予定に次の tick が届かず、2分おきになる
  return (Math.floor(now / MINUTE) + Math.ceil(interval / MINUTE)) * MINUTE
}

/** 読む時刻の来た実行か、期限の来た介入があるか。無い tick は trackRuns を呼ばず、D1 の回数を増やさない */
export const trackingDue = (now: number): Statement => ({
  sql: `SELECT EXISTS (SELECT 1 FROM executions WHERE ${CHECKABLE} AND check_at <= ?1) OR EXISTS (SELECT 1 FROM interventions WHERE ${PENDING} AND expires_at <= ?1) AS due`,
  params: [now],
})

const inVersion = (path: string) =>
  `(SELECT json_extract(v.definition, '${path}') FROM hook_versions v WHERE v.hook_id = executions.hook_id AND v.version = executions.hook_version)`

const CLAIM_CHECKS = `UPDATE executions SET check_at = ?2
WHERE id IN (SELECT id FROM executions WHERE ${CHECKABLE} AND check_at <= ?1 ORDER BY check_at LIMIT ${CHECKS_PER_TICK})
RETURNING status, id, hook_id, request, response_excerpt, run_id, run_state, result, finished_at, check_at,
  ${inVersion("$.action.track")} AS track, ${inVersion("$.policy.review")} AS review, ${inVersion("$.policy.stopOnRunFailures")} AS stop_on_run_failures`

type Claimed = {
  status: Extract<ExecutionStatus, "sent" | "failed" | "expired">
  id: string
  hook_id: string
  request: string | null
  response_excerpt: string | null
  run_id: string | null
  run_state: RunState | null
  result: string | null
  finished_at: number | null
  check_at: number
  track: string
  review: number | null
  stop_on_run_failures: number | null
}

// 取り直された実行と、知らせで早められた実行は check_at が変わる。取ったときと違えば、遅れた結果で書き換えない
const WRITE_CHECK = `UPDATE executions SET run_state = ?1, result = ?2, check_at = ?3, run_finished_at = ?4, updated_at = ?5
WHERE id = ?6 AND check_at = ?7 AND ${CHECKABLE}`

// きっかけの Event は、保持期間を過ぎて先に消えることがある
const RESULT_EVENT = `INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth)
SELECT 'execution', ?1, ?2, o.resource_id, NULL, ?3, ?3, NULL,
  json_object('executionId', e.id, 'hookId', e.hook_id, 'hookName', json_extract(v.definition, '$.name'),
    'status', e.status, 'runState', e.run_state, 'runId', e.run_id, 'url', json_extract(e.result, '$.url'),
    'artifactUrls', json(coalesce(json_extract(e.result, '$.artifactUrls'), '[]')),
    'error', coalesce(json_extract(e.result, '$.error'), e.error), 'responseStatus', e.response_status),
  ?4, e.id, e.depth + 1
FROM executions e
LEFT JOIN observation_events o ON o.id = e.event_id
JOIN hook_versions v ON v.hook_id = e.hook_id AND v.version = e.hook_version
WHERE e.id = ?5 AND e.check_at IS NULL AND e.run_state IS ?6 AND e.updated_at = ?3
ON CONFLICT(source, dedup_key) DO NOTHING`

const RUN_FAILED: readonly (RunState | null)[] = ["failed", "unknown"]

type Finding = {
  state: RunState | null
  result: RunResult | null
  ended: boolean
  /** 相手が Retry-After で求めた時刻 */
  notBefore: number
  question: string | null
  body: Json | undefined
  /** 宛先と、読んだ path。GET を送らない実行では null */
  subject: string | null
}

const NO_RESULT: RunResult = { url: null, artifactUrls: [], error: null, checkError: null }

const withReason = (finding: Finding, reason: string): Finding => ({ ...finding, result: { ...(finding.result ?? NO_RESULT), checkError: firstChars(reason, REASON_CHARS) } })

const unchanged = (row: Claimed): Finding => ({
  state: row.run_state,
  result: row.result === null ? null : (JSON.parse(row.result) as RunResult),
  ended: false,
  notBefore: 0,
  question: null,
  body: undefined,
  subject: null,
})

async function check(row: Claimed, deps: HookDeps, mask: Mask): Promise<Finding> {
  const before = unchanged(row)
  if (row.status !== "sent" || row.run_id === null) {
    // 前の版の Worker は、sent にしても run_state を書かない
    const state = row.status === "sent" ? (row.run_state ?? "unknown") : row.run_state
    return { ...before, state, ended: true, body: readJson(row.response_excerpt ?? "", mask) }
  }
  const track = JSON.parse(row.track) as Track
  const request = row.request === null ? null : parseRequest(row.request)
  const path = runPath(track, row.run_id)
  if (request === null || path === null) return withReason({ ...before, state: "unknown", ended: true }, "状態を読む GET を組み立てられない")

  const asked = { ...before, subject: `${request.target}:${path}` }
  const delivery = await deliver({ target: request.target, method: "GET", path, headers: request.headers, body: null, acceptStatus: [] }, row.id, deps)
  if (delivery.kind !== "response") return withReason(asked, mask(delivery.error))
  const body = readJson(delivery.text, mask)
  const answered = { ...asked, body }
  const status = `HTTP ${delivery.status}`
  if (delivery.status === 404 || delivery.status === 410) return withReason({ ...answered, state: "unknown", ended: true }, status)
  const kind = classify(delivery.status, delivery.headers, [], deps.now())
  if (kind.kind === "limited") return withReason({ ...answered, notBefore: kind.until }, status)
  if (kind.kind !== "sent") return withReason(answered, status)
  if (body === undefined) return withReason(answered, "応答が、64KB までの JSON でない")

  const { state, url, artifactUrls, question, ...failure } = readRun(track, body)
  if (state === null) {
    const seen = [track.state].flat().map((at) => `${at} は ${textAt(body, at, SHOWN_STATE_CHARS) ?? "無し"}`)
    return withReason(answered, `状態の値が states に無い（${seen.join("、")}）`)
  }
  const known = before.result ?? NO_RESULT
  return {
    ...answered,
    state,
    result: { url: url ?? known.url, artifactUrls: artifactUrls.length > 0 ? artifactUrls : known.artifactUrls, ...failure, checkError: null },
    ended: !UNFINISHED.includes(state),
    question,
  }
}

/** 1件の例外で、ほかの実行の読み取りを止めない */
async function checkAlone(row: Claimed, deps: HookDeps, mask: Mask): Promise<Finding> {
  try {
    return await check(row, deps, mask)
  } catch (error) {
    // 例外の文は、読めなかった値の一部を含むことがある
    const name = error instanceof Error ? error.name : "Error でない値"
    return withReason(unchanged(row), `読み取りの途中で例外が起きた: ${name}`)
  }
}

async function inParallel<T, R>(items: T[], width: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const at = next++
      results[at] = await run(items[at])
    }
  }
  await Promise.all(Array.from({ length: width }, worker))
  return results
}

/** 送る段で数えた失敗と、送れずに期限の切れた実行は数えない。count は結果を書く文より前に、stop は結果の Event の後に流す */
function runCount(row: Claimed, state: RunState | null, eventKey: string, now: number): { count: Statement[]; stop: Statement[] } {
  const decided = state === "succeeded" || RUN_FAILED.includes(state)
  if (row.status !== "sent" || row.stop_on_run_failures !== 1 || !decided) return { count: [], stop: [] }
  const failed = state === "succeeded" ? 0 : 1
  return {
    count: [{ sql: COUNT_RUN, params: [failed, now, row.hook_id, eventKey, row.id, row.check_at] }],
    stop: failed === 1 ? stopStatements(row.hook_id, now, { executionId: row.id, errorCode: null }, "hook_stopped") : [],
  }
}

function resultStatements(row: Claimed, found: Finding, now: number): { statements: Statement[]; stopsAt: number | null } {
  const next = found.ended ? null : nextCheckAt(row.finished_at ?? 0, now)
  const gaveUp = !found.ended && next === null
  const { state, result, question, body, subject } = gaveUp
    ? withReason({ ...found, state: "unknown" }, ["24時間たっても終わらない", found.result?.checkError].filter(Boolean).join(": "))
    : found
  const checkAt = next === null ? null : Math.max(next, found.notBefore)
  const write: Statement = {
    sql: WRITE_CHECK,
    params: [state, result && JSON.stringify(result), checkAt, checkAt === null && state !== null ? now : null, now, row.id, row.check_at],
  }
  if (checkAt !== null) return { statements: [write], stopsAt: null }

  const eventKey = subject === null ? `${row.id}:${row.finished_at}` : `${subject}:${state}`
  const { count, stop } = runCount(row, state, eventKey, now)
  const statements = [...count, write, { sql: RESULT_EVENT, params: [`execution.${state ?? "failed"}`, eventKey, now, body === undefined ? null : JSON.stringify(body), row.id, state] }]
  if (state === "needs_input") statements.push(...openAfterResult({ executionId: row.id, kind: "question", question, eventKey }, now))
  if (state === "succeeded" && row.review === 1) statements.push(...openAfterResult({ executionId: row.id, kind: "review", question: null, eventKey }, now))
  return { statements: [...statements, ...stop], stopsAt: stop.length > 0 ? statements.length : null }
}

/** 読む時刻の来た実行の状態を読んで書き、期限の来た介入を閉じる（同じ4.1） */
export async function trackRuns(exec: Executor, deps: HookDeps): Promise<void> {
  const startedAt = deps.now()
  const [claimed] = await exec.batch([{ sql: CLAIM_CHECKS, params: [startedAt, startedAt + RECHECK_AFTER_MS] }, ...closeDue(startedAt)])
  const rows = claimed.rows as Claimed[]
  if (rows.length === 0) return
  const mask = masker(deps.secrets)
  const found = await inParallel(rows, PARALLEL_CHECKS, (row) => checkAlone(row, deps, mask))
  const now = deps.now()
  const statements: Statement[] = []
  const stops: { at: number; hookId: string }[] = []
  rows.forEach((row, i) => {
    const result = resultStatements(row, found[i], now)
    if (result.stopsAt !== null) stops.push({ at: statements.length + result.stopsAt, hookId: row.hook_id })
    statements.push(...result.statements)
  })
  const results = await exec.batch(statements)
  for (const stop of stops) if (results[stop.at].changes > 0) deps.log(`hook ${stop.hookId} を止めた: consecutive_run_failures`)
}
