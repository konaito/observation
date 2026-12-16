import { d1Executor } from "../core/d1"
import { dispatch, prepareWaiting } from "../core/hooks/dispatch"
import { emitSchedules } from "../core/hooks/schedule"
import { sendDue } from "../core/hooks/send"
import { runPollers } from "../core/poll"
import type { Executor } from "../core/types"
import { catchUps, pollers, readers } from "../sources/registry"
import { hookDeps, type HookEnv } from "./hook-env"

async function markTick(exec: Executor, now: number): Promise<{ hasHooks: boolean }> {
  throw new Error("まだ無い: #33")
}

// 1つの段が失敗しても次の段へ進む。どの段も D1 の時刻と位置で続きを決めるので、抜けた分は次の tick が行う
async function stage(log: (line: string) => void, name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run()
  } catch (error) {
    log(`tick ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function tick(env: HookEnv, now: number): Promise<void> {
  const deps = hookDeps(env, readers)
  if (Object.keys(deps.targets).length === 0) return
  const exec = d1Executor(env.DB)
  const { hasHooks } = await markTick(exec, now)
  if (hasHooks) for (const catchUp of catchUps) await stage(deps.log, "catch-up", () => catchUp(exec, now))
  if (hasHooks) await stage(deps.log, "schedule", () => emitSchedules(exec, now))
  await stage(deps.log, "poll", () => runPollers(exec, pollers(env, deps), now))
  if (!hasHooks) return
  await stage(deps.log, "dispatch", () => dispatch(exec, deps))
  await stage(deps.log, "waiting", () => prepareWaiting(exec, deps))
  await stage(deps.log, "send", () => sendDue(exec, deps))
}
