import type { HookDefinition, PreparedRequest, RunState, Targets } from "./hooks/types"
import type { Executor, Statement } from "./types"

export type InterventionKind = "approval" | "review" | "question"
export type InterventionStatus = "pending" | "resolved" | "expired" | "cancelled"
export type Decision = "approve" | "reject" | "answer" | "dismiss"

export type Intervention = {
  id: string
  kind: InterventionKind
  status: InterventionStatus
  question: string | null
  executionId: string
  hook: { id: string; name: string; version: number; currentVersion: number | null }
  resource: { id: string; title: string | null; url: string | null } | null
  /** 承認のときだけ入れる */
  request: PreparedRequest | null
  runId: string | null
  runState: RunState | null
  sessionUrl: string | null
  artifactUrls: string[]
  createdAt: number
  expiresAt: number
  decision: Decision | null
  text: string | null
  respondedBy: string | null
  respondedAt: number | null
}

export type Answer = { decision: Decision; text: string | null; respondedBy: string }
export type AnswerRefusal = { ok: false; status: 400 | 404 | 409; error: string; intervention: Intervention | null }

/** 承認の実行の due_at と expires_at も、この長さで決める */
export const ANSWER_WITHIN_MS = 7 * 24 * 60 * 60_000
export const CLOSED_PER_TICK = 50

// interventions_pending_idx の WHERE と同じ式。理由は src/core/hooks/types.ts の ACTIVE と同じ
export const PENDING = "status = 'pending'"

// ほかの Event の時刻と同じ形（Date の toISOString）にする
const ISO_EXPIRES_AT = "strftime('%Y-%m-%dT%H:%M:%fZ', i.expires_at / 1000.0, 'unixepoch')"

const REQUESTED_VALUES = `json_object('interventionId', i.id, 'kind', i.kind, 'question', i.question, 'expiresAt', ${ISO_EXPIRES_AT},
    'executionId', e.id, 'hookId', e.hook_id, 'hookName', json_extract(v.definition, '$.name'), 'runId', e.run_id,
    'url', json_extract(e.result, '$.url'), 'artifactUrls', json(coalesce(json_extract(e.result, '$.artifactUrls'), '[]')))`

const FROM_INTERVENTION = `FROM interventions i JOIN executions e ON e.id = i.execution_id
JOIN observation_events o ON o.id = e.event_id
JOIN hook_versions v ON v.hook_id = e.hook_id AND v.version = e.hook_version`

const OPEN_APPROVAL = `INSERT INTO interventions (id, execution_id, kind, status, created_at, expires_at)
SELECT id || ':approval', id, 'approval', 'pending', ?2, expires_at FROM executions
WHERE id = ?1 AND status = 'waiting' AND approval = 'pending'
ON CONFLICT(id) DO UPDATE SET status = 'pending', created_at = excluded.created_at, expires_at = excluded.expires_at,
  decision = NULL, text = NULL, responded_by = NULL, responded_at = NULL
WHERE interventions.expires_at <> excluded.expires_at`

const OPEN_AFTER_RESULT = `INSERT INTO interventions (id, execution_id, kind, status, question, created_at, expires_at)
SELECT ?5 || ':' || ?1, ?5, ?1, 'pending', ?2, ?3, ?4 FROM observation_events
WHERE source = 'execution' AND dedup_key = ?6 AND cause_execution_id = ?5
ON CONFLICT(id) DO NOTHING`

// 鍵に種類を入れないと、頼んだ時刻と答えた時刻が同じミリ秒のときに、答えの Event が捨てられる（docs/design/phase-3-executions.md の付録A）
const REQUESTED_EVENT = `INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth)
SELECT 'intervention', 'intervention.requested', i.id || ':requested:' || i.created_at, o.resource_id, NULL, i.created_at, i.created_at, NULL,
  ${REQUESTED_VALUES}, NULL, e.id, e.depth + 1
${FROM_INTERVENTION}
WHERE i.id = ?1 AND i.${PENDING}
ON CONFLICT(source, dedup_key) DO NOTHING`

/** 実行を作るか承認待ちに戻す文の後に、同じ batch で流す。実行が承認待ちでなければ何も書かない */
export function openApproval(executionId: string, now: number): Statement[] {
  return [
    { sql: OPEN_APPROVAL, params: [executionId, now] },
    { sql: REQUESTED_EVENT, params: [`${executionId}:approval`] },
  ]
}

/** 結果の Event を書く文の後に、同じ batch で流す。eventKey は結果の Event の鍵で、この実行が書いた Event でなければ何も書かない */
export function openAfterResult(input: { executionId: string; kind: "review" | "question"; question: string | null; eventKey: string }, now: number): Statement[] {
  const { executionId, kind, question, eventKey } = input
  return [
    { sql: OPEN_AFTER_RESULT, params: [kind, question, now, now + ANSWER_WITHIN_MS, executionId, eventKey] },
    { sql: REQUESTED_EVENT, params: [`${executionId}:${kind}`] },
  ]
}

const DUE = `SELECT id FROM interventions WHERE ${PENDING} AND expires_at <= ?1 ORDER BY expires_at LIMIT ${CLOSED_PER_TICK}`

const EXPIRED_EVENT = `INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth)
SELECT 'intervention', 'intervention.expired', i.id || ':expired:' || i.expires_at, o.resource_id, NULL, ?1, ?1, NULL,
  ${REQUESTED_VALUES}, NULL, e.id, e.depth + 1
${FROM_INTERVENTION}
WHERE i.id IN (${DUE}) AND (i.kind <> 'approval' OR e.status IN ('waiting', 'expired'))
ON CONFLICT(source, dedup_key) DO NOTHING`

const CLOSE_DUE = `UPDATE interventions SET status = CASE
  WHEN kind = 'approval' AND (SELECT status FROM executions WHERE id = interventions.execution_id) NOT IN ('waiting', 'expired')
  THEN 'cancelled' ELSE 'expired' END
WHERE id IN (${DUE})`

/** 期限の来た介入を閉じる文。実行が取り消された承認は cancelled にし、Event を書かない */
export function closeDue(now: number): Statement[] {
  return [
    { sql: EXPIRED_EVENT, params: [now] },
    { sql: CLOSE_DUE, params: [now] },
  ]
}

/** 要求を送る前に人の承認が要るか。Hook の policy.approval か、宛先の approval が true なら要る */
export function needsApproval(definition: HookDefinition, targets: Targets): boolean {
  throw new Error("まだ無い: #62")
}

/** 先に答えた1人だけが通る。後の人には、いまの介入を付けて断る（docs/design/phase-3-executions.md の6.4） */
export async function respond(exec: Executor, id: string, answer: Answer, now: number): Promise<{ ok: true; intervention: Intervention } | AnswerRefusal> {
  throw new Error("まだ無い: #62")
}

export async function readInterventions(exec: Executor, filter: { status: InterventionStatus | "all"; limit: number }, now: number): Promise<Intervention[]> {
  throw new Error("まだ無い: #62")
}

export async function readIntervention(exec: Executor, id: string, now: number): Promise<Intervention | null> {
  throw new Error("まだ無い: #62")
}
