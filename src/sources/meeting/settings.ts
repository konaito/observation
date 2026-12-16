import { scopeList, text } from "../../../lib/checks"
import { GOOGLE_SECRET } from "../google/oauth"
import type { KindSettings, PollingSource, Written } from "../settings"
import { meetingRules } from "./boundary"

export type MeetingSource = PollingSource<"meeting"> & {
  /** 議事録のメールの送り主のアドレス */
  senders: string[]
  /** 件名に含む文字列 */
  subjectIncludes?: string
}
export type MeetingSetting = Written<MeetingSource, "everyMinutes" | "retentionDays" | "expose">

// Gmail の検索の from:(a OR b) に入れるので、空白、括弧、引用符を通さない
const ADDRESS = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/
const SUBJECT = /^\S([^\r\n]{0,98}\S)?$/

export const meetingSettings: KindSettings = {
  poll: { everyMinutes: 10, min: 5 },
  secret: GOOGLE_SECRET,
  scope: ["senders", "subjectIncludes"],
  keys: [],
  defaults: {},
  rules: meetingRules,
  check(source, at) {
    scopeList(source.senders, `${at}.senders`, ADDRESS, "an email address, like notes@example.com", 10)
    if (source.subjectIncludes !== undefined) text(source.subjectIncludes, `${at}.subjectIncludes`, SUBJECT, "1-100 characters on one line")
  },
}
