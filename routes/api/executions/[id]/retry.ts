// POST /api/executions/:id/retry: failed、cancelled、expired の実行を、同じ id と同じ要求でもう一度送る。送るのは次の tick
import { defineHandler } from "void"
import { respond, resendExecution } from "../../../../src/server/hook-api"

export const POST = defineHandler((c) => respond(c, ({ exec, deps, shown, id }) => resendExecution(exec, deps, shown, id)))
