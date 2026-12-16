// POST /api/interventions/:id/respond: 人が答える。本文は {"decision": "approve", "text": "任意"}。先に答えた1人だけが通り、後の人には409と先の答えを返す
import { defineHandler } from "void"
import { respond } from "../../../../src/server/hook-api"
import { answerIntervention } from "../../../../src/server/intervention-api"

export const POST = defineHandler((c) => respond(c, ({ exec, deps, caller, id, body }) => answerIntervention(exec, deps.boundaries, caller, id, body, deps.now())))
