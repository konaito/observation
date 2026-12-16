// 観測した中身を読む（docs/design/phase-5-ai.md の8章）。REST の口と MCP の道具が、同じ関数を別の ReadDeps で呼ぶ
import type { Boundaries } from "./boundary"
import type { SourceReader } from "./hooks/types"
import type { Executor, Json } from "./types"

/**
 * REST は sourceBoundaries と hidesUnknown: false、MCP は aiBoundaries と hidesUnknown: true を渡す。
 * hidesUnknown なら、isUnknownSource の source の Event と Resource を、id も含めて返さない
 */
export type ReadDeps = { boundaries: Boundaries; hidesUnknown: boolean; readers: Record<string, SourceReader>; now: () => number }

/** withheld は出さなかった値の path、untrusted は返した値のうち未信頼の値の path */
export type Shown<T> = T & { withheld: string[]; untrusted: string[] }
/** scanned は、窓で読む口が調べた行の数（8.3） */
export type Page<T> = { items: Shown<T>[]; nextCursor: string | null; scanned: number }

/** 時刻は Unix ミリ秒。省けるキーは、境界で出さないときに無い */
export type EventView = {
  id: number
  source: string
  type: string
  deduplicationKey: string
  resourceId: string | null
  occurredAt: number
  receivedAt: number
  actor?: string | null
  before?: Json
  after?: Json
  /** 一覧には入れない */
  payload?: Json
}
export type ResourceView = {
  id: string
  source: string
  type: string
  externalId: string
  state: string | null
  createdAt: number | null
  updatedAt: number
  observedAt: number
  title?: string | null
  url?: string | null
  data?: Json
  /** 一覧には入れない */
  detail?: Json
}
export type Relation = { fromId: string; toId: string; type: string; origin: string }
export type Relations = { relations: Relation[]; truncated: boolean }
export type ResourceDetail = { resource: Shown<ResourceView>; events: Shown<EventView>[]; relations: Relation[] }

/** 引数は、URL の文字列のまま渡す。形の検査は、REST と MCP で同じになるよう、ここの関数が行う */
export type EventQuery = { since?: string; until?: string; source?: string; type?: string; resource?: string; cursor?: string; limit?: string }
export type ResourceQuery = { source?: string; type?: string; state?: string; q?: string; cursor?: string; limit?: string }
export type RelationQuery = { resource?: string; depth?: string }

export type QueryProblem = { path: string; message: string }
export type Read<T> = { ok: true; value: T } | { ok: false; problems: QueryProblem[] }

export async function listEvents(exec: Executor, deps: ReadDeps, query: EventQuery): Promise<Read<Page<EventView>>> {
  throw new Error("まだ無い: #77")
}

export async function readEvent(exec: Executor, deps: ReadDeps, id: number): Promise<Shown<EventView> | null> {
  throw new Error("まだ無い: #77")
}

export async function listResources(exec: Executor, deps: ReadDeps, query: ResourceQuery): Promise<Read<Page<ResourceView>>> {
  throw new Error("まだ無い: #77")
}

export async function readResource(exec: Executor, deps: ReadDeps, id: string): Promise<ResourceDetail | null> {
  throw new Error("まだ無い: #77")
}

export async function listRelations(exec: Executor, deps: ReadDeps, query: RelationQuery): Promise<Read<Relations>> {
  throw new Error("まだ無い: #77")
}
