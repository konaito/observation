import { fail, scopeList } from "../../../lib/checks"
import { GOOGLE_SECRET } from "../google/oauth"
import type { KindSettings, PollingSource, Written } from "../settings"
import { gcalRules } from "./boundary"

export type GcalSource = PollingSource<"gcal"> & {
  calendars: string[]
  /** 予定の添付と結ぶ議事録の Source の id */
  minutesSource?: string
}
export type GcalSetting = Written<GcalSource, "everyMinutes" | "retentionDays" | "expose">

const CALENDAR = /^[^\s/@]{1,128}@[A-Za-z0-9.-]{1,120}$/

export const gcalSettings: KindSettings = {
  poll: { everyMinutes: 5, min: 5 },
  secret: GOOGLE_SECRET,
  scope: ["calendars"],
  keys: ["minutesSource"],
  defaults: {},
  rules: gcalRules,
  check(source, at, sources) {
    // primary のまま動かすと、後で実際の id に書き換えたときに Resource の id が変わる
    if (Array.isArray(source.calendars) && source.calendars.includes("primary")) fail(`${at}.calendars must have the calendar's own ID, like owner@example.com, not "primary"`)
    scopeList(source.calendars, `${at}.calendars`, CALENDAR, "a calendar ID, like owner@example.com", 5)
    if (source.minutesSource !== undefined && !sources.some((s) => s.kind === "meeting" && s.id === source.minutesSource)) fail(`${at}.minutesSource must be the id of a source whose kind is meeting`)
  },
}
