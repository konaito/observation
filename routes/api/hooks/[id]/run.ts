// POST /api/hooks/:id/run: 指した Event で、条件を見ずに1回動かす。送るのは次の tick
import { defineHandler } from "void"
import { respond, startHook } from "../../../../src/server/hook-api"

export const POST = defineHandler((c) => respond(c, ({ exec, deps, shown, id, body }) => startHook(exec, deps, shown, id, body)))
