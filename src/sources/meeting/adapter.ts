import type { Poller } from "../../core/poll"
import type { AccessToken } from "../google/oauth"
import type { MeetingSource } from "./settings"

export type MeetingDeps = {
  accessToken: AccessToken
  /** 本文の URL が観測している Resource を指すなら、その id */
  resourceIdFromUrl: (url: string) => string | null
}

export function meetingPoller(source: MeetingSource, deps: MeetingDeps): Poller {
  throw new Error("まだ無い: #49")
}
