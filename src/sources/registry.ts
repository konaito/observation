import type { HookDeps, SourceReader } from "../core/hooks/types"
import type { Poller } from "../core/poll"
import type { Executor } from "../core/types"
import { github } from "./github/adapter"
import { catchUpEvents } from "./github/catch-up"
import { githubReader } from "./github/reader"
import { watchPollers, type WatchSpec } from "./watch/adapter"

export type CatchUp = (exec: Executor, now: number) => Promise<void>

export const readers: Record<string, SourceReader> = { [github.id]: githubReader }

export const catchUps: CatchUp[] = [catchUpEvents]

export function pollers(env: { WATCHES?: string }, deps: Pick<HookDeps, "targets" | "secrets" | "fetch">): Poller[] {
  return env.WATCHES ? watchPollers(JSON.parse(env.WATCHES) as WatchSpec[], deps) : []
}
