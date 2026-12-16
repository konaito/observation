// POST /webhook/<id>: sources にある、Webhook で受ける種類の実体の受け口（docs/design/phase-4-sources.md の3.5）。Access の外にあり、認証は Adapter の accept が署名で行う。
// /webhook/github は routes/webhook/github.ts が先に受ける
import type { ContentfulStatusCode } from "hono/utils/http-status"
import { defineHandler } from "void"
import { readTextWithin } from "../../src/core/body"
import { d1Executor } from "../../src/core/d1"
import { ingest } from "../../src/core/intake"
import { sourceWebhookId } from "../../src/server/access"
import { webhookAdapter, type SourceEnv } from "../../src/sources/registry"

export const WEBHOOK_MAX_BYTES = 1024 * 1024

type Env = SourceEnv & { DB: D1Database }

export const POST = defineHandler(async (c) => {
  const env = c.env as Env
  const id = sourceWebhookId(c.req.method, new URL(c.req.url).pathname)
  const adapter = id === null ? null : webhookAdapter(env, id)
  if (adapter === null) return c.json({ error: "not found" }, 404)
  const read = await readTextWithin(c.req.raw, WEBHOOK_MAX_BYTES)
  if (!read.ok) return c.json({ error: "too large" }, 413)
  const reply = await ingest(adapter, { headers: c.req.raw.headers, body: read.text }, env, d1Executor(env.DB), Date.now())
  return c.json(reply.body, reply.status as ContentfulStatusCode)
})
