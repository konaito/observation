import { needsApproval } from "../interventions"
import { judgeInput, judgeOnce, REASON_MAX_CHARS } from "../judgment"
import type { Executor, Statement } from "../types"
import { evaluate, needs, splitJudge, type Evaluation } from "./conditions"
import { EVENT_COLUMNS, matchedScopes, matchesTrigger, type EventRow } from "./dispatch"
import { SCHEDULE_SOURCE, SCHEDULE_TYPE, scheduleEvent } from "./schedule"
import { prepareWithin } from "./template"
import { aiBoundariesOf, type HookDefinition, type HookDeps, type PreparedRequest, type Scope } from "./types"

/**
 * 判定の条件の結果。既定では AI を呼ばず unjudged にする（docs/design/phase-5-ai.md の3.6）。
 * judged の reason は、未信頼の本文から AI が書いた文
 */
export type TryJudgment =
  | { state: "unjudged" }
  | { state: "withheld" | "unavailable" | "limited"; error: string }
  | { state: "judged"; outcome: "yes" | "no" | "refused" | "malformed" | "failed"; reason: string | null; error: string | null; costUsd: number }

/**
 * needsApproval は、宛先の設定による承認も含める。Hook の定義を見ても分からないため。
 * 判定の条件のある Hook では、judgment を返し、request は判定で true のときに送る形を返す。evaluation の判定の条件は、AI が true と答えたときだけ当たる
 */
export type TryResult = { eventId: number; evaluation: Evaluation; request: PreparedRequest | null; error: string | null; needsApproval: boolean; judgment?: TryJudgment }

export const RECENT_EVENTS = 1_000
export const TRIED_EVENTS_MAX = 20

const SELECT_EVENT = `SELECT ${EVENT_COLUMNS.join(", ")} FROM observation_events`

function recentEvents(types: string[]): Statement {
  return {
    sql: `${SELECT_EVENT} WHERE id > (SELECT max(id) FROM observation_events) - ${RECENT_EVENTS} AND type IN (${types.map(() => "?").join(", ")}) ORDER BY id DESC LIMIT ${TRIED_EVENTS_MAX}`,
    params: types,
  }
}

// 表に書かない仮の Event なので、id は実物に無い0にする
function scheduledNow(hookId: string, now: number): EventRow {
  const { dedupKey, occurredAt, payload } = scheduleEvent(hookId, now)
  return { id: 0, source: SCHEDULE_SOURCE, type: SCHEDULE_TYPE, dedup_key: dedupKey, resource_id: null, actor: null, occurred_at: occurredAt, received_at: now, before: null, after: null, payload, depth: null }
}

async function eventsToTry(exec: Executor, deps: HookDeps, hook: { id: string; definition: HookDefinition }, eventId: number | null): Promise<EventRow[]> {
  const { trigger } = hook.definition
  if (eventId === null && "schedule" in trigger) return [scheduledNow(hook.id, deps.now())]
  const statement = eventId === null && "event" in trigger ? recentEvents([trigger.event].flat()) : { sql: `${SELECT_EVENT} WHERE id = ?`, params: [eventId] }
  const [result] = await exec.batch([statement])
  return result.rows as EventRow[]
}

async function judged(exec: Executor, deps: HookDeps, hookId: string, judge: NonNullable<ReturnType<typeof splitJudge>["judge"]>, scope: Scope): Promise<TryJudgment> {
  const given = judgeInput(scope, judge, aiBoundariesOf(deps))
  if (!given.ok) return { state: "withheld", error: given.error }
  const once = await judgeOnce(exec, deps, given.input, hookId)
  if (!once.ok) return { state: once.errorCode === "judge_limited" ? "limited" : "unavailable", error: once.error }
  const { answer, costNusd } = once
  const costUsd = costNusd / 1e9
  if (answer.kind === "answer") return { state: "judged", outcome: answer.match ? "yes" : "no", reason: Array.from(answer.reason).slice(0, REASON_MAX_CHARS).join(""), error: null, costUsd }
  if (answer.kind === "refused") return { state: "judged", outcome: "refused", reason: null, error: null, costUsd }
  return { state: "judged", outcome: answer.kind === "malformed" ? "malformed" : "failed", reason: null, error: answer.detail, costUsd }
}

/** judge が true なら、決まった条件の当たった最初の1件で AI を呼ぶ。台帳に書き、上限に数える */
export async function tryHook(exec: Executor, deps: HookDeps, hook: { id: string; definition: HookDefinition }, eventId: number | null, options: { judge?: boolean } = {}): Promise<TryResult[]> {
  const { definition } = hook
  const { fixed, judge } = splitJudge(definition.conditions)
  const events = await eventsToTry(exec, deps, hook, eventId)
  const subjects = events.map((event) => ({ event, hook: { id: hook.id, name: definition.name }, executionId: `${hook.id}:${event.id}`, filter: [], needs: needs(definition) }))
  const results: TryResult[] = []
  const asks = needsApproval(definition, deps.targets, deps.notify)
  let asked = false
  for await (const { subject, scope } of matchedScopes(exec, deps, subjects)) {
    const { event } = subject
    const triggered = matchesTrigger(hook, event)
    const holds = evaluate(fixed, scope).matched
    const prepared = triggered && holds ? prepareWithin(deps.boundaries, definition.action, scope, deps.notify) : null
    let judgment: TryJudgment | undefined
    if (judge) {
      judgment = { state: "unjudged" }
      if (options.judge && !asked && prepared?.ok) {
        asked = true
        judgment = await judged(exec, deps, hook.id, judge, scope)
      }
    }
    const match = judgment?.state === "judged" && judgment.outcome === "yes"
    const judgedScope = { ...scope, judgment: { match } }
    results.push({
      eventId: event.id,
      evaluation: evaluate(definition.conditions, judge ? judgedScope : scope),
      request: prepared?.ok ? prepared.request : null,
      error: !triggered ? `${event.type} は trigger に当たらない` : prepared?.ok === false ? prepared.error : null,
      needsApproval: asks,
      ...(judgment && { judgment }),
    })
  }
  return results
}
