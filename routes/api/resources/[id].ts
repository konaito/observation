// GET /api/resources/:id: 1件の Resource と、直近の Event 20件と、関連（docs/design/phase-5-ai.md の8章）
import { defineHandler } from "void"
import { answer, resourceOne } from "../../../src/server/read-api"

export const GET = defineHandler((c) => answer(c, (exec, deps) => resourceOne(exec, deps, c.req.param("id") ?? "")))
