// POST /api/events: 外の仕組み（CI、自作のスクリプト、エージェント）が Event を送る口。設計は docs/design/phase-2-hooks.md の10.3〜10.5。
// Access の裏にあり、呼べるのは人と access.eventClients のトークンだけ（middleware/01.access.ts）。source は呼び手で決まり、人は manual になる。
import type { ContentfulStatusCode } from "hono/utils/http-status"
import { defineHandler } from "void"
import { readTextWithin } from "../../src/core/body"
import { d1Executor } from "../../src/core/d1"
import { ingest } from "../../src/core/intake"
import { executionExists } from "../../src/core/store"
import type { Rejection } from "../../src/core/types"
import { acceptBeforeBody, PUSH_MAX_BYTES, pushAdapter, TOO_LARGE, unknownCause } from "../../src/sources/push/adapter"

type Env = { DB: D1Database }

export const POST = defineHandler(async (c) => {
  const refuse = (r: Rejection) => c.json(r.body, r.status as ContentfulStatusCode)
  const source = c.get("caller")?.source
  if (!source) return refuse({ status: 403, body: { error: "forbidden: this caller cannot send events" } })
  const before = acceptBeforeBody(c.req.raw.headers)
  if (!before.ok) return refuse(before.rejection)
  const read = await readTextWithin(c.req.raw, PUSH_MAX_BYTES)
  if (!read.ok) return refuse(TOO_LARGE)

  const adapter = pushAdapter(source)
  const request = { headers: c.req.raw.headers, body: read.text }
  const accepted = await adapter.accept(request, undefined)
  if (!accepted.ok) return refuse(accepted.rejection)
  const exec = d1Executor((c.env as Env).DB)
  // accept は DB に触らない決まりなので、名乗った実行が有るかはここで見る。無い実行を通すと深さが NULL になり、0 と読まれる
  const cause = accepted.value.causedBy
  if (cause !== null && !(await executionExists(exec, cause))) return refuse(unknownCause())
  const reply = await ingest(adapter, request, undefined, exec, Date.now())
  return c.json(reply.body, reply.status as ContentfulStatusCode)
})
