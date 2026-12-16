import type { Json, SourceAdapter } from "../../core/types"
import type { Credential } from "../credentials"
import type { SLACK_KEYS, SlackSource } from "./settings"

export type SlackDeps = {
  /** 無ければ 503 で断る */
  credential: Credential<(typeof SLACK_KEYS)[number]>
  /** 本文の URL が観測している Resource を指すなら、その id */
  resourceIdFromUrl: (url: string) => string | null
  /** 署名の時刻のずれを見る。accept は受けた時刻を受け取らない */
  now: () => number
}

export type SlackAccepted = { payload: { [key: string]: Json } }

export function slackAdapter(source: SlackSource, deps: SlackDeps): SourceAdapter<unknown, SlackAccepted> {
  throw new Error("まだ無い: #51")
}
