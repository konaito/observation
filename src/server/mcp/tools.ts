// MCP の道具（docs/design/phase-5-ai.md の9.3と9.4）。SDK と HTTP を知らないので、試験は callTool を直接呼ぶ
import type { AiBoundaries } from "../../core/boundary"
import type { HookDeps } from "../../core/hooks/types"
import { listEvents, listRelations, listResources, readEvent, readResource, type ReadDeps } from "../../core/read"
import type { Executor } from "../../core/types"
import type { Agent } from "../access"
import { addHook, changeHook, listExecutions, listHooks, showExecution, showHook, type Problem, type Reply, type Shown } from "../hook-api"
import { listInterventions } from "../intervention-api"
import { argsIn, type Args } from "./args"
import { CATALOG } from "./catalog"
import { describe } from "./describe"
import { hiddenExecutions, shieldExecution, shieldIntervention } from "./shield"
import { testForAgent } from "./test-hook"
import { readHook } from "../../core/hooks/store"

/** 道具の名前と、呼ぶのに要る権限。承認、有効化、削除、run、retry は道具にしない */
export const TOOLS = {
  list_events: "read",
  get_event: "read",
  search_resources: "read",
  get_resource: "read",
  list_relations: "read",
  list_executions: "read",
  get_execution: "read",
  list_interventions: "read",
  list_hooks: "read",
  get_hook: "read",
  describe: "read",
  create_hook: "propose",
  update_hook: "propose",
  test_hook: "propose",
  pause_hook: "propose",
} as const satisfies Record<string, Agent["role"]>

export type ToolName = keyof typeof TOOLS

/** hooks と read の boundaries は、どちらも aiBoundaries にする。sourceBoundaries を渡すと、AI に渡さない source の値が出る */
export type ToolCall = {
  exec: Executor
  hooks: HookDeps & { boundaries: AiBoundaries }
  read: ReadDeps & { boundaries: AiBoundaries; hidesUnknown: true }
  displayRepo: Shown["displayRepo"]
  caller: Agent
}
export type ToolResult = { ok: true; value: Record<string, unknown> } | { ok: false; error: string }

const success = (value: Record<string, unknown>): ToolResult => ({ ok: true, value })
const failure = (body: Record<string, unknown>): ToolResult => ({ ok: false, error: JSON.stringify(body) })
const invalid = (details: Problem[]) => failure({ error: "要求に誤りがある", details })
const asResult = (reply: Reply): ToolResult => (reply.status < 400 ? success(reply.body) : failure(reply.body))
const read = <T>(found: { ok: true; value: T } | { ok: false; problems: Problem[] }) => (found.ok ? success(found.value as Record<string, unknown>) : invalid(found.problems))

const text = (args: Args, key: string) => args[key] as string | undefined
const strings = (args: Args) => Object.fromEntries(Object.entries(args).map(([key, value]) => [key, String(value)]))

const isTool = (name: string): name is ToolName => Object.hasOwn(TOOLS, name)

/** Hook の作り手として残す名前（docs/design/phase-5-ai.md の9.3） */
const creatorOf = (caller: Agent): Agent => ({ ...caller, id: `mcp:${caller.id ?? ""}` })

const shownBy = ({ hooks, displayRepo }: ToolCall): Shown => ({ boundaries: hooks.boundaries, displayRepo })

async function shieldedExecutions(call: ToolCall, views: Record<string, unknown>[]) {
  const hidden = await hiddenExecutions(call.exec, call.read, views.map((view) => String(view.id)))
  return views.map((view) => shieldExecution(view, hidden.has(String(view.id)), call.hooks.boundaries))
}

async function run(call: ToolCall, name: ToolName, args: Args): Promise<ToolResult> {
  const { exec } = call
  switch (name) {
    case "list_events":
      return read(await listEvents(exec, call.read, strings(args)))
    case "get_event": {
      const event = await readEvent(exec, call.read, args.id as number)
      return event ? success({ event }) : failure({ error: "その id の Event は無い" })
    }
    case "search_resources":
      return read(await listResources(exec, call.read, strings(args)))
    case "get_resource": {
      const detail = await readResource(exec, call.read, text(args, "id") as string)
      return detail ? success(detail) : failure({ error: "その id の Resource は無い" })
    }
    case "list_relations":
      return read(await listRelations(exec, call.read, strings(args)))
    case "list_executions": {
      const reply = await listExecutions(exec, shownBy(call), strings(args))
      if (reply.status >= 400) return asResult(reply)
      return success({ executions: await shieldedExecutions(call, reply.body.executions as Record<string, unknown>[]) })
    }
    case "get_execution": {
      const reply = await showExecution(exec, shownBy(call), text(args, "id") as string)
      if (reply.status >= 400) return asResult(reply)
      const [execution] = await shieldedExecutions(call, [reply.body.execution as Record<string, unknown>])
      return success({ execution })
    }
    case "list_interventions": {
      const reply = await listInterventions(exec, call.hooks.boundaries, strings(args), call.hooks.now())
      if (reply.status >= 400) return asResult(reply)
      const views = reply.body.interventions as Record<string, unknown>[]
      const hidden = await hiddenExecutions(exec, call.read, views.map((view) => String(view.executionId)))
      return success({ interventions: views.map((view) => shieldIntervention(view, hidden.has(String(view.executionId)), call.hooks.boundaries)) })
    }
    case "list_hooks":
      return asResult(await listHooks(exec))
    case "get_hook":
      return asResult(await showHook(exec, text(args, "id") as string))
    case "describe":
      return success(await describe(call))
    case "create_hook":
      return asResult(await addHook(exec, call.hooks, creatorOf(call.caller), { definition: args.definition }))
    case "update_hook":
      return asResult(await changeHook(exec, call.hooks, creatorOf(call.caller), text(args, "id") as string, { version: args.version, definition: args.definition }))
    case "test_hook":
      return testForAgent(call, text(args, "id") as string, args.eventId as number | undefined, args.judge as boolean | undefined)
    case "pause_hook": {
      const id = text(args, "id") as string
      const found = await readHook(exec, id)
      if (!found) return failure({ error: "その id の Hook は無い" })
      return asResult(await changeHook(exec, call.hooks, creatorOf(call.caller), id, { version: found.hook.version, enabled: false }))
    }
  }
}

export async function callTool(call: ToolCall, name: ToolName, args: unknown): Promise<ToolResult> {
  if (!isTool(name)) return failure({ error: `${String(name)} という道具は無い` })
  if (TOOLS[name] === "propose" && call.caller.role !== "propose") return failure({ error: "この呼び手には提案の権限が無い。設定の access.mcp.proposers に呼び手の id を書くと使える" })
  const given = argsIn(args, CATALOG[name].spec)
  return given.ok ? run(call, name, given.args) : invalid(given.problems)
}
