// GET /api/executions/:id: 1件の実行。送った要求と、応答の先頭を含む。秘密の値は {{secret.<名前>}} のまま返る
import { defineHandler } from "void"
import { respond, showExecution } from "../../../src/server/hook-api"

export const GET = defineHandler((c) => respond(c, ({ exec, shown, id }) => showExecution(exec, shown, id)))
