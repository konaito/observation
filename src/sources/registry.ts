import type { SourceReader } from "../core/hooks/types"
import type { Poller } from "../core/poll"
import type { Executor } from "../core/types"
import type { HookEnv } from "../server/hook-env"
import { github } from "./github/adapter"
import { catchUpEvents } from "./github/catch-up"
import { githubReader } from "./github/reader"

export type CatchUp = (exec: Executor, now: number) => Promise<void>

export const readers: Record<string, SourceReader> = { [github.id]: githubReader }

export const catchUps: CatchUp[] = [catchUpEvents]

export function pollers(env: HookEnv): Poller[] {
  throw new Error("まだ無い: #33、#36")
}
