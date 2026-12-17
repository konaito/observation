// MCP の test_hook。条件の当たり外れと組み立てた要求を返すので、AI に出さない値を読む定義は、試す前に断る（docs/design/phase-5-ai.md の7.4）。
// 当たり外れを伏せる形にしないのは、contains の値を少しずつ変えると、伏せた値を当てられるため
import { isUnknownSource } from "../../core/boundary"
import { conditionPaths, splitJudge } from "../../core/hooks/conditions"
import { readHook } from "../../core/hooks/store"
import { actionPaths } from "../../core/hooks/template"
import { RECENT_EVENTS, TRIED_EVENTS_MAX, type TryResult } from "../../core/hooks/try"
import type { HookDefinition } from "../../core/hooks/types"
import { SCHEDULE_SOURCE } from "../../core/hooks/schedule"
import { knownCause } from "../../core/read"
import { testHook } from "../hook-api"
import type { ToolCall, ToolResult } from "./tools"
import { usability } from "./usable"

type Tried = { id: number; source: string; causeKnown: number | null; resourceId: string | null; resourceSource: string | null }

const failure = (error: string): ToolResult => ({ ok: false, error: JSON.stringify({ error }) })
const NO_EVENT = failure("その id の Event は無い")

const WITH_RESOURCE = "o LEFT JOIN resources r ON r.id = o.resource_id"

/** tryHook（src/core/hooks/try.ts）が試すのと同じ Event。時刻の Hook を eventId なしで試すときは、実物に無い id 0 の Event を作る */
async function eventsToTry(call: ToolCall, definition: HookDefinition, eventId: number | undefined): Promise<Tried[]> {
  const { trigger } = definition
  if (eventId === undefined && "schedule" in trigger) return [{ id: 0, source: SCHEDULE_SOURCE, causeKnown: 1, resourceId: null, resourceSource: null }]
  // 実行から生まれた Event は、元のきっかけまでさかのぼって決める。MCP の読む道具（read.ts）と同じ条件である
  const [known] = knownCause(call.read, "o.cause_execution_id")
  const columns = `SELECT o.id AS id, o.source AS source, (o.cause_execution_id IS NULL OR ${known.sql}) AS causeKnown, o.resource_id AS resourceId, r.source AS resourceSource FROM`
  const statement =
    eventId !== undefined
      ? { sql: `${columns} observation_events ${WITH_RESOURCE} WHERE o.id = ?`, params: [...known.params, eventId] }
      : {
          sql:
            `${columns} (SELECT id, source, cause_execution_id, resource_id FROM observation_events WHERE id > (SELECT max(id) FROM observation_events) - ${RECENT_EVENTS} ` +
            `AND type IN (SELECT value FROM json_each(?)) ORDER BY id DESC LIMIT ${TRIED_EVENTS_MAX}) ${WITH_RESOURCE}`,
          params: [...known.params, JSON.stringify("event" in trigger ? [trigger.event].flat() : [])],
        }
  const [result] = await call.exec.batch([statement])
  return result.rows as Tried[]
}

/** 断る理由。値を見ず、path と source だけで決める */
function refusal(call: ToolCall, paths: string[], event: Tried): string | null {
  const { boundaries } = call.hooks
  for (const path of paths) {
    const resource = path.startsWith("resource.")
    if (resource && event.resourceId === null) continue
    const source = resource ? event.resourceSource : event.source
    if (source === null || isUnknownSource(boundaries, source)) return `${path} は、AI に渡さない source の値を読む`
    if (!usability(boundaries, path, source).usable) return `${path} は、source ${source} の決まりで AI に出さない値を読む。試すと当たり外れから値を当てられるので、試さない`
  }
  return null
}

/** 判定の理由は、外の人の書いた値から AI が書いた文である（9.3） */
const marked = (result: TryResult) => (result.judgment?.state === "judged" && result.judgment.reason !== null ? { ...result, untrusted: ["result.judgment.reason"] } : result)

export async function testForAgent(call: ToolCall, id: string, eventId: number | undefined, judge: boolean | undefined): Promise<ToolResult> {
  const found = await readHook(call.exec, id)
  if (!found) return failure("その id の Hook は無い")
  const { definition } = found.hook
  const judged = splitJudge(definition.conditions).judge?.fields ?? []
  const paths = [...conditionPaths(definition.conditions), ...judged, ...actionPaths(definition.action)].filter((path) => path.startsWith("event.") || path.startsWith("resource."))
  const events = await eventsToTry(call, definition, eventId)
  if (events.some((event) => isUnknownSource(call.hooks.boundaries, event.source) || !event.causeKnown))
    return eventId !== undefined ? NO_EVENT : failure("trigger に当たる直近の Event に、AI に渡さない source のものがある。eventId で Event を選んで試す")
  for (const event of events) {
    const reason = refusal(call, paths, event)
    if (reason) return failure(reason)
  }

  const reply = await testHook(call.exec, call.hooks, id, { ...(eventId !== undefined && { eventId }), ...(judge !== undefined && { judge }) })
  if (reply.status >= 400) return { ok: false, error: JSON.stringify(reply.body) }
  // 調べた後に届いた Event を試していたら、その Event の source は調べていない
  const checked = new Set(events.map((event) => event.id))
  const results = reply.body.results as TryResult[]
  if (results.some((result) => !checked.has(result.eventId))) return failure("試している間に Event が届いた。もう一度呼ぶ")
  return { ok: true, value: { results: results.map(marked) } }
}
