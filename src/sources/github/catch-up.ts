import type { Executor } from "../../core/types"
import { EVENTS_PER_STATEMENT, eventsStep } from "./backfill-sql"
import { GITHUB_SOURCE } from "./map"

const MINUTE = 60_000
export const CATCH_UP_EVERY_MS = 5 * MINUTE
/** 受け口が events と Core の間にいる行を先に写さないための待ち */
export const CATCH_UP_SETTLE_MS = 2 * MINUTE
export const CATCH_UP_JOB = `catchup:${GITHUB_SOURCE}`

const SAVE =
  "INSERT INTO jobs (name, position, next_at, updated_at) VALUES (?, ?, ?, ?) " +
  "ON CONFLICT(name) DO UPDATE SET position = CAST(max(CAST(jobs.position AS INTEGER), CAST(excluded.position AS INTEGER)) AS TEXT), next_at = excluded.next_at, updated_at = excluded.updated_at"

/** events にあって Core に無い Event を写す。初めて動くときは位置を覚えるだけで、それより前は scripts/backfill-core.ts が写す */
export async function catchUpEvents(exec: Executor, now: number): Promise<void> {
  const [job, newest] = await exec.batch([
    { sql: "SELECT position, next_at FROM jobs WHERE name = ?", params: [CATCH_UP_JOB] },
    { sql: "SELECT id FROM events WHERE received_at <= ? ORDER BY received_at DESC LIMIT 1", params: [now - CATCH_UP_SETTLE_MS] },
  ])
  const saved = job.rows[0] as { position: string; next_at: number } | undefined
  if (saved && saved.next_at > now) return
  const settled = (newest.rows[0]?.id as number | undefined) ?? 0
  const from = saved ? Number(saved.position) : settled
  const to = Math.min(settled, from + EVENTS_PER_STATEMENT)
  const behind = to < settled
  await exec.batch([
    ...(to > from ? [{ sql: eventsStep(from + 1, to).apply, params: [] }] : []),
    { sql: SAVE, params: [CATCH_UP_JOB, String(Math.max(from, to)), behind ? now : now + CATCH_UP_EVERY_MS, now] },
  ])
}
