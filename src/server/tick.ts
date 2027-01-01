import { d1Executor } from "../core/d1"
import { dispatch, prepareWaiting } from "../core/hooks/dispatch"
import { emitSchedules } from "../core/hooks/schedule"
import { HAS_HELD } from "../core/hooks/overdue"
import { sendDue } from "../core/hooks/send"
import { masker } from "../core/hooks/template"
import { trackingDue, trackRuns } from "../core/hooks/track"
import type { HookDeps } from "../core/hooks/types"
import { judgingDue, runJudgments } from "../core/judgment"
import { runPollers } from "../core/poll"
import type { Executor, Statement } from "../core/types"
import { sourcesIn } from "../sources/kinds"
import { catchUps, pollFetch, pollers, readers, type SourceEnv } from "../sources/registry"
import { hookDeps, type HookEnv } from "./hook-env"

const LAST_ERROR_CHARS = 500

// 実行環境が作る例外の文は、JSON.parse の SyntaxError のように、読めなかった値の一部を含む。文の代わりに投げた場所を残す
function describe(error: unknown): string {
  if (!(error instanceof Error)) return "Error でない値が投げられた"
  if (error.constructor === Error) return error.message
  const frames = (error.stack ?? "").replace(error.message, "").match(/^[ \t]+at .*$/gm) ?? []
  return [error.name, ...frames.slice(0, 3).map((frame) => frame.trim())].join(" ")
}

async function markTick(exec: Executor, now: number): Promise<{ hasHooks: boolean; holding: boolean; hasDue: boolean; judging: boolean; lastError: string | null }> {
  const [marked, hooks, tracking, judged] = await exec.batch([
    { sql: "INSERT INTO jobs (name, updated_at) VALUES ('tick', ?) ON CONFLICT(name) DO UPDATE SET updated_at = excluded.updated_at RETURNING last_error", params: [now] },
    { sql: `SELECT EXISTS (SELECT 1 FROM hooks WHERE enabled = 1) AS enabled, ${HAS_HELD} AS held`, params: [] },
    trackingDue(now),
    judgingDue(now),
  ])
  return { hasHooks: hooks.rows[0].enabled === 1, holding: hooks.rows[0].held === 1, hasDue: tracking.rows[0].due === 1, judging: judged.rows[0].due === 1, lastError: marked.rows[0].last_error as string | null }
}

const lastErrorOf = (lastError: string | null, now: number): Statement => ({
  sql: "INSERT INTO jobs (name, last_error, updated_at) VALUES ('tick', ?, ?) ON CONFLICT(name) DO UPDATE SET last_error = excluded.last_error, updated_at = excluded.updated_at",
  params: [lastError, now],
})

// updated_at は tick が落ち続けても進むので、monitor/ はこちらを読む
const completedAt = (now: number): Statement => ({ sql: "UPDATE jobs SET last_success_at = ? WHERE name = 'tick'", params: [now] })

async function depsOrRecord(env: HookEnv, now: number): Promise<HookDeps> {
  try {
    return hookDeps(env, readers)
  } catch (error) {
    await d1Executor(env.DB).batch([lastErrorOf(describe(error), now)])
    throw error
  }
}

/** どの段も D1 の時刻と位置で続きを決めるので、失敗した段の分は次の tick が行う */
export async function tick(env: HookEnv & SourceEnv, now: number): Promise<void> {
  const deps = await depsOrRecord(env, now)
  const sendsHooks = Object.keys(deps.targets).length > 0
  if (!sendsHooks && sourcesIn(env).length === 0 && !env.GITHUB_PAYLOAD_RETENTION_DAYS) return
  const exec = d1Executor(env.DB)
  const { hasHooks, holding, hasDue, judging, lastError } = await markTick(exec, now)
  const stages = [
    ...catchUps.map((catchUp) => ({ name: "catch-up", needsHooks: true, run: () => catchUp(exec, now) })),
    { name: "schedule", needsHooks: true, run: () => emitSchedules(exec, now) },
    { name: "poll", needsHooks: false, run: async () => runPollers(exec, await pollers(env, deps), now, pollFetch(env)) },
    // 有効な Hook が無くなっても、頼んだ仕事は読み終える
    ...(hasDue ? [{ name: "track", needsHooks: false, run: () => trackRuns(exec, deps) }] : []),
    // 最後の Hook を止めるか消した後も、溜めた期限切れの件数を Event にする
    { name: "dispatch", needsHooks: !holding, run: () => dispatch(exec, deps) },
    { name: "waiting", needsHooks: true, run: () => prepareWaiting(exec, deps) },
    { name: "send", needsHooks: true, run: () => sendDue(exec, deps) },
    // AI の待ち時間で送信を遅らせないよう、送信の後に置く。最後の Hook を止めた後も、取り消された判定を締める
    ...(judging ? [{ name: "judge", needsHooks: false, run: () => runJudgments(exec, deps) }] : []),
  ]
  const failures: string[] = []
  // 宛先の無い導入先は、観測だけをする。Hook の段は、宛先を足す前と同じく動かさない
  const runs = (s: (typeof stages)[number]) => (sendsHooks ? hasHooks || !s.needsHooks : s.name === "poll")
  for (const { name, run } of stages.filter(runs)) {
    try {
      await run()
    } catch (error) {
      failures.push(`${name}: ${describe(error)}`)
      deps.log(`tick ${failures[failures.length - 1]}`)
    }
  }
  const failed = failures.length > 0 ? masker(deps.secrets)(failures.join(" / ")).slice(0, LAST_ERROR_CHARS) : null
  const writes = [...(failed === lastError ? [] : [lastErrorOf(failed, now)]), ...(failed === null ? [completedAt(now)] : [])]
  if (writes.length > 0) await exec.batch(writes)
}
