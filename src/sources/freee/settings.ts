import { fail, wholeNumber } from "../../../lib/checks"
import type { KindSettings, PollingSource, Written } from "../settings"
import { freeeRules } from "./boundary"

export type FreeeSource = PollingSource<"freee"> & {
  companyId: number
  /** 未決済の取引を見る日数 */
  lookbackDays: number
}
export type FreeeSetting = Written<FreeeSource, "everyMinutes" | "lookbackDays" | "retentionDays" | "expose">

export const FREEE_KEYS = ["clientId", "clientSecret", "refreshToken"] as const

export const freeeSettings: KindSettings = {
  poll: { everyMinutes: 15, min: 15 },
  secret: { name: "SOURCE_FREEE", keys: FREEE_KEYS },
  scope: ["companyId", "lookbackDays"],
  keys: [],
  defaults: { lookbackDays: 180 },
  rules: freeeRules,
  check(source, at) {
    if (source.companyId === undefined) fail(`${at}.companyId is required: it decides what this source reads`)
    wholeNumber(source.companyId, `${at}.companyId`, 1)
    if (source.lookbackDays !== undefined) wholeNumber(source.lookbackDays, `${at}.lookbackDays`, 1, 3650)
  },
}
