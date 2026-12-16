// GET /api/sources: Source ごとの方式、範囲、動き、最後に受けた時刻（docs/design/phase-4-sources.md の11章）。人と、apiClientIds、hookClientIds のトークンが読める
import { defineHandler } from "void"
import { d1Executor } from "../../src/core/d1"
import { listSources, type SourcesEnv } from "../../src/server/sources-api"

export const GET = defineHandler(async (c) => {
  const env = c.env as SourcesEnv & { DB: D1Database }
  return c.json(await listSources(d1Executor(env.DB), env))
})
