import type { HookDeps, SourceReader } from "../core/hooks/types"

export type HookEnv = { DB: D1Database; HOOK_TARGETS?: string; HOOK_SECRETS?: string; DEV_NO_AUTH?: string }

export function hookDeps(env: HookEnv, readers: Record<string, SourceReader>): HookDeps {
  throw new Error("まだ無い: #30")
}
