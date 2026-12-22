import { boundariesForAi, type AiBoundaries, type Boundaries } from "../boundary"
import type { JudgeSettings } from "../judge"
import type { Executor, Json } from "../types"

export type Op = "eq" | "in" | "contains" | "gt" | "gte" | "lt" | "lte" | "exists" | "empty"
/** AI が真偽を答える条件。path、op、value は judgment.match、eq、true に決まっている（docs/design/phase-5-ai.md の3.1） */
export type JudgeSpec = { question: string; fields: string[] }
export type Condition = { path: string; op: Op; value?: Json; not?: boolean; ignoreCase?: boolean; judge?: JudgeSpec }
export type ConditionGroup = Condition | { any: Condition[] }
export type Trigger = { event: string | string[]; delayMinutes?: number } | { schedule: { cron: string; timezone: string } }

/** 相手に頼んだ仕事の状態。要求を相手が受け付けたかは ExecutionStatus に持つ */
export type RunState = "queued" | "running" | "needs_input" | "succeeded" | "failed" | "cancelled" | "unknown"
/** 頼んだ仕事の状態の読み方。path と states のほかには、応答の JSON の中の場所を run.state の形で書く */
export type Track = {
  id: string
  path: string
  state: string | string[]
  /** 鍵は RunState、値は相手の値を文字列にしたもの */
  states: Partial<Record<Exclude<RunState, "unknown">, string[]>> & { succeeded: string[]; failed: string[] }
  url?: string
  artifactUrls?: string[]
  question?: string
  error?: string
  errorCode?: string
  retryAt?: string
}
/** executions.result の JSON。errorCode と retryAt のキーは、track に場所を書いた Hook の結果にだけある */
export type RunResult = { url: string | null; artifactUrls: string[]; error: string | null; checkError: string | null; errorCode?: string | null; retryAt?: number | null }

export type HttpAction = {
  type: "http"
  target: string
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
  path: string
  headers?: Record<string, string>
  body?: Json
  acceptStatus?: number[]
  track?: Track
}
/** 設定の notify（既定の通知先）へ知らせる短い形。送る前に HttpAction に直す（notify.ts） */
export type NotifyAction = { type: "notify"; content?: string }
export type Action = HttpAction | NotifyAction
export type Policy = { maxPerHour?: number; maxAttempts?: number; approval?: boolean; review?: boolean; cooldownMinutes?: number; stopOnRunFailures?: boolean }
export type HookDefinition = { name: string; trigger: Trigger; conditions: ConditionGroup[]; action: Action; policy?: Policy }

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
export type ErrorCode =
  | "limited"
  | "transient"
  | "rejected"
  | "template"
  | "config"
  | "lost"
  | "condition"
  | "depth_limit"
  | "hourly_limit"
  | "hook_stopped"
  | "rejected_by_person"
  | "approval_required"
  | "cooldown"
  | "judged_no"
  | "judge_refused"
  | "judge_malformed"
  | "judge_failed"
  | "judge_unavailable"
  | "judge_limited"
  | "judge_withheld"
export type PreparedRequest = {
  target: string
  method: string
  path: string
  headers: Record<string, string>
  body: Json | null
  acceptStatus: number[]
  /** body の中で未信頼の値を差し込んだ位置の JSON Pointer（RFC 6901）。1つも無いときと、足す前に書いた executions.request では、キーが無い */
  untrusted?: string[]
}

export type Scope = { event: { [key: string]: Json }; resource: { [key: string]: Json } | null; hook: { id: string; name: string }; execution: { id: string } }

// Core の外にある値の読み方。鍵は source の値
export type SourceReader = {
  payloads(exec: Executor, dedupKeys: string[]): Promise<Map<string, string | null>>
  details(exec: Executor, externalIds: string[]): Promise<Map<string, { [key: string]: Json }>>
}

/** approval が true の宛先へは、人の承認なしに送らない */
export type Targets = Record<string, { origin: string; approval?: boolean }>
/** 既定の通知先。target は targets の名前。site は user-agent に入れる自分の URL */
export type Notify = { kind: "discord"; target: string; site?: string }

export type HookDeps = {
  targets: Targets
  /** 無いか null なら、設定に notify が無いか、その宛先が targets に無い */
  notify?: Notify | null
  secrets: Record<string, Record<string, string>>
  readers: Record<string, SourceReader>
  boundaries: Boundaries
  /** 無いか null なら、設定の ai か鍵が無い */
  judge?: JudgeSettings | null
  /** AI の判定に送る値の境界。読むときは aiBoundariesOf を通す */
  aiBoundaries?: AiBoundaries
  fetch: (input: string, init: RequestInit) => Promise<Response>
  now: () => number
  log: (line: string) => void
}

/** 無ければ、どの source の値も AI に渡さない */
export const aiBoundariesOf = (deps: Pick<HookDeps, "aiBoundaries">): AiBoundaries => deps.aiBoundaries ?? boundariesForAi({}, [])

// executions の2つの部分索引の WHERE と同じ式。SQLite は、問い合わせの WHERE から索引の WHERE を導けるときだけ部分索引を使う（https://sqlite.org/partialindex.html）。
// 書く所ごとに式を変えると導けなくなるので、この定数をつなぐ
export const ACTIVE = "status IN ('waiting', 'pending', 'sending')"
// executions_check_idx の WHERE と同じ式
export const CHECKABLE = "check_at IS NOT NULL AND status IN ('sent', 'failed', 'expired')"
