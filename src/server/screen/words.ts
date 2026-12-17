// 状態の言葉（docs/design/phase-6-dashboard.md の3.3）
import type { ExecutionSummary } from "../../core/hooks/store"
import type { ErrorCode, ExecutionStatus, RunState } from "../../core/hooks/types"

export type Tone = "good" | "bad"

const EXECUTION: Record<ExecutionStatus, string> = {
  waiting: "時刻を待っている",
  pending: "次の処理で送る",
  sending: "送っている",
  sent: "送った",
  failed: "失敗",
  skipped: "送らなかった",
  cancelled: "取り消した",
  expired: "期限切れ",
}

const RUN: Record<RunState, string> = {
  queued: "受け付けられた",
  running: "動いている",
  needs_input: "答えを待っている",
  succeeded: "終わった",
  failed: "失敗した",
  cancelled: "取り消された",
  unknown: "分からない",
}

const ERROR: Record<ErrorCode, string> = {
  limited: "相手が、時間を空けるよう求めた",
  transient: "つながらないか、相手が一時的に失敗した",
  rejected: "相手が断った",
  template: "要求を組み立てられなかった",
  config: "宛先か秘密の値が、無いか違う",
  lost: "送っている途中で止まり、届いたか分からない",
  condition: "条件に合わなくなった",
  depth_limit: "Hookの連鎖が深さの上限に達した",
  hourly_limit: "1時間の上限に達した",
  hook_stopped: "Hookが止まった",
  rejected_by_person: "人が断った",
  approval_required: "承認が要る宛先に、承認が無い",
  cooldown: "クールダウンの中",
  judged_no: "AIの判定が、当てはまらないと答えた",
  judge_refused: "AIが判定を断った",
  judge_malformed: "AIの答えの形が違った",
  judge_failed: "AIの呼び出しが続けて失敗した",
  judge_unavailable: "AIの判定を使えない",
  judge_limited: "AIの判定の上限に達した",
  judge_withheld: "AIに渡さない値を、判定が使っている",
}

/** 数だけを読む文と、行の無い選択肢は judging と held と unbuilt を渡す */
export type ExecutionState = Pick<ExecutionSummary, "status" | "approval"> & (Pick<ExecutionSummary, "dueAt" | "expiresAt" | "errorCode"> | { judging: boolean; held: boolean; unbuilt: boolean })

/** src/core/judgment.ts の awaitingJudgment と同じ形。SQL の NULL = NULL は真にならないので、due_at が無ければ判定待ちにしない */
export const isJudging = (state: { status: string | null; approval: string | null; dueAt: number | null; expiresAt: number | null } | { judging: boolean }): boolean =>
  "judging" in state ? state.judging : state.status === "waiting" && state.approval === null && state.dueAt !== null && state.dueAt === state.expiresAt

/** 429 で止め置いた実行。src/core/hooks/send.ts の HOLD_PAUSED と dispatch.ts が書き、RELEASE_HELD が戻す形（docs/design/phase-2-hooks.md の7.2） */
export const heldPending = (alias = "") => `${alias}status = 'pending' AND ${alias}due_at = ${alias}expires_at`

/** heldPending と同じ形。SQL の NULL = NULL は真にならないので、due_at が無ければ止め置きにしない */
export const isHeld = (state: { status: string | null; dueAt: number | null; expiresAt: number | null } | { held: boolean }): boolean =>
  "held" in state ? state.held : state.status === "pending" && state.dueAt !== null && state.dueAt === state.expiresAt

/** 要求を組み立てられず、止め置かれてもいない実行。src/core/hooks/dispatch.ts の assemble が書き、send.ts の attempt が送らずに template の失敗で終える（docs/design/phase-6-dashboard.md の3.3）。
 * IS で比べるのは、= だと error_code の無い行が NULL になり、件数の GROUP BY が「次の処理で送る」を2つに割るため */
export const unbuiltPending = (alias = "") => `${alias}status = 'pending' AND ${alias}error_code IS 'template' AND ${alias}due_at <> ${alias}expires_at`

/** unbuiltPending と同じ形 */
export const isUnbuilt = (state: Pick<ExecutionSummary, "status" | "errorCode" | "dueAt" | "expiresAt"> | { unbuilt: boolean }): boolean =>
  "unbuilt" in state ? state.unbuilt : state.status === "pending" && state.errorCode === "template" && !isHeld(state)

export const UNBUILT_DUE = "次の処理で失敗にする"

export const HELD_DUE = "429を受けた1件が送れたら、順に戻して送る"

/** 止め置いた間に組み立てられなかった実行は、戻した後の処理で template の失敗になる（docs/design/phase-6-dashboard.md の3.3） */
export const HELD_UNBUILT = "429を受けた1件が送れたら、戻して失敗にする"

export const executionWord = (state: ExecutionState): string =>
  isJudging(state) ? "AIの判定待ち" : state.status === "waiting" && state.approval === "pending" ? "承認待ち" : isHeld(state) ? "429で止め置いている" : isUnbuilt(state) ? UNBUILT_DUE : EXECUTION[state.status]

/** /executions の絞り込みは status の値で引くので、waiting を選ぶと承認待ちと判定待ちの実行も出る */
export const filterWord = (status: ExecutionStatus): string => (status === "waiting" ? "待っている（時刻、承認、AIの判定）" : EXECUTION[status])

export const executionTone = (status: ExecutionStatus): Tone | undefined => (status === "sent" ? "good" : status === "failed" ? "bad" : undefined)

export const runWord = (state: RunState): string => RUN[state]

export const runTone = (state: RunState): Tone | undefined => (state === "failed" ? "bad" : undefined)

/** 元の値を添えるのは、README と設計を引けるようにするため。前の版に戻したときは、知らない値が残る */
export const errorWord = (code: string): string => (Object.hasOwn(ERROR, code) ? `${ERROR[code as ErrorCode]}（${code}）` : code)
