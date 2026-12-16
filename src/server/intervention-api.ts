// /api/interventions の中身。routes/ のファイルは、ここの関数を呼ぶだけにする（test/intervention-api.test.ts で確かめる）
import { exposeResource, type Boundaries } from "../core/boundary"
import { readIntervention, readInterventions, respond as answer, titleOf, type Decision, type Intervention, type InterventionStatus } from "../core/interventions"
import type { Executor } from "../core/types"
import type { Caller } from "./access"
import { invalid, isPositive, iso, isoOrNull, ok, optional, problemsIn, type Check, type Problem, type Reply } from "./hook-api"

const LIMIT_DEFAULT = 50
const LIMIT_MAX = 200
const TEXT_MAX = 10_000
const STATUSES: readonly (InterventionStatus | "all")[] = ["pending", "resolved", "expired", "cancelled", "all"]
const DECISIONS: readonly Decision[] = ["approve", "reject", "answer", "dismiss"]

// 承認の要求の中身は prepareWithin を通っている。題と URL も、同じ Source の決まりで絞ってから返す
function shownResource(intervention: Intervention, boundaries: Boundaries): Pick<Intervention, "title" | "resource"> {
  const { resource, hook } = intervention
  if (resource === null) return { title: hook.name, resource }
  const kept = exposeResource({ source: resource.source, title: resource.title, url: resource.url }, boundaries)
  const title = typeof kept.title === "string" ? kept.title : null
  return { title: titleOf(hook.name, title), resource: { ...resource, title, url: typeof kept.url === "string" ? kept.url : null } }
}

const view = (intervention: Intervention, boundaries: Boundaries) => ({
  ...intervention,
  ...shownResource(intervention, boundaries),
  createdAt: iso(intervention.createdAt),
  expiresAt: iso(intervention.expiresAt),
  respondedAt: isoOrNull(intervention.respondedAt),
})

const decision: Check = (value) => (DECISIONS.includes(value as Decision) ? null : `${DECISIONS.join("、")} のどれかにする`)
const text: Check = (value) => (value === null || (typeof value === "string" && Array.from(value).length <= TEXT_MAX) ? null : `${TEXT_MAX} 文字までの文字列にする`)

export async function listInterventions(exec: Executor, boundaries: Boundaries, query: { status?: string; limit?: string }, now: number): Promise<Reply> {
  const problems: Problem[] = []
  const limit = query.limit === undefined ? LIMIT_DEFAULT : Number(query.limit)
  if (!isPositive(limit) || limit > LIMIT_MAX) problems.push({ path: "limit", message: `1 から ${LIMIT_MAX} の整数にする` })
  const status = query.status === undefined ? "pending" : STATUSES.find((s) => s === query.status)
  if (!status) problems.push({ path: "status", message: `${STATUSES.join("、")} のどれかにする` })
  if (!status || problems.length > 0) return invalid(problems)
  return ok({ interventions: (await readInterventions(exec, { status, limit }, now)).map((i) => view(i, boundaries)) })
}

export async function showIntervention(exec: Executor, boundaries: Boundaries, id: string, now: number): Promise<Reply> {
  const intervention = await readIntervention(exec, id, now)
  return intervention ? ok({ intervention: view(intervention, boundaries) }) : { status: 404, body: { error: "その id の介入は無い" } }
}

/** 答えられるのは人だけ。サービストークンは src/server/access.ts でも断る */
export async function answerIntervention(exec: Executor, boundaries: Boundaries, caller: Caller, id: string, body: unknown, now: number): Promise<Reply> {
  if (caller.kind !== "person") return { status: 403, body: { error: "介入に答えられるのは人だけ" } }
  const problems = problemsIn(body, { decision, text: optional(text) })
  if (problems.length > 0) return invalid(problems)
  const given = body as { decision: Decision; text?: string | null }
  const answered = await answer(exec, id, { decision: given.decision, text: given.text ?? null, respondedBy: caller.id }, now)
  if (answered.ok) return ok({ intervention: view(answered.intervention, boundaries) })
  if (answered.status === 400) return invalid([{ path: answered.path ?? "", message: answered.error }])
  if (answered.status === 404) return { status: 404, body: { error: answered.error } }
  return { status: 409, body: { error: answered.error, intervention: answered.intervention && view(answered.intervention, boundaries) } }
}
