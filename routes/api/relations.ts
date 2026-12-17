// GET /api/relations?resource=<id>&depth=<1 か 2>: Resource の関連（docs/design/phase-5-ai.md の8章）
import { defineHandler } from "void"
import { answer, relationList } from "../../src/server/read-api"

export const GET = defineHandler((c) => answer(c, (exec, deps) => relationList(exec, deps, c.req.query())))
