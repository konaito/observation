// /mcp の HTTP の面（docs/design/phase-5-ai.md の9.1と9.5）。道具の中身は tools.ts にあり、ここは SDK で包むだけにする
import { createMcpHandler, fromJsonSchema, McpServer, type AuthInfo, type CallToolResult } from "@modelcontextprotocol/server"
import type { Context } from "hono"
import { d1Executor } from "../../core/d1"
import { aiBoundaries } from "../../sources/boundaries"
import { readers } from "../../sources/registry"
import type { Agent, Caller } from "../access"
import { hookDeps, type HookEnv } from "../hook-env"
import { repoNames } from "../repos"
import { CATALOG, inputSchema, SERVER_INSTRUCTIONS } from "./catalog"
import { callTool, TOOLS, type ToolCall, type ToolName, type ToolResult } from "./tools"

export type McpEnv = HookEnv & { CF_ACCESS_MCP_AUD?: string }

const SERVER_INFO = { name: "observation", version: "1.0.0" }

/** 秘密の値は渡さない。道具の応答に混ざらないようにするため */
export function toolCall(env: McpEnv, caller: Agent): ToolCall {
  const boundaries = aiBoundaries(env)
  return {
    exec: d1Executor(env.DB),
    hooks: { ...hookDeps({ ...env, HOOK_SECRETS: undefined }, readers), boundaries },
    read: { boundaries, hidesUnknown: true, readers, now: () => Date.now() },
    displayRepo: repoNames(env.REPO_ALIASES).displayRepo,
    caller,
  }
}

function asContent(result: ToolResult): CallToolResult {
  if (!result.ok) return { content: [{ type: "text", text: result.error }], isError: true }
  return { content: [{ type: "text", text: JSON.stringify(result.value) }], structuredContent: result.value }
}

function agentIn(authInfo: AuthInfo | undefined): Agent {
  const caller = authInfo?.extra?.caller as Caller | undefined
  if (caller?.kind !== "agent") throw new Error("the /mcp caller must be an agent")
  return caller
}

// listChanged を持つと、2026-07-28 の subscriptions/listen が開いたままになり、Worker の要求が閉じない（付録BのB-6）
function serverFor(call: ToolCall): McpServer {
  const server = new McpServer(SERVER_INFO, { capabilities: { tools: { listChanged: false } }, instructions: SERVER_INSTRUCTIONS })
  for (const name of Object.keys(TOOLS) as ToolName[]) {
    const { description, spec } = CATALOG[name]
    server.registerTool(
      name,
      { description, inputSchema: fromJsonSchema(inputSchema(spec)), annotations: { readOnlyHint: TOOLS[name] === "read", openWorldHint: false } },
      async (args: unknown) => asContent(await callTool(call, name, args)),
    )
  }
  return server
}

export function mcpHandler(env: McpEnv) {
  return createMcpHandler(({ authInfo }) => serverFor(toolCall(env, agentIn(authInfo))))
}

// 仕様の MUST。SDK は Origin を見ない（付録BのB-6）
function foreignOrigin(request: Request): boolean {
  const origin = request.headers.get("origin")
  if (origin === null) return false
  return URL.parse(origin)?.host !== new URL(request.url).host
}

export async function serveMcp(c: Context): Promise<Response> {
  const env = c.env as McpEnv
  if (!env.CF_ACCESS_MCP_AUD) return c.notFound()
  const caller = c.get("caller") as Caller | undefined
  if (caller?.kind !== "agent") return c.text("forbidden: /mcp is for MCP clients", 403)
  if (c.req.method !== "POST") return c.text("Method not allowed.", 405, { allow: "POST" })
  if (foreignOrigin(c.req.raw)) return c.text("forbidden: origin", 403)
  const authInfo: AuthInfo = { token: "", clientId: caller.id ?? "", scopes: [caller.role], extra: { caller } }
  return mcpHandler(env).fetch(c.req.raw, { authInfo })
}
