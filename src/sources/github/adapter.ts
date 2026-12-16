import type { SourceAdapter } from "../../core/types"
import { linkRules } from "../../server/links"
import { toObservation } from "./map"

export type GithubEnv = Parameters<typeof linkRules>[0] & { GITHUB_WEBHOOK_SECRET?: string }

export type GithubAccepted = {
  deliveryId: string
  event: string
  raw: string
  bytes: number
  payload: Record<string, any>
}

export const github: SourceAdapter<GithubEnv, GithubAccepted> = {
  id: "github",
  // 移した issue の行が、同じ updated_at の別の delivery で open に戻らないようにする。items と同じ決まり
  statesKeptOnTie: ["transferred"],
  async accept(request, env) {
    throw new Error("not implemented")
  },
  normalize(accepted, env, receivedAt) {
    return toObservation(accepted.deliveryId, accepted.event, accepted.payload, linkRules(env), receivedAt)
  },
}
