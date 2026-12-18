import { targetOf } from "./hooks/notify"
import type { HookDefinition, Notify, PreparedRequest, RunResult, RunState, Targets } from "./hooks/types"
import type { Executor, Statement } from "./types"

export type InterventionKind = "approval" | "review" | "question"
export type InterventionStatus = "pending" | "resolved" | "expired" | "cancelled"
export type Decision = "approve" | "reject" | "answer" | "dismiss"

export type Intervention = {
  id: string
  kind: InterventionKind
  status: InterventionStatus
  /** Hook の名前と Resource の題をつないだもの */
  title: string
  question: string | null
  executionId: string
  hook: { id: string; name: string; version: number; currentVersion: number | null }
  resource: { id: string; source: string; title: string | null; url: string | null } | null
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

/** respondedBy は Access のメール。手元で確認を飛ばしたときは null */
export type Answer = { decision: Decision; text: string | null; respondedBy: string | null }
/** path は 400 のときだけ入れる。誤りのある本文のキー */
export type AnswerRefusal = { ok: false; status: 400 | 404 | 409; error: string; intervention: Intervention | null; path?: "decision" | "text" }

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

// きっかけの Event は、保持期間を過ぎて先に消えることがある
const FROM_INTERVENTION = `FROM interventions i JOIN executions e ON e.id = i.execution_id
LEFT JOIN observation_events o ON o.id = e.event_id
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
export function needsApproval(definition: HookDefinition, targets: Targets, notify: Notify | null | undefined): boolean {
  const target = targetOf(definition.action, notify)
  return definition.policy?.approval === true || (target !== null && approvalTargets(targets).includes(target))
}

/** 設定で承認を必須にした宛先の名前 */
export function approvalTargets(targets: Targets): string[] {
  return Object.keys(targets).filter((name) => targets[name].approval === true)
}

const DECISIONS: Record<InterventionKind, readonly Decision[]> = { approval: ["approve", "reject"], review: ["approve", "reject"], question: ["answer", "dismiss"] }
// 期限の直前に承認しても、次の tick で切れないようにする（docs/design/phase-3-executions.md の6.3）
const SEND_AFTER_APPROVAL_MS = 24 * 60 * 60_000

const EFFECTIVE_STATUS = `CASE WHEN i.status <> 'pending' THEN i.status
  WHEN i.kind = 'approval' AND e.status = 'expired' THEN 'expired'
  WHEN i.kind = 'approval' AND e.status <> 'waiting' THEN 'cancelled'
  WHEN i.expires_at <= ?1 THEN 'expired'
  ELSE 'pending' END`

const SELECT_INTERVENTION = `SELECT i.id, i.kind, ${EFFECTIVE_STATUS} AS status, i.question, i.execution_id, e.hook_id, e.hook_version,
  json_extract(v.definition, '$.name') AS hook_name, h.version AS current_version, o.resource_id, r.source AS resource_source, r.title AS resource_title, r.url AS resource_url,
  CASE WHEN i.kind = 'approval' THEN e.request END AS request, e.run_id, e.run_state, e.result,
  i.created_at, i.expires_at, i.decision, i.text, i.responded_by, i.responded_at
${FROM_INTERVENTION}
LEFT JOIN hooks h ON h.id = e.hook_id
LEFT JOIN resources r ON r.id = o.resource_id`

type InterventionRow = {
  id: string
  kind: InterventionKind
  status: InterventionStatus
  question: string | null
  execution_id: string
  hook_id: string
  hook_version: number
  hook_name: string
  current_version: number | null
  resource_id: string | null
  resource_source: string | null
  resource_title: string | null
  resource_url: string | null
  request: string | null
  run_id: string | null
  run_state: RunState | null
  result: string | null
  created_at: number
  expires_at: number
  decision: Decision | null
  text: string | null
  responded_by: string | null
  responded_at: number | null
}

export const titleOf = (hookName: string, resourceTitle: string | null) => (resourceTitle ? `${hookName}: ${resourceTitle}` : hookName)

function toIntervention(row: InterventionRow): Intervention {
  const result = row.result === null ? null : (JSON.parse(row.result) as Partial<RunResult>)
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    title: titleOf(row.hook_name, row.resource_title),
    question: row.question,
    executionId: row.execution_id,
    hook: { id: row.hook_id, name: row.hook_name, version: row.hook_version, currentVersion: row.current_version },
    resource: row.resource_id === null ? null : { id: row.resource_id, source: row.resource_source ?? row.resource_id.split(":")[0], title: row.resource_title, url: row.resource_url },
    request: row.request === null ? null : (JSON.parse(row.request) as PreparedRequest),
    runId: row.run_id,
    runState: row.run_state,
    sessionUrl: result?.url ?? null,
    artifactUrls: result?.artifactUrls ?? [],
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decision: row.decision,
    text: row.text,
    respondedBy: row.responded_by,
    respondedAt: row.responded_at,
  }
}

const oneStatement = (id: string, now: number): Statement => ({ sql: `${SELECT_INTERVENTION} WHERE i.id = ?2`, params: [now, id] })
const oneIn = (rows: Record<string, unknown>[]) => (rows[0] ? toIntervention(rows[0] as InterventionRow) : null)

const RESPOND = `UPDATE interventions SET status = 'resolved', decision = ?1, text = ?2, responded_by = ?3, responded_at = ?4
WHERE id = ?5 AND ${PENDING} AND expires_at > ?4
  AND (kind <> 'approval' OR EXISTS (SELECT 1 FROM executions e JOIN hooks h ON h.id = e.hook_id
    WHERE e.id = interventions.execution_id AND e.status = 'waiting' AND e.approval = 'pending' AND h.enabled = 1))`

const APPLY_APPROVAL = `UPDATE executions SET
  status = CASE WHEN ?1 = 'approve' THEN 'pending' ELSE 'cancelled' END,
  approval = CASE WHEN ?1 = 'approve' THEN 'approved' ELSE 'rejected' END,
  due_at = CASE WHEN ?1 = 'approve' THEN max(?2, coalesce((SELECT paused_until FROM hooks WHERE id = executions.hook_id), 0)) ELSE due_at END,
  expires_at = CASE WHEN ?1 = 'approve' THEN ?3 ELSE expires_at END,
  error_code = CASE WHEN ?1 = 'approve' THEN NULL ELSE 'rejected_by_person' END,
  finished_at = CASE WHEN ?1 = 'approve' THEN NULL ELSE ?2 END,
  updated_at = ?2
WHERE id = (SELECT execution_id FROM interventions
    WHERE id = ?4 AND kind = 'approval' AND status = 'resolved' AND decision = ?1 AND responded_at = ?2)
  AND status = 'waiting' AND approval = 'pending'`

// 人の答えの後は深さを0に戻す。答えられるのは人だけなので、人を通らずに続くループはできない（同じ5.2）
const RESOLVED_EVENT = `INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth)
SELECT 'intervention', 'intervention.resolved', i.id || ':resolved:' || i.responded_at, o.resource_id, i.responded_by, i.responded_at, i.responded_at, NULL,
  json_object('interventionId', i.id, 'kind', i.kind, 'question', i.question, 'executionId', e.id, 'hookId', e.hook_id, 'hookName', json_extract(v.definition, '$.name'),
    'runId', e.run_id, 'url', json_extract(e.result, '$.url'), 'artifactUrls', json(coalesce(json_extract(e.result, '$.artifactUrls'), '[]')), 'decision', i.decision, 'text', i.text),
  NULL, e.id, 0
${FROM_INTERVENTION}
WHERE i.id = ?1 AND i.status = 'resolved' AND i.responded_at = ?3 AND i.responded_by IS ?2
ON CONFLICT(source, dedup_key) DO NOTHING`

const CLOSED_BECAUSE: Record<InterventionStatus, string> = {
  resolved: "もう答えがある",
  expired: "期限が切れた",
  cancelled: "実行が取り消された",
  pending: "Hook が止まっている",
}

/** 先に答えた1人だけが通る。後の人には、いまの介入を付けて断る（docs/design/phase-3-executions.md の6.4） */
export async function respond(exec: Executor, id: string, answer: Answer, now: number): Promise<{ ok: true; intervention: Intervention } | AnswerRefusal> {
  const [found] = await exec.batch([oneStatement(id, now)])
  const current = oneIn(found.rows)
  if (!current) return { ok: false, status: 404, error: "その id の介入は無い", intervention: null }
  const allowed = DECISIONS[current.kind]
  if (!allowed.includes(answer.decision)) return { ok: false, status: 400, error: `${current.kind} の decision は ${allowed.join("、")} のどれかにする`, intervention: current, path: "decision" }
  if (answer.decision === "answer" && !answer.text?.trim()) return { ok: false, status: 400, error: "answer には text を書く", intervention: current, path: "text" }

  const { decision, text, respondedBy } = answer
  const results = await exec.batch([
    { sql: RESPOND, params: [decision, text, respondedBy, now, id] },
    ...(current.kind === "approval" ? [{ sql: APPLY_APPROVAL, params: [decision, now, now + SEND_AFTER_APPROVAL_MS, id] }] : []),
    { sql: RESOLVED_EVENT, params: [id, respondedBy, now] },
    oneStatement(id, now),
  ])
  const after = oneIn(results[results.length - 1].rows)
  if (!after) return { ok: false, status: 404, error: "その id の介入は無い", intervention: null }
  if (results[0].changes === 0) return { ok: false, status: 409, error: CLOSED_BECAUSE[after.status], intervention: after }
  return { ok: true, intervention: after }
}

export const RECENT_INTERVENTIONS = 1_000

/** pending は期限の近い順。ほかは、新しい RECENT_INTERVENTIONS 件の中から絞り、新しい順に返す */
export async function readInterventions(exec: Executor, filter: { status: InterventionStatus | "all"; limit: number }, now: number): Promise<Intervention[]> {
  const { status, limit } = filter
  const statement: Statement =
    status === "pending"
      ? {
          sql: `${SELECT_INTERVENTION} WHERE i.${PENDING} AND i.expires_at > ?1 AND (i.kind <> 'approval' OR e.status = 'waiting') ORDER BY i.expires_at, i.rowid LIMIT ?2`,
          params: [now, limit],
        }
      : {
          sql:
            `${SELECT_INTERVENTION} WHERE i.rowid > (SELECT max(rowid) FROM interventions) - ?2 ${status === "all" ? "" : `AND (${EFFECTIVE_STATUS}) = ?4`} ` +
            "ORDER BY i.created_at DESC, i.rowid DESC LIMIT ?3",
          params: [now, RECENT_INTERVENTIONS, limit, ...(status === "all" ? [] : [status])],
        }
  const [result] = await exec.batch([statement])
  return (result.rows as InterventionRow[]).map(toIntervention)
}

export async function readIntervention(exec: Executor, id: string, now: number): Promise<Intervention | null> {
  const [result] = await exec.batch([oneStatement(id, now)])
  return oneIn(result.rows)
}
