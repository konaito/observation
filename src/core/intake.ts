import { record } from "./store"
import type { Executor, IncomingRequest, Json, SourceAdapter } from "./types"

export type IntakeReply = { status: number; body: { [key: string]: Json } }

export async function ingest<Env, Accepted>(adapter: SourceAdapter<Env, Accepted>, request: IncomingRequest, env: Env, exec: Executor, receivedAt: number): Promise<IntakeReply> {
  const accepted = await adapter.accept(request, env)
  if (!accepted.ok) return { status: accepted.rejection.status, body: accepted.rejection.body }
  const result = await record(exec, adapter, adapter.normalize(accepted.value, env, receivedAt), receivedAt)
  if (result.events.some((e) => e.id !== null)) return { status: 200, body: { ok: true, stored: true } }
  if (result.events.length > 0) return { status: 200, body: { ok: true, stored: false, reason: "duplicate" } }
  return { status: 200, body: { ok: true, stored: false } }
}
