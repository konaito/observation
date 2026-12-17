// GET /api/resources: Resource の一覧。観測の新しい順。?source、?type、?state、?q（題の部分一致）、?cursor、?limit（docs/design/phase-5-ai.md の8章）
import { defineHandler } from "void"
import { answer, resourceList } from "../../../src/server/read-api"

export const GET = defineHandler((c) => answer(c, (exec, deps) => resourceList(exec, deps, c.req.query())))
