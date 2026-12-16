import type { HookDefinition, Targets } from "./types"

export type DefinitionError = { path: string; message: string }

export function parseDefinition(input: unknown, targets: Targets): { ok: true; value: HookDefinition } | { ok: false; errors: DefinitionError[] } {
  throw new Error("まだ無い: #31")
}
