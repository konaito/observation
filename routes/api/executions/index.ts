// GET /api/executions: 実行の一覧。新しい順。?hook=<id>、?status=<状態>、?runState=<相手の仕事の状態>、?limit=<1〜200。既定は50>
import { defineHandler } from "void"
import { listExecutions, respond } from "../../../src/server/hook-api"

export const GET = defineHandler((c) => respond(c, ({ exec, shown }) => listExecutions(exec, shown, { hook: c.req.query("hook"), status: c.req.query("status"), runState: c.req.query("runState"), limit: c.req.query("limit") })))
