import type { AdapterIdentity, Executor, Observation } from "./types"

export type Poller = {
  name: string
  everyMinutes: number
  adapter: AdapterIdentity
  poll(position: string | null, now: number): Promise<{ observation: Observation; position: string }>
}

export async function runPollers(exec: Executor, pollers: Poller[], now: number): Promise<void> {
  throw new Error("まだ無い: #36")
}
