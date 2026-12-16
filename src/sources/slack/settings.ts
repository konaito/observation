import { fail, scopeList, text } from "../../../lib/checks"
import type { KindSettings, WebhookSource, Written } from "../settings"
import { slackRules } from "./boundary"

export type SlackSource = WebhookSource<"slack"> & {
  channels: string[]
  /** <これ>.slack.com。メッセージの URL を作るため */
  workspace: string
  includeBots: boolean
}
export type SlackSetting = Written<SlackSource, "credential" | "includeBots" | "retentionDays" | "expose">

export const SLACK_KEYS = ["signingSecret"] as const

// C はチャンネル、G は前からある非公開のチャンネル。D で始まる DM は観測しない
const CHANNEL = /^[CG][A-Z0-9]{2,30}$/
const WORKSPACE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

export const slackSettings: KindSettings = {
  poll: null,
  secret: { name: "SOURCE_SLACK", keys: SLACK_KEYS },
  scope: ["channels"],
  keys: ["workspace", "includeBots"],
  defaults: { credential: "default", includeBots: false },
  rules: slackRules,
  check(source, at) {
    scopeList(source.channels, `${at}.channels`, CHANNEL, "a Slack channel ID, like C0123456789", 50)
    text(source.workspace, `${at}.workspace`, WORKSPACE, "the part before .slack.com")
    if (source.includeBots !== undefined && typeof source.includeBots !== "boolean") fail(`${at}.includeBots must be true or false`)
  },
}
