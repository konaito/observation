import { KEPT_INPUT } from "./judgment"
import type { Poller } from "./poll"
import type { Executor, Statement } from "./types"

export type RetentionRule = { source: string; retentionDays: number }

export const RETENTION_POLLER = "retention"
export const PURGED_EVENTS_MAX = 200
export const PURGED_RESOURCES_MAX = 100
const RETENTION_EVERY_MINUTES = 60
const DAY = 24 * 60 * 60_000
export const JUDGMENT_INPUT_KEPT_MS = 30 * DAY
export const PURGED_INPUTS_MAX = 100

// batch の文は順に流れるので、NOT EXISTS は1つ目の文が消した後の表を見る。Event が残っている間は、それが指す Resource と関連を残す
const EXPIRED_RESOURCES = `SELECT id FROM resources WHERE source = ?1 AND observed_at < ?2 ORDER BY observed_at LIMIT ${PURGED_RESOURCES_MAX}`
const NO_EXPIRED_EVENTS = "NOT EXISTS (SELECT 1 FROM observation_events WHERE source = ?1 AND received_at < ?2)"
const PURGE = [
  `DELETE FROM observation_events WHERE rowid IN (SELECT rowid FROM observation_events WHERE source = ?1 AND received_at < ?2 ORDER BY received_at LIMIT ${PURGED_EVENTS_MAX})`,
  `DELETE FROM resource_relations WHERE from_id IN (${EXPIRED_RESOURCES}) AND ${NO_EXPIRED_EVENTS}`,
  `DELETE FROM resources WHERE id IN (${EXPIRED_RESOURCES}) AND ${NO_EXPIRED_EVENTS}`,
]

function purge({ source, retentionDays }: RetentionRule, now: number): Statement[] {
  // 0日や NaN を黙って受けると、いまより前の行が全部対象になるか、1行も消えないまま溜まる
  if (!(Number.isSafeInteger(retentionDays) && retentionDays >= 1)) throw new RangeError(`${source} の retentionDays は1以上の整数にする`)
  return PURGE.map((sql) => ({ sql, params: [source, now - retentionDays * DAY] }))
}

/** rules にある source の、期間を過ぎた行だけを消す。1回の batch で流し、1つの source で消す数に上限を置く。上限に届いたら more が true */
export async function purgeExpired(exec: Executor, rules: RetentionRule[], now: number): Promise<{ more: boolean }> {
  if (rules.length === 0) return { more: false }
  const results = await exec.batch(rules.flatMap((rule) => purge(rule, now)))
  const changes = (rule: number, statement: number) => results[rule * PURGE.length + statement].changes
  return { more: rules.some((_, i) => changes(i, 0) >= PURGED_EVENTS_MAX || changes(i, 2) >= PURGED_RESOURCES_MAX) }
}

/** Event を返さず、消すだけの Poller */
export function retentionPoller(rules: RetentionRule[]): Poller {
  return {
    name: RETENTION_POLLER,
    everyMinutes: RETENTION_EVERY_MINUTES,
    adapter: { id: RETENTION_POLLER },
    cost: { queries: 1, requests: 0 },
    async poll(_position, now, ctx) {
      const { more } = await purgeExpired(ctx.exec, rules, now)
      return { observation: { events: [], resources: [] }, position: "", more }
    },
  }
}

/** AI の判定に送った値と AI の理由を、作ってから30日で消す。判定の結果と費用は残す（docs/design/phase-5-ai.md の4.1）。判定の段が流す */
export function purgeJudgmentInputs(now: number): Statement {
  return {
    sql: `UPDATE judgments SET input = NULL, reason = NULL WHERE execution_id IN (SELECT execution_id FROM judgments WHERE ${KEPT_INPUT} AND created_at < ? ORDER BY created_at LIMIT ${PURGED_INPUTS_MAX})`,
    params: [now - JUDGMENT_INPUT_KEPT_MS],
  }
}
