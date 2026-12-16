import type { Executor, IncomingRequest, Json, SourceAdapter } from "./types"

export type IntakeReply = { status: number; body: { [key: string]: Json } }

export async function ingest<Env, Accepted>(adapter: SourceAdapter<Env, Accepted>, request: IncomingRequest, env: Env, exec: Executor, receivedAt: number): Promise<IntakeReply> {
  throw new Error("not implemented")
}
