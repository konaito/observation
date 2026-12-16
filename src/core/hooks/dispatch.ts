import type { Executor, Json, Statement } from "../types"
import { conditionPaths, evaluate, needsOf, type Needs } from "./conditions"
import { SCHEDULE_SOURCE, scheduleEvent } from "./schedule"
import { actionPaths, prepare } from "./template"
import { ACTIVE, type ConditionGroup, type ErrorCode, type ExecutionStatus, type HookDefinition, type HookDeps, type Scope } from "./types"

export const EVENTS_PER_TICK = 50
export const WAITING_PER_TICK = 10
export const PAYLOADS_PER_READ = 10
export const DEPTH_MAX = 5
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const DEFAULT_MAX_ATTEMPTS = 3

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

function chunks<T>(values: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(values.length / size) }, (_, i) => values.slice(i * size, (i + 1) * size))
}

const readerOf = (deps: HookDeps, source: string) => (Object.hasOwn(deps.readers, source) ? deps.readers[source] : undefined)

// filter が全部成り立つ Event だけを visit に渡す
export type Subject = { event: EventRow; hook: { id: string; name: string }; executionId: string; filter: ConditionGroup[]; needs: Needs }

const holdsSoFar = (subject: Subject, scope: Scope, loaded: Needs) =>
  evaluate(
    subject.filter.filter((group) => {
      const need = needsOf(conditionPaths([group]))
      return (loaded.payload || !need.payload) && (loaded.resource || !need.resource)
    }),
    scope,
  ).matched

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

// 1件の payload は900KBまである。10件ずつ引き、その10件の分を終えてから次を引く
async function eachPayload(exec: Executor, deps: HookDeps, events: EventRow[], use: (event: EventRow, payload: string | null) => void): Promise<void> {
  const outside = events.filter((e) => e.payload === null && readerOf(deps, e.source))
  for (const event of events) if (!outside.includes(event)) use(event, event.payload)
  for (const source of unique(outside.map((e) => e.source))) {
    for (const chunk of chunks(
      outside.filter((e) => e.source === source),
      PAYLOADS_PER_READ,
    )) {
      const payloads = await deps.readers[source].payloads(
        exec,
        chunk.map((e) => e.dedup_key),
      )
      for (const event of chunk) use(event, payloads.get(event.dedup_key) ?? null)
    }
  }
}

// 引く量を減らすため、Event の列だけで決まる条件、Resource の要る条件、payload の要る条件の順に絞る
export async function visitScopes<T extends Subject>(exec: Executor, deps: HookDeps, subjects: T[], visit: (subject: T, scope: Scope) => void): Promise<void> {
  const events = new Map(unique(subjects.map((s) => s.event)).map((row) => [row, eventValue(row)]))
  const scopeOf = (s: T, resource: JsonObject | null, payload?: Json): Scope => ({
    event: { ...events.get(s.event), ...(payload === undefined ? {} : { payload }) },
    resource,
    hook: s.hook,
    execution: { id: s.executionId },
  })
  const first = subjects.filter((s) => holdsSoFar(s, scopeOf(s, null), { payload: false, resource: false, detail: false }))
  const resources = await readResources(exec, deps, first)
  const resourceOf = (s: T) => (s.event.resource_id === null ? null : (resources.get(s.event.resource_id) ?? null))
  const second = first.filter((s) => holdsSoFar(s, scopeOf(s, resourceOf(s)), { payload: false, resource: true, detail: true }))
  for (const s of second) if (!s.needs.payload) visit(s, scopeOf(s, resourceOf(s)))
  const third = second.filter((s) => s.needs.payload)
  await eachPayload(exec, deps, unique(third.map((s) => s.event)), (event, text) => {
    const payload = text === null ? undefined : parsePayload(text)
    for (const s of third.filter((t) => t.event === event)) {
      const scope = scopeOf(s, resourceOf(s), payload)
      if (holdsSoFar(s, scope, { payload: true, resource: true, detail: true })) visit(s, scope)
    }
  })
}

export function matchesTrigger(hook: { id: string; definition: HookDefinition }, event: EventRow): boolean {
  const { trigger } = hook.definition
  if (event.source === SCHEDULE_SOURCE) return "schedule" in trigger && event.dedup_key === scheduleEvent(hook.id, event.occurred_at).dedupKey
  return "event" in trigger && [trigger.event].flat().includes(event.type)
}

type Assembled = { request: string | null; errorCode: ErrorCode | null; error: string | null }

function assemble(definition: HookDefinition, scope: Scope): Assembled {
  const prepared = prepare(definition.action, scope)
  return prepared.ok ? { request: JSON.stringify(prepared.request), errorCode: null, error: null } : { request: null, errorCode: "template", error: prepared.error }
}

const NOTHING: Assembled = { request: null, errorCode: null, error: null }

type FiringHook = { id: string; version: number; afterEventId: number; activeSince: number; pausedUntil: number | null; definition: HookDefinition }
type Firing = Subject & { firing: FiringHook; depth: number; delay: number; expiresAt: number }

const delayOf = ({ trigger }: HookDefinition) => ("event" in trigger ? (trigger.delayMinutes ?? 0) * MINUTE : 0)

const needsResource = (group: ConditionGroup) => needsOf(conditionPaths([group])).resource

function firingOf(hook: FiringHook, event: EventRow): Firing {
  const delay = delayOf(hook.definition)
  const depth = event.depth ?? 0
  const filter = delay > 0 ? hook.definition.conditions.filter((g) => !needsResource(g)) : hook.definition.conditions
  const assembles = delay === 0 && depth < DEPTH_MAX
  return {
    event,
    hook: { id: hook.id, name: hook.definition.name },
    executionId: `${hook.id}:${event.id}`,
    filter,
    needs: needsOf([...conditionPaths(filter), ...(assembles ? actionPaths(hook.definition.action) : [])]),
    firing: hook,
    depth,
    delay,
    expiresAt: event.received_at + delay + DAY,
  }
}

function fate(f: Firing, scope: Scope, now: number): Assembled & { status: ExecutionStatus; dueAt: number } {
  if (f.depth >= DEPTH_MAX) return { ...NOTHING, status: "skipped", dueAt: now, errorCode: "depth_limit" }
  const assembled = f.delay > 0 ? NOTHING : assemble(f.firing.definition, scope)
  if (f.expiresAt <= now) return { ...assembled, status: "expired", dueAt: now }
  if (f.delay > 0) return { ...assembled, status: "waiting", dueAt: f.event.received_at + f.delay }
  return { ...assembled, status: "pending", dueAt: Math.max(now, f.firing.pausedUntil ?? 0) }
}

function insertExecution(f: Firing, scope: Scope, now: number): Statement {
  const { status, dueAt, request, errorCode, error } = fate(f, scope, now)
  return {
    sql:
      "INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, request, error_code, error, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
    params: [
      f.executionId,
      f.hook.id,
      f.firing.version,
      f.event.id,
      f.depth,
      status,
      f.firing.definition.policy?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      dueAt,
      f.expiresAt,
      request,
      errorCode,
      error,
      now,
      now,
    ],
  }
}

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
    { sql: "SELECT max(id) AS m FROM observation_events", params: [] },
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
  const readTo = events.length === EVENTS_PER_TICK ? events[EVENTS_PER_TICK - 1].id : (newest.rows[0].m as number | null)
  if (hooks.length === 0 || readTo === null) return

  const firings = events.flatMap((event) =>
    hooks.filter((h) => event.id > h.afterEventId && event.received_at >= h.activeSince && matchesTrigger(h, event)).map((h) => firingOf(h, event)),
  )
  const statements: Statement[] = []
  await visitScopes(exec, deps, firings, (f, scope) => statements.push(insertExecution(f, scope, now)))
  statements.push({
    sql:
      "INSERT INTO jobs (name, position, updated_at) VALUES ('dispatch', ?, ?) " +
      "ON CONFLICT(name) DO UPDATE SET position = excluded.position, updated_at = excluded.updated_at " +
      "WHERE CAST(excluded.position AS INTEGER) > CAST(jobs.position AS INTEGER)",
    params: [String(readTo), now],
  })
  await exec.batch(statements)
}

type WaitingRow = EventRow & { execution_id: string; hook_id: string; enabled: number | null; paused_until: number | null; definition: string }

function settle(row: WaitingRow, outcome: Assembled & { status: ExecutionStatus }, now: number): Statement {
  return {
    sql: "UPDATE executions SET status = ?, due_at = max(due_at, ?), request = ?, error_code = ?, error = ?, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'waiting'",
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

// 期限を過ぎた行は読まない。同じ tick の送信の段が expired にする
export async function prepareWaiting(exec: Executor, deps: HookDeps): Promise<void> {
  const now = deps.now()
  const [due] = await exec.batch([
    {
      // CROSS JOIN は、動いている行を先に引く順番を固定する（https://sqlite.org/optoverview.html#manual_control_of_query_plans_using_cross_join）
      sql:
        `SELECT e.id AS execution_id, e.hook_id, h.enabled, h.paused_until, v.definition, ${EVENT_COLUMNS.map((c) => `o.${c}`).join(", ")} ` +
        "FROM executions e CROSS JOIN hook_versions v ON v.hook_id = e.hook_id AND v.version = e.hook_version " +
        "CROSS JOIN observation_events o ON o.id = e.event_id LEFT JOIN hooks h ON h.id = e.hook_id " +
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
      const filter = definition.conditions.filter(needsResource)
      return {
        event: row as EventRow,
        hook: { id: row.hook_id, name: definition.name },
        executionId: row.execution_id,
        filter,
        needs: needsOf([...conditionPaths(filter), ...actionPaths(definition.action)]),
        definition,
      }
    })
  const assembled = new Map<string, Assembled>()
  await visitScopes(exec, deps, live, (s, scope) => assembled.set(s.executionId, assemble(s.definition, scope)))
  await exec.batch(
    rows.map((row) => {
      const result = assembled.get(row.execution_id)
      if (result) return settle(row, { ...result, status: "pending" }, now)
      if (row.enabled !== 1) return settle(row, { ...NOTHING, status: "cancelled", errorCode: "hook_stopped" }, now)
      return settle(row, { ...NOTHING, status: "skipped", errorCode: "condition" }, now)
    }),
  )
}
