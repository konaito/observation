import type { Executor, Json, Observation, SourceAdapter, Statement } from "./types"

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

export function planRecord<Env, Accepted>(adapter: SourceAdapter<Env, Accepted>, observation: Observation, receivedAt: number): Statement[] {
  throw new Error("not implemented")
}

export async function record<Env, Accepted>(exec: Executor, adapter: SourceAdapter<Env, Accepted>, observation: Observation, receivedAt: number): Promise<RecordResult> {
  throw new Error("not implemented")
}

export async function readResource(exec: Executor, id: string): Promise<StoredResource | null> {
  throw new Error("not implemented")
}

export async function readEvents(exec: Executor, resourceId: string, limit: number): Promise<StoredEvent[]> {
  throw new Error("not implemented")
}

export async function readRelations(exec: Executor, resourceId: string, limit: number): Promise<StoredRelation[]> {
  throw new Error("not implemented")
}

export function assertD1Limits(statement: Statement): void {
  throw new Error("not implemented")
}
