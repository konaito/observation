// /api/interventions の中身。routes/ のファイルは、ここの関数を呼ぶだけにする（test/intervention-api.test.ts で確かめる）
import { readIntervention, readInterventions, respond as answer, type Decision, type Intervention, type InterventionStatus } from "../core/interventions"
import type { Executor } from "../core/types"
import type { Caller } from "./access"
import { invalid, isPositive, iso, isoOrNull, ok, optional, problemsIn, type Check, type Problem, type Reply } from "./hook-api"

const LIMIT_DEFAULT = 50
const LIMIT_MAX = 200
const TEXT_MAX = 10_000
const STATUSES: readonly (InterventionStatus | "all")[] = ["pending", "resolved", "expired", "cancelled", "all"]
const DECISIONS: readonly Decision[] = ["approve", "reject", "answer", "dismiss"]

const view = (intervention: Intervention) => ({
  ...intervention,
  createdAt: iso(intervention.createdAt),
  expiresAt: iso(intervention.expiresAt),
  respondedAt: isoOrNull(intervention.respondedAt),
})

const decision: Check = (value) => (DECISIONS.includes(value as Decision) ? null : `${DECISIONS.join("、")} のどれかにする`)
const text: Check = (value) => (value === null || (typeof value === "string" && Array.from(value).length <= TEXT_MAX) ? null : `${TEXT_MAX} 文字までの文字列にする`)

export async function listInterventions(exec: Executor, query: { status?: string; limit?: string }, now: number): Promise<Reply> {
  const problems: Problem[] = []
  const limit = query.limit === undefined ? LIMIT_DEFAULT : Number(query.limit)
  if (!isPositive(limit) || limit > LIMIT_MAX) problems.push({ path: "limit", message: `1 から ${LIMIT_MAX} の整数にする` })
  const status = query.status === undefined ? "pending" : STATUSES.find((s) => s === query.status)
  if (!status) problems.push({ path: "status", message: `${STATUSES.join("、")} のどれかにする` })
  if (!status || problems.length > 0) return invalid(problems)
  return ok({ interventions: (await readInterventions(exec, { status, limit }, now)).map(view) })
}

export async function showIntervention(exec: Executor, id: string, now: number): Promise<Reply> {
  const intervention = await readIntervention(exec, id, now)
  return intervention ? ok({ intervention: view(intervention) }) : { status: 404, body: { error: "その id の介入は無い" } }
}

/** 答えられるのは人だけ。サービストークンは src/server/access.ts でも断る */
export async function answerIntervention(exec: Executor, caller: Caller, id: string, body: unknown, now: number): Promise<Reply> {
  if (caller.kind !== "person") return { status: 403, body: { error: "介入に答えられるのは人だけ" } }
  const problems = problemsIn(body, { decision, text: optional(text) })
  if (problems.length > 0) return invalid(problems)
  const given = body as { decision: Decision; text?: string | null }
  const answered = await answer(exec, id, { decision: given.decision, text: given.text ?? null, respondedBy: caller.id }, now)
  if (answered.ok) return ok({ intervention: view(answered.intervention) })
  if (answered.status === 400) return invalid([{ path: answered.path ?? "", message: answered.error }])
  if (answered.status === 404) return { status: 404, body: { error: answered.error } }
  return { status: 409, body: { error: answered.error, intervention: answered.intervention && view(answered.intervention) } }
}
