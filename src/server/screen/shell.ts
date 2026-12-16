import { PENDING } from "../../core/interventions"
import type { Executor } from "../../core/types"
import { WAITING_SHOWN } from "./nav"

export type Shell = { waiting: number; tickAt: number | null }

const WAITING = `SELECT count(*) AS n FROM (
  SELECT 1 FROM interventions i JOIN executions e ON e.id = i.execution_id
  WHERE i.${PENDING} AND i.expires_at > ?1 AND (i.kind <> 'approval' OR e.status = 'waiting')
  LIMIT ${WAITING_SHOWN + 1}
)`

export async function readShell(exec: Executor, now: number): Promise<Shell> {
  const [waiting, tick] = await exec.batch([
    { sql: WAITING, params: [now] },
    { sql: "SELECT updated_at AS updatedAt FROM jobs WHERE name = 'tick'", params: [] },
  ])
  return { waiting: waiting.rows[0].n as number, tickAt: (tick.rows[0]?.updatedAt as number | undefined) ?? null }
}
