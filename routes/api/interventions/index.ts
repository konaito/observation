// GET /api/interventions: 人の答えを待つ承認、確認、質問。?status=<pending（既定）、resolved、expired、cancelled、all>、?limit=<1〜200。既定は50>
import { defineHandler } from "void"
import { respond } from "../../../src/server/hook-api"
import { listInterventions } from "../../../src/server/intervention-api"

export const GET = defineHandler((c) => respond(c, ({ exec, deps }) => listInterventions(exec, deps.boundaries, { status: c.req.query("status"), limit: c.req.query("limit") }, deps.now())))
