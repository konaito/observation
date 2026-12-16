import { CHECKABLE } from "./hooks/types"
import { resourceId } from "./ids"
import type { AdapterIdentity, EventDraft, Executor, Json, Observation, ResourceDraft, SourceAdapter, Statement, StatementResult } from "./types"

export type RecordResult = {
  events: { dedupKey: string; id: number | null }[]
  resources: { id: string; written: boolean }[]
}

export type StoredResource = {
  id: string
  sourceId: string
  type: string
  externalId: string
  title: string | null
  url: string | null
  state: string | null
  data: { [key: string]: Json }
  createdAt: string | null
  updatedAt: string
  observedAt: string
}

export type StoredEvent = {
  id: number
  sourceId: string
  type: string
  resourceId: string | null
  actor: string | null
  occurredAt: string
  receivedAt: string
  deduplicationKey: string
  before: { [key: string]: Json } | null
  after: { [key: string]: Json } | null
}

export type StoredRelation = { fromId: string; origin: string; toId: string; type: string }

export type StoredRelations = { outgoing: StoredRelation[]; incoming: StoredRelation[] }

// https://developers.cloudflare.com/d1/platform/limits/
export const D1_MAX_PARAMS = 100
export const D1_MAX_SQL_BYTES = 100_000

export const READ_LIMIT_MAX = 1000

const RELATION_COLUMNS = 4
const RELATION_GUARD_PARAMS = 2
export const RELATIONS_PER_INSERT = Math.floor((D1_MAX_PARAMS - RELATION_GUARD_PARAMS) / RELATION_COLUMNS)

const toJson = (value: { [key: string]: Json } | null) => (value === null ? null : JSON.stringify(value))

function eventColumns(source: string, event: EventDraft, receivedAt: number): Statement["params"] {
  return [
    source,
    event.type,
    event.dedupKey,
    event.resourceExternalId === null ? null : resourceId(source, event.resourceExternalId),
    event.actor,
    event.occurredAt,
    receivedAt,
    toJson(event.before),
    toJson(event.after),
    event.payload,
  ]
}

function insertEvent(source: string, event: EventDraft, receivedAt: number): Statement {
  if (event.causedBy !== undefined) return insertCausedEvent(source, event, event.causedBy, receivedAt)
  return {
    sql: "INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(source, dedup_key) DO NOTHING RETURNING id",
    params: eventColumns(source, event, receivedAt),
  }
}

// 送り手が深さを選べないよう、名乗った実行の行から求める（Phase 2 の設計の10.5）
function insertCausedEvent(source: string, event: EventDraft, causedBy: string, receivedAt: number): Statement {
  return {
    sql: "INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT depth + 1 FROM executions WHERE id = ?)) ON CONFLICT(source, dedup_key) DO NOTHING RETURNING id",
    params: [...eventColumns(source, event, receivedAt), causedBy, causedBy],
  }
}

function upsertResource(source: string, statesKeptOnTie: readonly string[], draft: ResourceDraft, receivedAt: number): Statement {
  const state =
    statesKeptOnTie.length === 0
      ? "excluded.state"
      : `CASE WHEN excluded.updated_at = resources.updated_at AND resources.state IN (${statesKeptOnTie.map(() => "?").join(", ")}) THEN resources.state ELSE excluded.state END`
  return {
    sql:
      "INSERT INTO resources (id, source, type, external_id, title, url, state, data, created_at, updated_at, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      `ON CONFLICT(id) DO UPDATE SET type = excluded.type, title = excluded.title, url = excluded.url, state = ${state}, data = excluded.data, ` +
      "created_at = coalesce(excluded.created_at, resources.created_at), updated_at = excluded.updated_at, observed_at = excluded.observed_at " +
      "WHERE excluded.updated_at >= resources.updated_at RETURNING id",
    params: [
      resourceId(source, draft.externalId),
      source,
      draft.type,
      draft.externalId,
      draft.title,
      draft.url,
      draft.state,
      JSON.stringify(draft.data),
      draft.createdAt,
      draft.updatedAt,
      receivedAt,
      ...statesKeptOnTie,
    ],
  }
}

// 遅れて届いた古い delivery が、新しい版の関連を入れ直さないようにするため
function replaceRelations(source: string, draft: ResourceDraft): Statement[] {
  const fromId = resourceId(source, draft.externalId)
  const guard = "(SELECT updated_at FROM resources WHERE id = ?) = ?"
  const guardParams = [fromId, draft.updatedAt]
  return (draft.relationSets ?? []).flatMap((set) => {
    const inserts: Statement[] = []
    for (let i = 0; i < set.relations.length; i += RELATIONS_PER_INSERT) {
      const rows = set.relations.slice(i, i + RELATIONS_PER_INSERT)
      inserts.push({
        sql: `INSERT INTO resource_relations (from_id, origin, to_id, type) SELECT column1, column2, column3, column4 FROM (VALUES ${rows.map(() => "(?, ?, ?, ?)").join(", ")}) WHERE ${guard} ON CONFLICT DO NOTHING`,
        params: [...rows.flatMap((r) => [fromId, set.origin, r.toId, r.type]), ...guardParams],
      })
    }
    return [{ sql: `DELETE FROM resource_relations WHERE from_id = ? AND origin = ? AND ${guard}`, params: [fromId, set.origin, ...guardParams] }, ...inserts]
  })
}

// 状態は知らせの本文から決めず、次の tick が相手の API を読んで決める（docs/design/phase-3-executions.md の4.4）
const WAKE = `UPDATE executions SET check_at = ?1 WHERE id = ?2 AND ${CHECKABLE} AND run_id IS NOT NULL AND check_at > ?1`

const wakeCauses = (events: EventDraft[], receivedAt: number): Statement[] =>
  [...new Set(events.flatMap((e) => e.causedBy ?? []))].map((executionId) => ({ sql: WAKE, params: [receivedAt, executionId] }))

export function planRecord(adapter: AdapterIdentity, observation: Observation, receivedAt: number): Statement[] {
  const kept = adapter.statesKeptOnTie ?? []
  return [
    ...observation.events.map((e) => insertEvent(adapter.id, e, receivedAt)),
    ...observation.resources.map((r) => upsertResource(adapter.id, kept, r, receivedAt)),
    ...observation.resources.flatMap((r) => replaceRelations(adapter.id, r)),
    ...wakeCauses(observation.events, receivedAt),
  ]
}

export async function record<Env, Accepted>(exec: Executor, adapter: SourceAdapter<Env, Accepted>, observation: Observation, receivedAt: number): Promise<RecordResult> {
  const statements = planRecord(adapter, observation, receivedAt)
  for (const s of statements) assertD1Limits(s)
  const results = await exec.batch(statements)
  const resourceOffset = observation.events.length
  return {
    events: observation.events.map((e, i) => {
      const id = results[i].rows[0]?.id
      return { dedupKey: e.dedupKey, id: typeof id === "number" ? id : null }
    }),
    resources: observation.resources.map((r, i) => ({ id: resourceId(adapter.id, r.externalId), written: results[resourceOffset + i].rows.length > 0 })),
  }
}

const iso = (ms: number) => new Date(ms).toISOString()
const parseObject = (value: unknown) => (value === null ? null : (JSON.parse(value as string) as { [key: string]: Json }))

function assertReadLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > READ_LIMIT_MAX) throw new RangeError(`limit must be an integer from 1 to ${READ_LIMIT_MAX}: ${limit}`)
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
  observed_at: number
}

const RESOURCE_COLUMNS = "id, source, type, external_id, title, url, state, data, created_at, updated_at, observed_at"

const toResource = (row: ResourceRow): StoredResource => ({
  id: row.id,
  sourceId: row.source,
  type: row.type,
  externalId: row.external_id,
  title: row.title,
  url: row.url,
  state: row.state,
  data: JSON.parse(row.data) as { [key: string]: Json },
  createdAt: row.created_at === null ? null : iso(row.created_at),
  updatedAt: iso(row.updated_at),
  observedAt: iso(row.observed_at),
})

export async function readResource(exec: Executor, id: string): Promise<StoredResource | null> {
  const [result] = await exec.batch([{ sql: `SELECT ${RESOURCE_COLUMNS} FROM resources WHERE id = ?`, params: [id] }])
  const row = result.rows[0] as ResourceRow | undefined
  return row ? toResource(row) : null
}

/** 鍵は external_id。無い行は入らない。100件を超えて渡したら投げる */
export async function readResources(exec: Executor, source: string, externalIds: string[]): Promise<Map<string, StoredResource>> {
  if (externalIds.length > D1_MAX_PARAMS) throw new RangeError(`external_id は ${D1_MAX_PARAMS} 件までにする: ${externalIds.length}`)
  if (externalIds.length === 0) return new Map()
  const [result] = await exec.batch([
    { sql: `SELECT ${RESOURCE_COLUMNS} FROM resources WHERE id IN (${externalIds.map(() => "?").join(", ")})`, params: externalIds.map((id) => resourceId(source, id)) },
  ])
  return new Map((result.rows as ResourceRow[]).map((row) => [row.external_id, toResource(row)]))
}

/** 文だけを返す。GET /api/sources が、jobs を読む文と同じ batch に並べる */
export function lastReceivedStatements(sources: string[]): Statement[] {
  // WHERE の付いた max() は、最大値を索引の端から取れない（docs/design/phase-2-hooks.md の8.3）
  return sources.map((source) => ({ sql: "SELECT received_at FROM observation_events WHERE source = ? ORDER BY received_at DESC LIMIT 1", params: [source] }))
}

/** results は lastReceivedStatements(sources) の文の結果。1件も受けていない source は null */
export function lastReceived(sources: string[], results: StatementResult[]): Map<string, string | null> {
  if (results.length !== sources.length) throw new RangeError(`source が ${sources.length} 個なのに、結果が ${results.length} 個ある`)
  return new Map(
    sources.map((source, i) => {
      const row = results[i].rows[0] as { received_at: number } | undefined
      return [source, row ? iso(row.received_at) : null]
    }),
  )
}

type EventRow = {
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
}

export async function readEvents(exec: Executor, resourceId: string, limit: number): Promise<StoredEvent[]> {
  assertReadLimit(limit)
  const [result] = await exec.batch([
    {
      sql: "SELECT id, source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after FROM observation_events WHERE resource_id = ? ORDER BY occurred_at DESC, id DESC LIMIT ?",
      params: [resourceId, limit],
    },
  ])
  return (result.rows as EventRow[]).map((row) => ({
    id: row.id,
    sourceId: row.source,
    type: row.type,
    resourceId: row.resource_id,
    actor: row.actor,
    occurredAt: iso(row.occurred_at),
    receivedAt: iso(row.received_at),
    deduplicationKey: row.dedup_key,
    before: parseObject(row.before),
    after: parseObject(row.after),
  }))
}

type RelationRow = { from_id: string; origin: string; to_id: string; type: string }

const toRelation = (row: RelationRow): StoredRelation => ({ fromId: row.from_id, origin: row.origin, toId: row.to_id, type: row.type })

export async function readRelations(exec: Executor, resourceId: string, limit: number): Promise<StoredRelations> {
  assertReadLimit(limit)
  const [outgoing, incoming] = await exec.batch([
    { sql: "SELECT from_id, origin, to_id, type FROM resource_relations WHERE from_id = ? ORDER BY origin, to_id, type LIMIT ?", params: [resourceId, limit] },
    { sql: "SELECT from_id, origin, to_id, type FROM resource_relations WHERE to_id = ? ORDER BY rowid LIMIT ?", params: [resourceId, limit] },
  ])
  return { outgoing: (outgoing.rows as RelationRow[]).map(toRelation), incoming: (incoming.rows as RelationRow[]).map(toRelation) }
}

export function assertD1Limits(statement: Statement): void {
  if (statement.params.length > D1_MAX_PARAMS) throw new RangeError(`statement has ${statement.params.length} bound parameters; D1 allows ${D1_MAX_PARAMS}`)
  const bytes = new TextEncoder().encode(statement.sql).length
  if (bytes > D1_MAX_SQL_BYTES) throw new RangeError(`statement is ${bytes} bytes; D1 allows ${D1_MAX_SQL_BYTES}`)
}

// causedBy の実行が有るかを、route が ingest の前に見る。accept は DB に触らない決まりなので、ここに置く
export async function executionExists(exec: Executor, id: string): Promise<boolean> {
  const [result] = await exec.batch([{ sql: "SELECT 1 AS found FROM executions WHERE id = ?", params: [id] }])
  return result.rows.length > 0
}
