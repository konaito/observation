// yonabe.hook を書いた導入先で、受け口が pending のまま残した行に、Hook の実行の結果を写す（docs/design/phase-3-executions.md の7.3）。
// 写すのは終わった実行だけで、1行につき1回だけ書く。終わっていない実行と、実行の無い行は、画面にだけ状態を出す
import type { Executor } from "../core/types"
import { GITHUB_SOURCE } from "../sources/github/map"
import { formatTime } from "./layout"
import { errorWord, isHeld, isJudging } from "./screen/words"
import { classify, clip, type Outcome } from "./yonabe"

export type HookNote = { state: HookNoteState; text: string }
export type HookNoteState =
  | "no-event"
  | "no-hook"
  | "stopped"
  | "before-hook"
  | "undecided"
  | "unmatched"
  | "approval"
  | "judging"
  | "delayed"
  | "held"
  | "limited"
  | "paused"
  | "retrying"
  | "unbuilt"
  | "queued"
  | "sending"
  | "untracked"

export type HookCopy = { outcome: Extract<Outcome, "accepted" | "active" | "rejected" | "failed">; httpStatus: number | null; attempts: number; reason: string | null; runId: string | null }

export type HookFound = {
  delivery_id: string
  event_id: number
  received_at: number
  status: string | null
  approval: string | null
  attempts: number | null
  due_at: number | null
  expires_at: number | null
  response_status: number | null
  response_excerpt: string | null
  error_code: string | null
  error: string | null
  run_id: string | null
  run_state: string | null
  result: string | null
  hook_id: string | null
  enabled: number | null
  paused_until: number | null
  stopped_reason: string | null
  after_event_id: number | null
  active_since: number | null
  dispatched: number | null
}

// observation_events は (source, dedup_key) の一意索引、executions と hooks と jobs は主キーで引く
export function lookupSql(count: number): string {
  const keys = Array.from({ length: count }, (_, i) => `?${i + 3}`).join(", ")
  return `SELECT o.dedup_key AS delivery_id, o.id AS event_id, o.received_at,
  x.status, x.approval, x.attempts, x.due_at, x.expires_at, x.response_status, x.response_excerpt, x.error_code, x.error, x.run_id, x.run_state, x.result,
  h.id AS hook_id, h.enabled, h.paused_until, h.stopped_reason, h.after_event_id, h.active_since,
  (SELECT CAST(position AS INTEGER) FROM jobs WHERE name = 'dispatch') AS dispatched
FROM observation_events o
LEFT JOIN executions x ON x.id = ?1 || ':' || o.id
LEFT JOIN hooks h ON h.id = ?1
WHERE o.source = ?2 AND o.dedup_key IN (${keys})`
}

// 受け口の経路が先に書き終えた行（重ねて動かす期間の残り）は上書きしない
export const COPY_SQL = `UPDATE yonabe_requests SET outcome = ?1, http_status = ?2, attempts = ?3, reason = ?4, run_id = ?5, updated_at = ?6
WHERE delivery_id = ?7 AND outcome = 'pending'`

const STOPPED: Record<string, string> = {
  consecutive_failures: "Hook が止まっている（3件続けて失敗）",
  consecutive_run_failures: "Hook が止まっている（頼んだ仕事が3件続けて失敗）",
  hourly_limit: "Hook が止まっている（1時間の上限）",
}

function resultError(result: string | null): string | null {
  if (result === null) return null
  try {
    const error = (JSON.parse(result) as { error?: unknown } | null)?.error
    return typeof error === "string" && error ? clip(error) : null
  } catch {
    return null
  }
}

// いまの経路と同じ形（error（code））の理由にする。response_excerpt は Hook の経路が伏せた後の値
const responseReason = (status: number | null, excerpt: string | null) => (status === null ? null : (classify(status, excerpt ?? "", null).reason ?? `HTTP ${status}`))

const note = (state: HookNoteState, text: string) => ({ note: { state, text } })

export function hookResultOf(found: HookFound | undefined, hookId: string, now: number): { copy: HookCopy } | { note: HookNote } {
  if (!found) return note("no-event", "Core に Event が無い（scripts/backfill-core.ts で埋まる）")
  const copy = (outcome: HookCopy["outcome"], reason: string | null) => ({
    copy: { outcome, httpStatus: found.response_status, attempts: found.attempts ?? 0, reason, runId: found.run_id },
  })
  switch (found.status) {
    case null:
      if (found.hook_id === null) return note("no-hook", `Hook ${hookId} が無い`)
      if (found.enabled === 0) return note("stopped", (found.stopped_reason && STOPPED[found.stopped_reason]) ?? "Hook が止まっている")
      if (found.event_id <= (found.after_event_id ?? 0) || found.received_at < (found.active_since ?? 0)) return note("before-hook", "Hook を有効にする前のラベル")
      if (found.dispatched === null || found.event_id > found.dispatched) return note("undecided", "Hook の判定を待っている")
      return note("unmatched", "Hook の条件に合わなかった")
    case "waiting":
      if (found.approval === "pending") return note("approval", "承認待ち")
      if (isJudging({ status: found.status, approval: found.approval, dueAt: found.due_at, expiresAt: found.expires_at })) return note("judging", "AI の判定待ち。当てはまると答えるまで送らない")
      return note("delayed", `${formatTime(found.due_at)} に送る`)
    case "pending":
      if (isHeld({ status: found.status, dueAt: found.due_at, expiresAt: found.expires_at }))
        return note("held", `429 で止め置いている。429 を受けた1件が送れたら、${found.error_code === "template" ? "戻して失敗にする" : "順に戻して送る"}`)
      if (found.error_code === "limited") return note("limited", `429 で ${formatTime(found.due_at)} に送り直す`)
      if ((found.paused_until ?? 0) > now) return note("paused", `429 で ${formatTime(found.paused_until)} まで止めている`)
      if (found.error_code === "transient") return note("retrying", `一時的な失敗。${formatTime(found.due_at)} に送り直す`)
      if (found.error_code === "template") return note("unbuilt", `${errorWord("template")}。次の tick で失敗にする`)
      return note("queued", "次の tick で送る")
    case "sending":
      return note("sending", "送っている")
    case "sent":
      if (found.run_id !== null) return copy(found.response_status === 409 ? "active" : "accepted", null)
      if (found.run_state === null) return note("untracked", "Hook に track が無いので、run を読めない")
      return copy("rejected", resultError(found.result) ?? responseReason(found.response_status, found.response_excerpt))
    case "failed":
      if (found.error_code === "rejected") return copy("rejected", responseReason(found.response_status, found.response_excerpt))
  }
  return copy("failed", clip([found.error_code ?? found.status, found.error].filter(Boolean).join(": ")))
}

type PendingRow = { deliveryId: string; outcome: string; httpStatus: number | null; attempts: number; reason: string | null; runId: string | null; updatedAt: number }

/** pending の行だけを引き、終わった実行は行に写して D1 にも書き、ほかは hook に画面の文言を付ける。rows をその場で書き換える */
export async function withHookResults<R extends PendingRow>(exec: Executor, hookId: string, rows: (R & { hook?: HookNote })[], now: number): Promise<void> {
  const pending = rows.filter((r) => r.outcome === "pending")
  if (pending.length === 0) return
  const [found] = await exec.batch([{ sql: lookupSql(pending.length), params: [hookId, GITHUB_SOURCE, ...pending.map((r) => r.deliveryId)] }])
  const byDelivery = new Map((found.rows as HookFound[]).map((f) => [f.delivery_id, f]))
  const copies: { row: R; copy: HookCopy }[] = []
  for (const row of pending) {
    const r = hookResultOf(byDelivery.get(row.deliveryId), hookId, now)
    if ("note" in r) row.hook = r.note
    else copies.push({ row, copy: r.copy })
  }
  if (copies.length === 0) return
  const written = await exec.batch(copies.map(({ row, copy: c }) => ({ sql: COPY_SQL, params: [c.outcome, c.httpStatus, c.attempts, c.reason, c.runId, now, row.deliveryId] })))
  // 読んだ後に受け口の経路が書き終えた行は D1 に残った値が正しい。手元だけ写すと、次に開いたときに表示が戻る
  copies.forEach(({ row, copy: c }, i) => {
    if (written[i].changes > 0) Object.assign(row, { outcome: c.outcome, httpStatus: c.httpStatus, attempts: c.attempts, reason: c.reason, runId: c.runId, updatedAt: now })
  })
}
