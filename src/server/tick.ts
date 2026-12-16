import { d1Executor } from "../core/d1"
import { dispatch, prepareWaiting } from "../core/hooks/dispatch"
import { emitSchedules } from "../core/hooks/schedule"
import { sendDue } from "../core/hooks/send"
import { masker } from "../core/hooks/template"
import type { HookDeps } from "../core/hooks/types"
import { runPollers } from "../core/poll"
import type { Executor } from "../core/types"
import { catchUps, pollers, readers } from "../sources/registry"
import { hookDeps, type HookEnv } from "./hook-env"

const LAST_ERROR_CHARS = 500

// 実行環境が作る例外の文は、JSON.parse の SyntaxError のように、読めなかった値の一部を含む。文の代わりに投げた場所を残す
function describe(error: unknown): string {
  if (!(error instanceof Error)) return "Error でない値が投げられた"
  if (error.constructor === Error) return error.message
  const frames = (error.stack ?? "").replace(error.message, "").match(/^[ \t]+at .*$/gm) ?? []
  return [error.name, ...frames.slice(0, 3).map((frame) => frame.trim())].join(" ")
}

async function markTick(exec: Executor, now: number): Promise<{ hasHooks: boolean; lastError: string | null }> {
  const [marked, hooks] = await exec.batch([
    { sql: "INSERT INTO jobs (name, updated_at) VALUES ('tick', ?) ON CONFLICT(name) DO UPDATE SET updated_at = excluded.updated_at RETURNING last_error", params: [now] },
    { sql: "SELECT EXISTS (SELECT 1 FROM hooks WHERE enabled = 1) AS enabled", params: [] },
  ])
  return { hasHooks: hooks.rows[0].enabled === 1, lastError: marked.rows[0].last_error as string | null }
}

async function writeLastError(exec: Executor, lastError: string | null, now: number): Promise<void> {
  await exec.batch([
    {
      sql: "INSERT INTO jobs (name, last_error, updated_at) VALUES ('tick', ?, ?) ON CONFLICT(name) DO UPDATE SET last_error = excluded.last_error, updated_at = excluded.updated_at",
      params: [lastError, now],
    },
  ])
}

async function depsOrRecord(env: HookEnv, now: number): Promise<HookDeps> {
  try {
    return hookDeps(env, readers)
  } catch (error) {
    await writeLastError(d1Executor(env.DB), describe(error), now)
    throw error
  }
}

/** どの段も D1 の時刻と位置で続きを決めるので、失敗した段の分は次の tick が行う */
export async function tick(env: HookEnv, now: number): Promise<void> {
  const deps = await depsOrRecord(env, now)
  if (Object.keys(deps.targets).length === 0) return
  const exec = d1Executor(env.DB)
  const { hasHooks, lastError } = await markTick(exec, now)
  const stages = [
    ...catchUps.map((catchUp) => ({ name: "catch-up", needsHooks: true, run: () => catchUp(exec, now) })),
    { name: "schedule", needsHooks: true, run: () => emitSchedules(exec, now) },
    { name: "poll", needsHooks: false, run: () => runPollers(exec, pollers(env, deps), now) },
    { name: "dispatch", needsHooks: true, run: () => dispatch(exec, deps) },
    { name: "waiting", needsHooks: true, run: () => prepareWaiting(exec, deps) },
    { name: "send", needsHooks: true, run: () => sendDue(exec, deps) },
  ]
  const failures: string[] = []
  for (const { name, run } of stages.filter((s) => hasHooks || !s.needsHooks)) {
    try {
      await run()
    } catch (error) {
      failures.push(`${name}: ${describe(error)}`)
      deps.log(`tick ${failures[failures.length - 1]}`)
    }
  }
  const failed = failures.length > 0 ? masker(deps.secrets)(failures.join(" / ")).slice(0, LAST_ERROR_CHARS) : null
  if (failed !== lastError) await writeLastError(exec, failed, now)
}
