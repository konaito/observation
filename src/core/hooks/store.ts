import type { Executor } from "../types"
import type { ErrorCode, ExecutionStatus, Hook, HookDefinition, HookDeps } from "./types"

export type HookVersion = { hookId: string; version: number; definition: HookDefinition; createdAt: number; createdBy: string | null }

export type Execution = {
  id: string
  hookId: string
  hookVersion: number
  eventId: number
  depth: number
  status: ExecutionStatus
  attempts: number
  maxAttempts: number
  dueAt: number
  expiresAt: number
  request: string | null
  responseStatus: number | null
  responseExcerpt: string | null
  errorCode: ErrorCode | null
  error: string | null
  createdAt: number
  updatedAt: number
  startedAt: number | null
  finishedAt: number | null
}

export type Refusal = { ok: false; status: 404 | 409; error: string }

export async function createHook(exec: Executor, input: { definition: HookDefinition; enabled: boolean; createdBy: string | null }, now: number): Promise<Hook> {
  throw new Error("まだ無い: #33")
}

export async function updateHook(
  exec: Executor,
  id: string,
  input: { version: number; definition?: HookDefinition; enabled?: boolean; createdBy: string | null },
  now: number,
): Promise<{ ok: true; hook: Hook } | Refusal> {
  throw new Error("まだ無い: #33")
}

export async function deleteHook(exec: Executor, id: string, now: number): Promise<boolean> {
  throw new Error("まだ無い: #33")
}

export async function readHooks(exec: Executor): Promise<Hook[]> {
  throw new Error("まだ無い: #33")
}

export async function readHook(exec: Executor, id: string): Promise<{ hook: Hook; versions: HookVersion[] } | null> {
  throw new Error("まだ無い: #33")
}

export async function readExecutions(exec: Executor, filter: { hookId?: string; status?: ExecutionStatus; limit: number }): Promise<Execution[]> {
  throw new Error("まだ無い: #33")
}

export async function readExecution(exec: Executor, id: string): Promise<Execution | null> {
  throw new Error("まだ無い: #33")
}

export async function runHook(exec: Executor, deps: HookDeps, id: string, eventId: number): Promise<{ ok: true; execution: Execution } | Refusal> {
  throw new Error("まだ無い: #33")
}

export async function retryExecution(exec: Executor, id: string, now: number): Promise<{ ok: true; execution: Execution } | Refusal> {
  throw new Error("まだ無い: #33")
}
