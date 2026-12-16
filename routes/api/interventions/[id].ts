// GET /api/interventions/:id: 1件の介入。承認なら、送る要求を含む。秘密の値は {{secret.<名前>}} のまま返る
import { defineHandler } from "void"
import { respond } from "../../../src/server/hook-api"
import { showIntervention } from "../../../src/server/intervention-api"

export const GET = defineHandler((c) => respond(c, ({ exec, deps, id }) => showIntervention(exec, deps.boundaries, id, deps.now())))
