// 人が Resource の間の関連を足し、外す（docs/design/phase-6-dashboard.md の9章と付録 A-5）。呼ぶのは画面だけで、REST と MCP の口は無い
import type { Executor, Statement } from "../core/types"
import type { Caller } from "./access"
import { invalid, ok, problemsIn, type Check, type Reply } from "./hook-api"

/** 関連の主キーに入るので、Adapter の入れ直しはこの origin の行を消さない */
export const PERSON_ORIGIN = "manual.person"
/** 1つの Resource から人が書ける関連の数 */
export const PERSON_RELATIONS_MAX = 50
export const RELATION_TYPE = /^[a-z][a-z0-9_]{0,39}$/

export type RelationInput = { fromId: string; toId: string; type: string }

const id: Check = (value) => (typeof value === "string" && value !== "" ? null : "Resourceのidを書く")
const type: Check = (value) => (typeof value === "string" && RELATION_TYPE.test(value) ? null : "英小文字で始まる40文字までの名前にする。使えるのは英小文字、数字、_")
const shape = { fromId: id, toId: id, type }

const onlyPeople: Reply = { status: 403, body: { error: "関連を書けるのは人だけ" } }
const noFrom: Reply = { status: 404, body: { error: "その id の Resource は無い" } }
const noTo = () => invalid([{ path: "toId", message: "そのidのResourceは無い。idの打ち間違いか、まだ観測していない" }])

const RELATION = "from_id = ?1 AND origin = ?2 AND to_id = ?3 AND type = ?4"
const WRITTEN = `EXISTS (SELECT 1 FROM resource_relations WHERE ${RELATION})`
const BOTH_KNOWN = "EXISTS (SELECT 1 FROM resources WHERE id = ?1) AND EXISTS (SELECT 1 FROM resources WHERE id = ?3)"

const FACTS = `SELECT EXISTS (SELECT 1 FROM resources WHERE id = ?1) AS fromKnown, EXISTS (SELECT 1 FROM resources WHERE id = ?3) AS toKnown, ${WRITTEN} AS written,
  (SELECT count(*) FROM (SELECT 1 FROM resource_relations WHERE from_id = ?1 AND origin = ?2 LIMIT ${PERSON_RELATIONS_MAX})) AS people`

const keyOf = ({ fromId, toId, type }: RelationInput) => [fromId, PERSON_ORIGIN, toId, type]

/** 同じ batch の、関連を書き換える文より先に流す。when は、書き換える前の関連を見る */
const eventStatement = (change: "added" | "removed", input: RelationInput, caller: Caller, now: number, when: string): Statement => ({
  sql:
    "INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth) " +
    `SELECT 'manual', ?5, ?6, ?1, ?7, ?8, ?8, NULL, ?9, NULL, NULL, 0 WHERE ${when}`,
  params: [...keyOf(input), `manual.relation.${change}`, `relation:${crypto.randomUUID()}`, caller.id, now, JSON.stringify({ toId: input.toId, type: input.type })],
})

/** もうある関連を足したときは、Event も書かず、added が false になる */
export async function addRelation(exec: Executor, caller: Caller, input: unknown, now: number): Promise<Reply> {
  if (caller.kind !== "person") return onlyPeople
  const problems = problemsIn(input, shape)
  if (problems.length > 0) return invalid(problems)
  const relation = input as RelationInput
  if (relation.toId === relation.fromId) return invalid([{ path: "toId", message: "自分自身には関連を足せない" }])
  const [found] = await exec.batch([{ sql: FACTS, params: keyOf(relation) }])
  const facts = found.rows[0] as { fromKnown: number; toKnown: number; written: number; people: number }
  if (!facts.fromKnown) return noFrom
  if (!facts.toKnown) return noTo()
  if (!facts.written && facts.people >= PERSON_RELATIONS_MAX) return { status: 409, body: { error: `1つのResourceから人が書ける関連は${PERSON_RELATIONS_MAX}件まで。どれかを外してから足す` } }
  const [event, , after] = await exec.batch([
    eventStatement("added", relation, caller, now, `${BOTH_KNOWN} AND NOT ${WRITTEN}`),
    { sql: `INSERT INTO resource_relations (from_id, origin, to_id, type) SELECT ?1, ?2, ?3, ?4 WHERE ${BOTH_KNOWN} ON CONFLICT DO NOTHING`, params: keyOf(relation) },
    { sql: `SELECT ${WRITTEN} AS written`, params: keyOf(relation) },
  ])
  // 上で見てから書くまでの間に、保持期間の削除が相手を消した
  if (!after.rows[0].written) return noTo()
  return ok({ relation: { ...relation, origin: PERSON_ORIGIN }, added: event.changes > 0 }, event.changes > 0 ? 201 : 200)
}

/** 相手の Resource が保持期間で消えていても外せる。無い関連を外したときは、Event も書かず、removed が false になる */
export async function removeRelation(exec: Executor, caller: Caller, input: unknown, now: number): Promise<Reply> {
  if (caller.kind !== "person") return onlyPeople
  const problems = problemsIn(input, shape)
  if (problems.length > 0) return invalid(problems)
  const relation = input as RelationInput
  const [event] = await exec.batch([eventStatement("removed", relation, caller, now, WRITTEN), { sql: `DELETE FROM resource_relations WHERE ${RELATION}`, params: keyOf(relation) }])
  return ok({ relation: { ...relation, origin: PERSON_ORIGIN }, removed: event.changes > 0 })
}
