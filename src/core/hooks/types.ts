import type { Executor, Json } from "../types"

export type Op = "eq" | "in" | "contains" | "gt" | "gte" | "lt" | "lte" | "exists" | "empty"
export type Condition = { path: string; op: Op; value?: Json; not?: boolean; ignoreCase?: boolean }
export type ConditionGroup = Condition | { any: Condition[] }
export type Trigger = { event: string | string[]; delayMinutes?: number } | { schedule: { cron: string; timezone: string } }
export type HttpAction = {
  type: "http"
  target: string
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
  path: string
  headers?: Record<string, string>
  body?: Json
  acceptStatus?: number[]
}
export type HookDefinition = { name: string; trigger: Trigger; conditions: ConditionGroup[]; action: HttpAction; policy?: { maxPerHour?: number; maxAttempts?: number } }

export type Hook = {
  id: string
  version: number
  enabled: boolean
  definition: HookDefinition
  afterEventId: number
  activeSince: number
  nextRunAt: number | null
  consecutiveFailures: number
  pausedUntil: number | null
  stoppedReason: string | null
  stoppedAt: number | null
}

export type ExecutionStatus = "waiting" | "pending" | "sending" | "sent" | "failed" | "skipped" | "cancelled" | "expired"
export type ErrorCode = "limited" | "transient" | "rejected" | "template" | "config" | "lost" | "condition" | "depth_limit" | "hourly_limit" | "hook_stopped"
export type PreparedRequest = { target: string; method: string; path: string; headers: Record<string, string>; body: Json | null; acceptStatus: number[] }

export type Scope = { event: { [key: string]: Json }; resource: { [key: string]: Json } | null; hook: { id: string; name: string }; execution: { id: string } }

// Core の外にある値の読み方。鍵は source の値
export type SourceReader = {
  payloads(exec: Executor, dedupKeys: string[]): Promise<Map<string, string | null>>
  details(exec: Executor, externalIds: string[]): Promise<Map<string, { [key: string]: Json }>>
}

export type Targets = Record<string, { origin: string }>

export type HookDeps = {
  targets: Targets
  secrets: Record<string, Record<string, string>>
  readers: Record<string, SourceReader>
  fetch: (input: string, init: RequestInit) => Promise<Response>
  now: () => number
  log: (line: string) => void
}

// executions_active_idx の WHERE と1文字も違わずに書かないと、SQLite はその部分索引を使わない（docs/design/phase-2-hooks.md の付録A）
export const ACTIVE = "status IN ('waiting', 'pending', 'sending')"
