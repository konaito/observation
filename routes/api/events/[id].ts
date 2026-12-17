// GET /api/events/:id: 1件の Event。payload も返す。出さない値の path は withheld に入る（docs/design/phase-5-ai.md の8.2）
import { defineHandler } from "void"
import { answer, eventOne } from "../../../src/server/read-api"

export const GET = defineHandler((c) => answer(c, (exec, deps) => eventOne(exec, deps, c.req.param("id") ?? "")))
