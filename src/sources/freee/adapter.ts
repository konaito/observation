import type { Poller } from "../../core/poll"
import type { Credential } from "../credentials"
import type { FREEE_KEYS, FreeeSource } from "./settings"

export function freeePoller(source: FreeeSource, deps: { credential: Credential<(typeof FREEE_KEYS)[number]> }): Poller {
  throw new Error("まだ無い: #52")
}
