import type { Observation } from "../../core/types"
import type { LinkRules } from "../../server/links"

export function eventType(event: string, action: string | null, kind: "issue" | "pr" | null, state: string | null): string {
  throw new Error("not implemented")
}

export function toObservation(deliveryId: string, event: string, payload: Record<string, any>, rules: LinkRules, receivedAt: number): Observation {
  throw new Error("not implemented")
}
