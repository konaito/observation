import { needsApproval } from "../interventions"
import type { Executor, Statement } from "../types"
import { evaluate, needs, type Evaluation } from "./conditions"
import { EVENT_COLUMNS, matchedScopes, matchesTrigger, type EventRow } from "./dispatch"
import { SCHEDULE_SOURCE, SCHEDULE_TYPE, scheduleEvent } from "./schedule"
import { prepareWithin } from "./template"
import type { HookDefinition, HookDeps, PreparedRequest } from "./types"

/** needsApproval は、宛先の設定による承認も含める。Hook の定義を見ても分からないため */
export type TryResult = { eventId: number; evaluation: Evaluation; request: PreparedRequest | null; error: string | null; needsApproval: boolean }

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

export async function tryHook(exec: Executor, deps: HookDeps, hook: { id: string; definition: HookDefinition }, eventId: number | null): Promise<TryResult[]> {
  const { definition } = hook
  const events = await eventsToTry(exec, deps, hook, eventId)
  const subjects = events.map((event) => ({ event, hook: { id: hook.id, name: definition.name }, executionId: `${hook.id}:${event.id}`, filter: [], needs: needs(definition) }))
  const results: TryResult[] = []
  const asks = needsApproval(definition, deps.targets)
  for await (const { subject, scope } of matchedScopes(exec, deps, subjects)) {
    const { event } = subject
    const evaluation = evaluate(definition.conditions, scope)
    const triggered = matchesTrigger(hook, event)
    const prepared = triggered && evaluation.matched ? prepareWithin(deps.boundaries, definition.action, scope) : null
    results.push({
      eventId: event.id,
      evaluation,
      request: prepared?.ok ? prepared.request : null,
      error: !triggered ? `${event.type} は trigger に当たらない` : prepared?.ok === false ? prepared.error : null,
      needsApproval: asks,
    })
  }
  return results
}
