import type { Poller } from "../../core/poll"
import type { AccessToken } from "../google/oauth"
import type { GcalSource } from "./settings"

export function gcalPoller(source: GcalSource, deps: { accessToken: AccessToken }): Poller {
  throw new Error("まだ無い: #50")
}
