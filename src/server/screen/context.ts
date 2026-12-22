import type { Context } from "hono"
import type { Boundaries } from "../../core/boundary"
import { d1Executor } from "../../core/d1"
import type { HookDeps } from "../../core/hooks/types"
import type { Executor } from "../../core/types"
import { personBoundaries } from "../../sources/boundaries"
import { readers } from "../../sources/registry"
import type { Caller } from "../access"
import { hookDeps, type HookEnv } from "../hook-env"
import { repoNames, type RepoNames } from "../repos"

export type Screen = {
  exec: Executor
  /** 秘密の値を持たない。boundaries は、Hook が送る要求と同じ境界 */
  deps: HookDeps
  /** 介入と Event と Resource を見せるときの境界 */
  shown: Boundaries
  displayRepo: RepoNames["displayRepo"]
  caller: Caller
  now: number
}

/** routes/(screen)/_middleware.ts が受けて、500 の画面にする */
export class UnreadableError extends Error {
  constructor(cause: unknown) {
    super(`D1を読めなかった: ${cause}`, { cause })
  }
}

export function executorOf(c: Context): Executor {
  const exec = d1Executor((c.env as HookEnv).DB)
  return {
    batch: (statements) =>
      exec.batch(statements).catch((error: unknown) => {
        throw new UnreadableError(error)
      }),
  }
}

export function screenOf(c: Context): Screen {
  const env = c.env as HookEnv
  return {
    exec: executorOf(c),
    deps: hookDeps({ ...env, HOOK_SECRETS: undefined }, readers),
    shown: personBoundaries(env),
    displayRepo: repoNames(env.REPO_ALIASES).displayRepo,
    caller: c.get("caller"),
    now: Date.now(),
  }
}
