import { EXPIRES_AFTER_MS } from "../../core/hooks/dispatch"
import { DELAY_MAX_MINUTES } from "../../core/hooks/definition"
import type { Poller } from "../../core/poll"
import type { Statement } from "../../core/types"

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

/** 待つ Hook は、受信から delayMinutes の上限と送る期限がたつまで本文を読む。それより短い保持は受けない */
export const PAYLOAD_RETENTION_MIN_DAYS = Math.ceil((DELAY_MAX_MINUTES * MINUTE + EXPIRES_AFTER_MS) / DAY)

/** 名前の ":" は、設定の source の id に使えない字なので、Source の Poller とぶつからない */
export const PAYLOAD_RETENTION_POLLER = "payload:github"
export const PAYLOADS_CLEARED_MAX = 100
const EVERY_MINUTES = 60

// 位置より後だけを events_received_idx で読む。消した行を読み直さず、期限内の行にも進まない
export const PAYLOAD_WINDOW = `SELECT id, received_at FROM events WHERE (received_at, id) > (?1, ?2) AND received_at < ?3 ORDER BY received_at, id LIMIT ${PAYLOADS_CLEARED_MAX}`
export const CLEAR_PAYLOADS = `UPDATE events SET payload = NULL WHERE id IN (SELECT id FROM (${PAYLOAD_WINDOW})) AND payload IS NOT NULL`

const POSITION = /^(\d+):(\d+)$/

/** events の行は残し、受信から days 日を過ぎた payload だけを空にする。position は読み終えた最後の行の "received_at:id" */
export function payloadRetentionPoller(days: number): Poller {
  return {
    name: PAYLOAD_RETENTION_POLLER,
    everyMinutes: EVERY_MINUTES,
    adapter: { id: PAYLOAD_RETENTION_POLLER },
    cost: { queries: 1, requests: 0 },
    async poll(position, now, ctx) {
      if (!(Number.isSafeInteger(days) && days >= PAYLOAD_RETENTION_MIN_DAYS)) throw new Error(`GITHUB_PAYLOAD_RETENTION_DAYS は ${PAYLOAD_RETENTION_MIN_DAYS} 以上の整数にする`)
      const [, receivedAt = "0", id = "0"] = POSITION.exec(position ?? "") ?? []
      const params = [Number(receivedAt), Number(id), now - days * DAY]
      const statements: Statement[] = [CLEAR_PAYLOADS, PAYLOAD_WINDOW].map((sql) => ({ sql, params }))
      const [, window] = await ctx.exec.batch(statements)
      const rows = window.rows as { id: number; received_at: number }[]
      const last = rows.at(-1)
      return {
        observation: { events: [], resources: [] },
        position: last ? `${last.received_at}:${last.id}` : (position ?? ""),
        more: rows.length === PAYLOADS_CLEARED_MAX,
      }
    },
  }
}
