// MCP のサーバー（docs/design/phase-5-ai.md の9章）。設定に access.mcp が無ければ 404 を返す
import { defineHandler } from "void"
import { serveMcp } from "../src/server/mcp/handler"

export const POST = defineHandler((c) => serveMcp(c))

export const GET = defineHandler((c) => serveMcp(c))

export const DELETE = defineHandler((c) => serveMcp(c))
