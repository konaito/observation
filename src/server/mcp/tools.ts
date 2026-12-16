// MCP の道具（docs/design/phase-5-ai.md の9.3と9.4）。SDK と HTTP を知らないので、試験は callTool を直接呼ぶ
import type { AiBoundaries } from "../../core/boundary"
import type { HookDeps } from "../../core/hooks/types"
import type { ReadDeps } from "../../core/read"
import type { Executor } from "../../core/types"
import type { Agent } from "../access"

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
  caller: Agent
}
export type ToolResult = { ok: true; value: Record<string, unknown> } | { ok: false; error: string }

export async function callTool(call: ToolCall, name: ToolName, args: unknown): Promise<ToolResult> {
  throw new Error("まだ無い: #78")
}
