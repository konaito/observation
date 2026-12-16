import { scopeList } from "../../../lib/checks"
import { GOOGLE_SECRET } from "../google/oauth"
import type { KindSettings, PollingSource, Written } from "../settings"
import { gmailRules } from "./boundary"

export type GmailSource = PollingSource<"gmail"> & { labels: string[] }
export type GmailSetting = Written<GmailSource, "everyMinutes" | "retentionDays" | "expose">

const LABEL = /^[A-Za-z][A-Za-z0-9_-]{0,99}$/

export const gmailSettings: KindSettings = {
  poll: { everyMinutes: 5, min: 5 },
  secret: GOOGLE_SECRET,
  scope: ["labels"],
  keys: [],
  defaults: {},
  rules: gmailRules,
  check(source, at) {
    scopeList(source.labels, `${at}.labels`, LABEL, "a Gmail label ID, like INBOX or Label_1", 3)
  },
}
