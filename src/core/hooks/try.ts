import type { Executor } from "../types"
import type { Evaluation } from "./conditions"
import type { HookDefinition, HookDeps, PreparedRequest } from "./types"

export type TryResult = { eventId: number; evaluation: Evaluation; request: PreparedRequest | null; error: string | null }

export async function tryHook(exec: Executor, deps: HookDeps, hook: { id: string; definition: HookDefinition }, eventId: number | null): Promise<TryResult[]> {
  throw new Error("まだ無い: #31")
}
