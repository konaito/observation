// AI の判定の記録、予約、精算（docs/design/phase-5-ai.md の3.4、4章、5章）
import type { AiBoundaries } from "./boundary"
import type { ErrorCode, HookDeps, JudgeSpec, Scope } from "./hooks/types"
import type { JudgeAnswer, JudgeInput } from "./judge"
import type { Executor, Statement } from "./types"

// judgments_open_idx と judgments_input_idx の WHERE と同じ式。書く所ごとに式を変えると、SQLite が部分索引を使えない（https://sqlite.org/partialindex.html）
export const OPEN_JUDGMENT = "finished_at IS NULL"
export const KEPT_INPUT = "input IS NOT NULL"

/** jobs の行の名前。next_at は 429 と混雑で止めている時刻、stopped_* は鍵か設定の誤りで止めた記録 */
export const JUDGE_JOB = "judge"
/** 費用と回数の上限を数える長さ。予約の文と readUsage が同じ窓で数える */
export const USAGE_WINDOW_MS = 24 * 60 * 60_000

export type JudgmentState = "queued" | "calling" | "done"
export type Outcome = "yes" | "no" | "refused" | "malformed" | "failed" | "unavailable" | "limited" | "withheld" | "cancelled"
/** judgments.input の JSON。truncated は data の上限で切った値の path、bytes は promptBytes(data)、prompt は PROMPT_VERSION */
export type JudgedInput = JudgeInput & { truncated: string[]; bytes: number; prompt: string }

/** 境界で出さない値が fields にあれば ok: false。送る側は judge_withheld にする。isUnknownSource の source の値は、path を問わず出さない */
export function judgeInput(scope: Scope, judge: JudgeSpec, boundaries: AiBoundaries): { ok: true; input: JudgedInput } | { ok: false; error: string } {
  throw new Error("まだ無い: #75")
}

/** 付録Aの A-1。実行の行を作るか書き換える文の後に、同じ batch で流す */
export function queueJudgment(waiting: { executionId: string; hookId: string; hookVersion: number; eventId: number; input: JudgedInput; request: string }, now: number): Statement {
  throw new Error("まだ無い: #75")
}

/** tick の judge の段（3.4） */
export async function runJudgments(exec: Executor, deps: HookDeps): Promise<void> {
  throw new Error("まだ無い: #75")
}

export type Settled =
  | { kind: "done"; outcome: Outcome; errorCode: ErrorCode | null }
  | { kind: "again"; afterMs: number }
  | { kind: "paused"; until: number }
  | { kind: "stopped"; reason: "auth" | "config" }

/** 3.5の表。attempts は、この答えの呼び出しを含む回数 */
export function outcomeOf(answer: JudgeAnswer, attempts: number): Settled {
  throw new Error("まだ無い: #75")
}

/** POST /api/hooks/:id/test の judge: true。台帳に worstCost で予約して1回呼ぶ。judgments と executions には書かない */
export async function judgeOnce(exec: Executor, deps: HookDeps, input: JudgedInput, hookId: string): Promise<{ ok: true; answer: JudgeAnswer; costNusd: number } | { ok: false; errorCode: ErrorCode; error: string }> {
  throw new Error("まだ無い: #75")
}

/** 直近24時間。testCalls は calls に含む */
export type Usage = { calls: number; testCalls: number; costNusd: number; pausedUntil: number | null; stopped: { reason: string; at: number } | null }

export async function readUsage(exec: Executor, now: number): Promise<Usage> {
  const [counted, jobs] = await exec.batch([
    { sql: "SELECT count(*) AS calls, coalesce(sum(judgment_id IS NULL), 0) AS testCalls, coalesce(sum(cost_nusd), 0) AS costNusd FROM ai_calls WHERE at > ?", params: [now - USAGE_WINDOW_MS] },
    { sql: "SELECT next_at, stopped_reason, stopped_at FROM jobs WHERE name = ?", params: [JUDGE_JOB] },
  ])
  const { calls, testCalls, costNusd } = counted.rows[0] as { calls: number; testCalls: number; costNusd: number }
  const job = jobs.rows[0] as { next_at: number | null; stopped_reason: string | null; stopped_at: number | null } | undefined
  return {
    calls,
    testCalls,
    costNusd,
    pausedUntil: job?.next_at != null && job.next_at > now ? job.next_at : null,
    stopped: job?.stopped_reason != null && job.stopped_at != null ? { reason: job.stopped_reason, at: job.stopped_at } : null,
  }
}
