import type { Poller } from "../../core/poll"
import type { AccessToken } from "../google/oauth"
import type { GmailSource } from "./settings"

export function gmailPoller(source: GmailSource, deps: { accessToken: AccessToken }): Poller {
  throw new Error("まだ無い: #49")
}
