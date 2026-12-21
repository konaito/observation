import { ANSWER_WITHIN_MS, needsApproval, openApproval } from "../interventions"
import { awaitingJudgment, judgeInput, queueJudgment, withheldJudgment, type JudgedInput } from "../judgment"
import type { Executor, Json, Statement } from "../types"
import { conditionPaths, evaluate, groupNeeds, needsOf, splitJudge, type Needs } from "./conditions"
import { SCHEDULE_SOURCE, scheduleEvent } from "./schedule"
import { isNotify } from "./notify"
import { HAS_HELD, hold, type Overdue, releaseHeld } from "./overdue"
import { actionPaths, byteLength, prepareWithin } from "./template"
import { ACTIVE, aiBoundariesOf, type ConditionGroup, type ErrorCode, type ExecutionStatus, type HookDefinition, type HookDeps, type JudgeSpec, type Scope } from "./types"

export const EVENTS_PER_TICK = 50
export const WAITING_PER_TICK = 10
export const PAYLOADS_PER_READ = 10
export const WRITE_BYTES_PER_TICK = 8 * 1024 * 1024
export const DEPTH_MAX = 5
const MINUTE = 60_000
export const EXPIRES_AFTER_MS = 24 * 60 * MINUTE
export const DEFAULT_MAX_ATTEMPTS = 3

export const EVENT_COLUMNS = ["id", "source", "type", "dedup_key", "resource_id", "actor", "occurred_at", "received_at", "before", "after", "payload", "depth"] as const

export type EventRow = {
  id: number
  source: string
  type: string
  dedup_key: string
  resource_id: string | null
  actor: string | null
  occurred_at: number
  received_at: number
  before: string | null
  after: string | null
  payload: string | null
  depth: number | null
}

type ResourceRow = {
  id: string
  source: string
  type: string
  external_id: string
  title: string | null
  url: string | null
  state: string | null
  data: string
  created_at: number | null
  updated_at: number
}

type JsonObject = { [key: string]: Json }

const parseObject = (text: string | null) => (text === null ? null : (JSON.parse(text) as JsonObject))

// 本文を残す Source には、JSON でない本文を返す相手もある
function parsePayload(text: string): Json {
  try {
    return JSON.parse(text) as Json
  } catch {
    return text
  }
}

const iso = (ms: number) => new Date(ms).toISOString()

const eventValue = (row: EventRow): JsonObject => ({
  id: row.id,
  type: row.type,
  source: row.source,
  deduplicationKey: row.dedup_key,
  resourceId: row.resource_id,
  actor: row.actor,
  occurredAt: iso(row.occurred_at),
  receivedAt: iso(row.received_at),
  before: parseObject(row.before),
  after: parseObject(row.after),
})

const resourceValue = (row: ResourceRow): JsonObject => ({
  id: row.id,
  source: row.source,
  type: row.type,
  externalId: row.external_id,
  title: row.title,
  url: row.url,
  state: row.state,
  data: parseObject(row.data),
  createdAt: row.created_at === null ? null : iso(row.created_at),
  updatedAt: iso(row.updated_at),
})

const unique = <T>(values: T[]): T[] => [...new Set(values)]

const placeholders = (values: unknown[]) => values.map(() => "?").join(", ")

const readerOf = (deps: HookDeps, source: string) => (Object.hasOwn(deps.readers, source) ? deps.readers[source] : undefined)

// filter が全部成り立つ組だけを matchedScopes が返す
export type Subject = { event: EventRow; hook: { id: string; name: string }; executionId: string; filter: ConditionGroup[]; needs: Needs }

function holdsSoFar(subject: Subject, scope: Scope, loaded: { payload: boolean; resource: boolean }): boolean {
  const ready = subject.filter.filter((group) => {
    const need = groupNeeds(group)
    return (loaded.payload || !need.payload) && (loaded.resource || !need.resource)
  })
  return evaluate(ready, scope).matched
}

async function readResources(exec: Executor, deps: HookDeps, subjects: Subject[]): Promise<Map<string, JsonObject>> {
  const idsOf = (wanted: (needs: Needs) => boolean) => unique(subjects.flatMap((s) => (wanted(s.needs) && s.event.resource_id !== null ? [s.event.resource_id] : [])))
  const ids = idsOf((n) => n.resource)
  if (ids.length === 0) return new Map()
  const [result] = await exec.batch([
    { sql: `SELECT id, source, type, external_id, title, url, state, data, created_at, updated_at FROM resources WHERE id IN (${placeholders(ids)})`, params: ids },
  ])
  const rows = result.rows as ResourceRow[]
  const values = new Map(rows.map((row) => [row.id, resourceValue(row)]))
  const detailed = new Set(idsOf((n) => n.detail))
  for (const source of unique(rows.map((r) => r.source))) {
    const reader = readerOf(deps, source)
    const wanted = rows.filter((r) => r.source === source && detailed.has(r.id))
    if (!reader || wanted.length === 0) continue
    const details = await reader.details(
      exec,
      wanted.map((r) => r.external_id),
    )
    for (const row of wanted) {
      const detail = details.get(row.external_id)
      if (detail) values.set(row.id, { ...values.get(row.id), detail })
    }
  }
  return values
}

async function readPayloads(exec: Executor, deps: HookDeps, events: EventRow[]): Promise<Map<EventRow, string | null>> {
  const texts = new Map<EventRow, string | null>()
  for (const source of unique(events.map((e) => e.source))) {
    const asked = events.filter((e) => e.source === source)
    const payloads = await deps.readers[source].payloads(
      exec,
      asked.map((e) => e.dedup_key),
    )
    for (const event of asked) texts.set(event, payloads.get(event.dedup_key) ?? null)
  }
  return texts
}

// 引く量を減らすため、Event の列だけで決まる条件、Resource の要る条件、payload の要る条件の順に絞る。
// 返す順は渡した Event の順のまま。途中でやめれば、残りの payload は引かない
export async function* matchedScopes<T extends Subject>(exec: Executor, deps: HookDeps, subjects: T[]): AsyncGenerator<{ subject: T; scope: Scope }> {
  const events = new Map(unique(subjects.map((s) => s.event)).map((row) => [row, eventValue(row)]))
  const scopeOf = (s: T, resource: JsonObject | null, payload?: Json): Scope => ({
    event: { ...events.get(s.event), ...(payload === undefined ? {} : { payload }) },
    resource,
    hook: s.hook,
    execution: { id: s.executionId },
  })
  const first = subjects.filter((s) => holdsSoFar(s, scopeOf(s, null), { payload: false, resource: false }))
  const resources = await readResources(exec, deps, first)
  const resourceOf = (s: T) => (s.event.resource_id === null ? null : (resources.get(s.event.resource_id) ?? null))
  const rest = first.filter((s) => holdsSoFar(s, scopeOf(s, resourceOf(s)), { payload: false, resource: true }))

  const outside = unique(rest.filter((s) => s.needs.payload && s.event.payload === null && readerOf(deps, s.event.source)).map((s) => s.event))
  let loaded = new Map<EventRow, string | null>()
  for (const event of unique(rest.map((s) => s.event))) {
    // 1件の payload は900KBまである。10件ずつ引き、前の10件を手放す
    if (event === outside[0]) loaded = await readPayloads(exec, deps, outside.splice(0, PAYLOADS_PER_READ))
    const own = rest.filter((s) => s.event === event)
    const text = own.some((s) => s.needs.payload) ? (loaded.get(event) ?? event.payload) : null
    const payload = text === null ? undefined : parsePayload(text)
    for (const subject of own) {
      const scope = scopeOf(subject, resourceOf(subject), payload)
      if (holdsSoFar(subject, scope, { payload: true, resource: true })) yield { subject, scope }
    }
  }
}

export function matchesTrigger(hook: { id: string; definition: HookDefinition }, event: EventRow): boolean {
  const { trigger } = hook.definition
  if (event.source === SCHEDULE_SOURCE) return "schedule" in trigger && event.dedup_key === scheduleEvent(hook.id, event.occurred_at).dedupKey
  return "event" in trigger && [trigger.event].flat().includes(event.type)
}

type Assembled = { request: string | null; errorCode: ErrorCode | null; error: string | null }

function assemble(deps: HookDeps, definition: HookDefinition, scope: Scope): Assembled {
  const prepared = prepareWithin(deps.boundaries, definition.action, scope, deps.notify)
  return prepared.ok ? { request: JSON.stringify(prepared.request), errorCode: null, error: null } : { request: null, errorCode: "template", error: prepared.error }
}

const NOTHING: Assembled = { request: null, errorCode: null, error: null }

type FiringHook = { id: string; version: number; afterEventId: number; activeSince: number; pausedUntil: number | null; definition: HookDefinition }
type Firing = Subject & { firing: FiringHook; depth: number; delay: number; expiresAt: number }

const delayOf = ({ trigger }: HookDefinition) => ("event" in trigger ? (trigger.delayMinutes ?? 0) * MINUTE : 0)

function firingOf(hook: FiringHook, event: EventRow): Firing {
  const delay = delayOf(hook.definition)
  const depth = event.depth ?? 0
  const { fixed, judge } = splitJudge(hook.definition.conditions)
  const filter = delay > 0 ? fixed.filter((g) => !groupNeeds(g).resource) : fixed
  const assembles = delay === 0 && depth < DEPTH_MAX
  return {
    event,
    hook: { id: hook.id, name: hook.definition.name },
    executionId: `${hook.id}:${event.id}`,
    filter,
    needs: needsOf([...conditionPaths(filter), ...(assembles ? [...actionPaths(hook.definition.action), ...(judge?.fields ?? [])] : [])]),
    firing: hook,
    depth,
    delay,
    expiresAt: event.received_at + delay + EXPIRES_AFTER_MS,
  }
}

type Judging = { kind: "queue"; input: JudgedInput; request: string } | { kind: "withheld"; error: string }
type Fate = Assembled & { status: ExecutionStatus; dueAt: number; approval?: { until: number }; judging?: Judging }

/** 決まった条件が当たった組を、AI の判定に回す。要求は判定で true になったときに写す（docs/design/phase-5-ai.md の3.3） */
function judgingOf(deps: HookDeps, judge: JudgeSpec, scope: Scope, request: string): Judging {
  const given = judgeInput(scope, judge, aiBoundariesOf(deps))
  return given.ok ? { kind: "queue", input: given.input, request } : { kind: "withheld", error: given.error }
}

// 組み立てられなかった要求は、承認を頼まずに pending にし、送信の段が template の失敗で終える（docs/design/phase-3-executions.md の6.3）
function fate(deps: HookDeps, f: Firing, scope: Scope, now: number): Fate {
  if (f.depth >= DEPTH_MAX) return { ...NOTHING, status: "skipped", dueAt: now, errorCode: "depth_limit" }
  const assembled = f.delay > 0 ? NOTHING : assemble(deps, f.firing.definition, scope)
  if (f.expiresAt <= now) return { ...assembled, status: "expired", dueAt: now }
  if (f.delay > 0) return { ...assembled, status: "waiting", dueAt: f.event.received_at + f.delay }
  const { judge } = splitJudge(f.firing.definition.conditions)
  if (judge && assembled.request !== null) {
    const judging = judgingOf(deps, judge, scope, assembled.request)
    return judging.kind === "queue"
      ? { ...NOTHING, status: "waiting", dueAt: f.expiresAt, judging }
      : { ...NOTHING, status: "skipped", dueAt: now, errorCode: "judge_withheld", error: judging.error, judging }
  }
  if (assembled.request !== null && needsApproval(f.firing.definition, deps.targets, deps.notify)) return { ...assembled, status: "waiting", dueAt: now + ANSWER_WITHIN_MS, approval: { until: now + ANSWER_WITHIN_MS } }
  return { ...assembled, status: "pending", dueAt: (f.firing.pausedUntil ?? 0) > now ? f.expiresAt : now }
}

// 同じ batch で先に作った実行も rowid で比べるので、同じ tick の2つの Event も数える（同じ8章）。
// rowid の比較を索引に使うと、窓の外の古い実行まで全部たどる。単項の + で外し、executions_hook_idx で窓の中だけを読む（https://sqlite.org/optoverview.html#disqualifying_where_clause_terms_using_unary_）
const COOLDOWN = `UPDATE executions SET status = 'skipped', error_code = 'cooldown', approval = NULL, request = NULL, finished_at = ?1, updated_at = ?1
WHERE id = ?2 AND created_at = ?1 AND status IN ('waiting', 'pending') AND EXISTS (
  SELECT 1 FROM executions x JOIN observation_events o ON o.id = x.event_id
  WHERE x.hook_id = ?3 AND x.created_at > ?4 AND +x.rowid < executions.rowid
    AND x.status IN ('waiting', 'pending', 'sending', 'sent') AND NOT (${awaitingJudgment("x.")}) AND o.resource_id IS ?5)`

/** 送り終わるまでは CHECKABLE に当たらないので、作る時に入れても早く読まれない */
export const firstCheckAt = ({ action }: HookDefinition, now: number) => (isNotify(action) || action.track === undefined ? null : now)

/** 承認もクールダウンも使わない Hook では、INSERT の1文だけを返す */
function insertExecution(f: Firing, { status, dueAt, request, errorCode, error, approval, judging }: Fate, now: number): Statement[] {
  const statements: Statement[] = [
    {
      sql:
        "INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, request, error_code, error, created_at, updated_at, check_at, approval) " +
        "VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
      params: [
        f.executionId,
        f.hook.id,
        f.firing.version,
        f.event.id,
        f.depth,
        status,
        f.firing.definition.policy?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        dueAt,
        approval?.until ?? f.expiresAt,
        request,
        errorCode,
        error,
        now,
        now,
        firstCheckAt(f.firing.definition, now),
        approval ? "pending" : null,
      ],
    },
  ]
  const cooldown = f.firing.definition.policy?.cooldownMinutes
  if (cooldown !== undefined && (status === "waiting" || status === "pending"))
    statements.push({ sql: COOLDOWN, params: [now, f.executionId, f.hook.id, now - cooldown * MINUTE, f.event.resource_id] })
  if (approval) statements.push(...openApproval(f.executionId, now))
  if (judging) statements.push(judgmentStatement({ executionId: f.executionId, hookId: f.hook.id, hookVersion: f.firing.version, eventId: f.event.id }, judging, now))
  return statements
}

function judgmentStatement(waiting: { executionId: string; hookId: string; hookVersion: number; eventId: number }, judging: Judging, now: number): Statement {
  return judging.kind === "queue" ? queueJudgment({ ...waiting, input: judging.input, request: judging.request }, now) : withheldJudgment({ ...waiting, error: judging.error }, now)
}

const textBytes = (statements: Statement[]) => statements.flatMap((s) => s.params).reduce<number>((sum, v) => sum + (typeof v === "string" ? byteLength(v) : 0), 0)

type HookRow = { id: string; version: number; after_event_id: number; active_since: number; paused_until: number | null; definition: string }

export async function dispatch(exec: Executor, deps: HookDeps): Promise<void> {
  const now = deps.now()
  const [hookRows, newest, eventRows] = await exec.batch([
    {
      sql:
        "SELECT h.id, h.version, h.after_event_id, h.active_since, h.paused_until, v.definition " +
        "FROM hooks h JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version WHERE h.enabled = 1",
      params: [],
    },
    // WHERE を付けると、最大値を端から取れず全部の行を読む（docs/design/phase-2-hooks.md の8.3）
    { sql: `SELECT max(id) AS m, ${HAS_HELD} AS held FROM observation_events`, params: [] },
    {
      sql:
        `SELECT ${EVENT_COLUMNS.join(", ")} FROM observation_events ` +
        "WHERE id > max(coalesce((SELECT CAST(position AS INTEGER) FROM jobs WHERE name = 'dispatch'), 0), (SELECT min(after_event_id) FROM hooks WHERE enabled = 1)) " +
        `AND received_at >= (SELECT min(active_since) FROM hooks WHERE enabled = 1) ORDER BY id LIMIT ${EVENTS_PER_TICK}`,
      params: [],
    },
  ])
  const hooks = (hookRows.rows as HookRow[]).map(
    (h): FiringHook => ({
      id: h.id,
      version: h.version,
      afterEventId: h.after_event_id,
      activeSince: h.active_since,
      pausedUntil: h.paused_until,
      definition: JSON.parse(h.definition) as HookDefinition,
    }),
  )
  const events = eventRows.rows as EventRow[]
  const lastRead = events.length === EVENTS_PER_TICK ? events[EVENTS_PER_TICK - 1].id : (newest.rows[0].m as number | null)
  const holding = newest.rows[0].held === 1
  if (hooks.length === 0 || lastRead === null) {
    if (holding) await exec.batch(releaseHeld(now))
    return
  }

  const firings = events.flatMap((event) =>
    hooks.filter((h) => event.id > h.afterEventId && event.received_at >= h.activeSince && matchesTrigger(h, event)).map((h) => firingOf(h, event)),
  )
  const statements: Statement[] = []
  const overdue: Overdue[] = []
  let written = 0
  let lastWritten = lastRead
  let readTo = lastRead
  for await (const { subject, scope } of matchedScopes(exec, deps, firings)) {
    // 大きすぎる batch が断られると、位置が進まず、次の tick も同じ所で止まる
    if (written > WRITE_BYTES_PER_TICK && subject.event.id !== lastWritten) {
      readTo = lastWritten
      break
    }
    const decided = fate(deps, subject, scope, now)
    // track のある実行は、読み取りの段が1件ずつ execution.failed にする
    if (decided.status === "expired" && firstCheckAt(subject.firing.definition, now) === null) overdue.push({ hookId: subject.hook.id, eventId: subject.event.id, depth: subject.depth })
    const inserted = insertExecution(subject, decided, now)
    written += textBytes(inserted)
    lastWritten = subject.event.id
    statements.push(...inserted)
  }
  const caughtUp = readTo === lastRead && (events.length < EVENTS_PER_TICK || events[EVENTS_PER_TICK - 1].received_at + EXPIRES_AFTER_MS > now)
  statements.push(...hold(overdue, now), ...(caughtUp && (holding || overdue.length > 0) ? releaseHeld(now) : []))
  statements.push({
    sql:
      "INSERT INTO jobs (name, position, updated_at) VALUES ('dispatch', ?, ?) " +
      "ON CONFLICT(name) DO UPDATE SET position = excluded.position, updated_at = excluded.updated_at " +
      "WHERE CAST(excluded.position AS INTEGER) > CAST(jobs.position AS INTEGER)",
    params: [String(readTo), now],
  })
  await exec.batch(statements)
}

type WaitingRow = EventRow & { execution_id: string; hook_id: string; hook_version: number; enabled: number | null; paused_until: number | null; definition: string; current_approval: number | null }

// 承認待ちの行は due_at と expires_at が同じなので prepareWaiting は拾わない。重なった tick が拾っても書き換えないよう approval でも絞る
function settle(row: WaitingRow, outcome: Assembled & { status: ExecutionStatus }, now: number): Statement {
  return {
    sql:
      "UPDATE executions SET status = ?1, due_at = CASE WHEN ?2 > ?7 THEN expires_at ELSE max(due_at, ?2) END, request = ?3, error_code = ?4, error = ?5, finished_at = ?6, updated_at = ?7 " +
      "WHERE id = ?8 AND status = 'waiting' AND approval IS NULL",
    params: [
      outcome.status,
      outcome.status === "pending" ? (row.paused_until ?? 0) : 0,
      outcome.request,
      outcome.errorCode,
      outcome.error,
      outcome.status === "pending" ? null : now,
      now,
      row.execution_id,
    ],
  }
}

const AWAIT_APPROVAL = `UPDATE executions SET approval = 'pending', due_at = ?2, expires_at = ?2, request = ?3, updated_at = ?1
WHERE id = ?4 AND status = 'waiting' AND approval IS NULL`

// 待った後に判定を待つ。prepareWaiting が拾わないよう、due_at を expires_at にそろえる
const AWAIT_JUDGMENT = `UPDATE executions SET due_at = expires_at, request = NULL, updated_at = ?1
WHERE id = ?2 AND status = 'waiting' AND approval IS NULL`

function awaitJudgment(row: WaitingRow, judging: Judging, now: number): Statement[] {
  const waiting = { executionId: row.execution_id, hookId: row.hook_id, hookVersion: row.hook_version, eventId: row.id }
  if (judging.kind === "withheld") return [settle(row, { ...NOTHING, status: "skipped", errorCode: "judge_withheld", error: judging.error }, now), judgmentStatement(waiting, judging, now)]
  return [{ sql: AWAIT_JUDGMENT, params: [now, row.execution_id] }, judgmentStatement(waiting, judging, now)]
}

/** 待った後に組み立てた要求を、承認待ちにする。due_at も進めないと、次の tick が同じ行をまた拾う（docs/design/phase-3-executions.md の6.3） */
function awaitApproval(row: WaitingRow, request: string, now: number): Statement[] {
  return [{ sql: AWAIT_APPROVAL, params: [now, now + ANSWER_WITHIN_MS, request, row.execution_id] }, ...openApproval(row.execution_id, now)]
}

// 期限を過ぎた行は読まない。同じ tick の送信の段が expired にする
export async function prepareWaiting(exec: Executor, deps: HookDeps): Promise<void> {
  const now = deps.now()
  const [due] = await exec.batch([
    {
      // CROSS JOIN は、動いている行を先に引く順番を固定する（https://sqlite.org/optoverview.html#manual_control_of_query_plans_using_cross_join）
      sql:
        `SELECT e.id AS execution_id, e.hook_id, e.hook_version, h.enabled, h.paused_until, v.definition, json_extract(cv.definition, '$.policy.approval') AS current_approval, ${EVENT_COLUMNS.map((c) => `o.${c}`).join(", ")} ` +
        "FROM executions e CROSS JOIN hook_versions v ON v.hook_id = e.hook_id AND v.version = e.hook_version " +
        "CROSS JOIN observation_events o ON o.id = e.event_id LEFT JOIN hooks h ON h.id = e.hook_id " +
        "LEFT JOIN hook_versions cv ON cv.hook_id = h.id AND cv.version = h.version " +
        `WHERE e.${ACTIVE} AND e.status = 'waiting' AND e.due_at <= ? AND e.expires_at > ? ORDER BY e.due_at, e.event_id LIMIT ${WAITING_PER_TICK}`,
      params: [now, now],
    },
  ])
  const rows = due.rows as WaitingRow[]
  if (rows.length === 0) return

  const live = rows
    .filter((row) => row.enabled === 1)
    .map((row) => {
      const definition = JSON.parse(row.definition) as HookDefinition
      const { fixed, judge } = splitJudge(definition.conditions)
      const filter = fixed.filter((g) => groupNeeds(g).resource)
      return {
        event: row,
        hook: { id: row.hook_id, name: definition.name },
        executionId: row.execution_id,
        filter,
        needs: needsOf([...conditionPaths(filter), ...actionPaths(definition.action), ...(judge?.fields ?? [])]),
        definition,
        judge,
        // 作った版といまの版のどちらかが承認を求めれば、承認を待つ
        asksApproval: needsApproval(definition, deps.targets, deps.notify) || row.current_approval === 1,
      }
    })
  const assembled = new Map<string, Assembled & { asksApproval: boolean; judging?: Judging }>()
  for await (const { subject, scope } of matchedScopes(exec, deps, live)) {
    const result = assemble(deps, subject.definition, scope)
    const judging = subject.judge && result.request !== null ? judgingOf(deps, subject.judge, scope, result.request) : undefined
    assembled.set(subject.executionId, { ...result, asksApproval: subject.asksApproval, judging })
  }
  await exec.batch(
    rows.flatMap((row) => {
      const result = assembled.get(row.execution_id)
      if (result?.judging) return awaitJudgment(row, result.judging, now)
      if (result?.request && result.asksApproval) return awaitApproval(row, result.request, now)
      if (result) return [settle(row, { ...result, status: "pending" }, now)]
      if (row.enabled !== 1) return [settle(row, { ...NOTHING, status: "cancelled", errorCode: "hook_stopped" }, now)]
      return [settle(row, { ...NOTHING, status: "skipped", errorCode: "condition" }, now)]
    }),
  )
}
