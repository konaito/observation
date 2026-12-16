import { Cron } from "croner"
import type { Executor, Statement } from "../types"
import type { HookDefinition } from "./types"

export const SCHEDULE_SOURCE = "schedule"
export const SCHEDULE_TYPE = "schedule.triggered"

export function nextRun(cron: string, timezone: string, after: number): number | null {
  return new Cron(cron, { timezone, mode: "5-part" }).nextRun(new Date(after))?.getTime() ?? null
}

export function scheduleEvent(hookId: string, scheduledAt: number): { dedupKey: string; occurredAt: number; payload: string } {
  return { dedupKey: `${hookId}:${scheduledAt}`, occurredAt: scheduledAt, payload: JSON.stringify({ hookId, scheduledAt: new Date(scheduledAt).toISOString() }) }
}

type DueRow = { id: string; next_run_at: number; definition: string }

// 読んだ後に止めた Hook と、予定を変えた Hook では、どちらの文も0行になる
function advance(row: DueRow, now: number): Statement[] {
  const { trigger } = JSON.parse(row.definition) as HookDefinition
  if (!("schedule" in trigger)) return []
  const event = scheduleEvent(row.id, row.next_run_at)
  return [
    {
      sql:
        "INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload) " +
        "SELECT ?, ?, ?, NULL, NULL, ?, ?, NULL, NULL, ? FROM hooks WHERE id = ? AND enabled = 1 AND next_run_at = ? ON CONFLICT(source, dedup_key) DO NOTHING",
      params: [SCHEDULE_SOURCE, SCHEDULE_TYPE, event.dedupKey, event.occurredAt, now, event.payload, row.id, row.next_run_at],
    },
    {
      sql: "UPDATE hooks SET next_run_at = ? WHERE id = ? AND enabled = 1 AND next_run_at = ?",
      params: [nextRun(trigger.schedule.cron, trigger.schedule.timezone, now), row.id, row.next_run_at],
    },
  ]
}

export async function emitSchedules(exec: Executor, now: number): Promise<void> {
  const [due] = await exec.batch([
    {
      sql: "SELECT h.id, h.next_run_at, v.definition FROM hooks h JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version WHERE h.enabled = 1 AND h.next_run_at <= ?",
      params: [now],
    },
  ])
  const statements = (due.rows as DueRow[]).flatMap((row) => advance(row, now))
  if (statements.length > 0) await exec.batch(statements)
}
