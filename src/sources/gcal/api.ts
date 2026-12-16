import { readTextWithin } from "../../core/body"
import { retryAfterAt } from "../../core/hooks/classify"
import { PollError, type PollContext } from "../../core/poll"
import type { AccessToken } from "../google/oauth"

const BASE = "https://www.googleapis.com/calendar/v3/calendars"
const MINUTE = 60_000
export const GCAL_LIMITED_MS = 5 * MINUTE
export const GCAL_QUOTA_LIMITED_MS = 60 * MINUTE
export const GCAL_PAGE_SIZE = 100
// 参加者の多い予定が100件並ぶ応答でも収まる大きさ。超えた応答は、読み直しても通らない
export const GCAL_MAX_RESPONSE_BYTES = 10 * 1024 * 1024

// https://developers.google.com/workspace/calendar/api/guides/errors
const RATE_LIMITED = ["rateLimitExceeded", "userRateLimitExceeded"]
const QUOTA_LIMITED = ["quotaExceeded"]
const SCOPE_MISSING = ["insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"]
const KNOWN_REASONS = [...RATE_LIMITED, ...QUOTA_LIMITED, ...SCOPE_MISSING, "accessNotConfigured", "SERVICE_DISABLED"]

// description を頼まないので、予定の説明は Worker に届かない。
// 同期のガイドが、最初の取得と差分で同じ引数を使うよう求めているので、どの要求でも同じにする
const FIELDS =
  "accessRole,nextPageToken,nextSyncToken,items(id,status,htmlLink,created,updated,summary,location,organizer/email,start,end,recurrence,recurringEventId,originalStartTime," +
  "attendees(email,self,responseStatus),hangoutLink,conferenceData/conferenceId,attachments(fileId,title,mimeType))"

export type RawEvent = { id: string; [key: string]: unknown }
export type Page = { items: RawEvent[]; nextPageToken: string | null; nextSyncToken: string | null }

/** expired は410で、syncToken が使えない。badPage は、続きのページの pageToken が使えない */
export type SyncAnswer = Page | "expired" | "badPage"
export type WindowAnswer = Page | "badPage"

export type CalendarApi = {
  /** index は設定の calendars の番号。カレンダーの id はメールアドレスなので、エラーの文には番号を出す */
  changes(index: number, query: { syncToken: string | null; pageToken: string | null }): Promise<SyncAnswer>
  /** 終わりが from 以後で、開始が to より前の回。from と to は秒に切った時刻 */
  occurrences(index: number, query: { from: number; to: number; pageToken: string | null }): Promise<WindowAnswer>
}

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
export const objectsIn = (value: unknown) => (Array.isArray(value) ? value.filter(isObject) : [])

const tokenIn = (value: unknown) => (typeof value === "string" && value !== "" ? value : null)

function reasonOf(body: unknown): string | null {
  const error = isObject(body) && isObject(body.error) ? body.error : {}
  const reasons = [...objectsIn(error.errors), ...objectsIn(error.details)].map((e) => e.reason)
  return KNOWN_REASONS.find((known) => reasons.includes(known)) ?? null
}

/** 止めるのは、設定か secret を変えると直るものだけにする。Google の画面で直るものを止めると、指紋が変わらず戻らない */
function failure(status: number, reason: string | null, retryAfter: string | null, at: string, now: number): Error {
  const text = `Google カレンダーの応答が ${status}${reason ? `（${reason}）` : ""}。${at}`
  const until = (wait: number) => Math.max(retryAfterAt(retryAfter, now) ?? 0, now + wait)
  if (status === 403 && reason !== null && QUOTA_LIMITED.includes(reason)) return new PollError("limited", text, until(GCAL_QUOTA_LIMITED_MS))
  if (status === 429 || (status === 403 && reason !== null && RATE_LIMITED.includes(reason))) return new PollError("limited", text, until(GCAL_LIMITED_MS))
  if (status === 403 && reason !== null && SCOPE_MISSING.includes(reason)) return new PollError("auth", `${text}。calendar.readonly を含めて認可し直す`)
  // 共有を Google の画面で直すと、設定も secret も変わらないので、止めると指紋が変わらず戻らない
  if (status === 404) return new Error(`${text} のカレンダーが無いか、読む権限が無い`)
  return new Error(text)
}

export async function calendarApi(ctx: Pick<PollContext, "fetch">, accessToken: AccessToken, calendars: readonly string[], now: number): Promise<CalendarApi> {
  const headers = { authorization: `Bearer ${await accessToken(ctx)}`, accept: "application/json" }

  async function list(index: number, query: Record<string, string | null>): Promise<{ status: number; body: unknown }> {
    const at = `calendars[${index}]`
    const given = Object.entries({ ...query, maxResults: String(GCAL_PAGE_SIZE), prettyPrint: "false", fields: FIELDS }).filter((entry): entry is [string, string] => entry[1] !== null)
    const url = `${BASE}/${encodeURIComponent(calendars[index])}/events?${new URLSearchParams(given)}`
    let response: Response
    let text: Awaited<ReturnType<typeof readTextWithin>>
    try {
      response = await ctx.fetch(url, { headers })
      text = await readTextWithin(response, GCAL_MAX_RESPONSE_BYTES)
    } catch (error) {
      // 例外の文は、syncToken とアドレスの入った URL を含みうる
      throw new Error(`Google カレンダーの応答を読めない（${error instanceof Error ? error.name : typeof error}）。${at}`)
    }
    if (!text.ok) throw new Error(`Google カレンダーの応答が ${GCAL_MAX_RESPONSE_BYTES} バイトを超えた。${at}`)
    let body: unknown
    try {
      body = JSON.parse(text.text)
    } catch {
      body = undefined
    }
    if (response.status === 410 || (response.status === 400 && query.pageToken !== null)) return { status: response.status, body }
    if (response.status !== 200) throw failure(response.status, reasonOf(body), response.headers.get("retry-after"), at, now)
    return { status: 200, body }
  }

  function page(index: number, body: unknown): Page {
    if (!isObject(body)) throw new Error(`Google カレンダーの応答を読めない。calendars[${index}]`)
    // この権限では singleEvents が true のように動き、繰り返しの予定が全部の回に広がって届く
    // https://developers.google.com/workspace/calendar/api/guides/recurringevents
    if (body.accessRole === "freeBusyReader") throw new Error(`calendars[${index}] は、空き時間だけを読める権限なので観測できない。予定の詳細を読める権限にする`)
    const items = objectsIn(body.items)
    // 多いまま受けると、1回の poll に入りきらず、同じページを読み直し続ける
    if (items.length > GCAL_PAGE_SIZE) throw new Error(`Google カレンダーの応答が ${GCAL_PAGE_SIZE} 件を超えた。calendars[${index}]`)
    return {
      items: items.filter((item): item is RawEvent => typeof item.id === "string" && item.id !== ""),
      nextPageToken: tokenIn(body.nextPageToken),
      nextSyncToken: tokenIn(body.nextSyncToken),
    }
  }

  return {
    async changes(index, { syncToken, pageToken }) {
      const { status, body } = await list(index, { syncToken, pageToken, showDeleted: "true", singleEvents: "false" })
      if (status === 410 && syncToken !== null) return "expired"
      if (status !== 200) {
        if (pageToken === null) throw failure(status, null, null, `calendars[${index}]`, now)
        return "badPage"
      }
      const read = page(index, body)
      if (read.nextPageToken === null && read.nextSyncToken === null) throw new Error(`Google カレンダーの応答に nextSyncToken が無い。calendars[${index}]`)
      return read
    },
    async occurrences(index, { from, to, pageToken }) {
      // timeMin は終わりと、timeMax は開始と比べ、どちらもその時刻を含まない。ミリ秒は無視される
      const { status, body } = await list(index, { timeMin: new Date(from - 1000).toISOString(), timeMax: new Date(to).toISOString(), pageToken, singleEvents: "true" })
      if (status !== 200) {
        if (pageToken === null) throw failure(status, null, null, `calendars[${index}]`, now)
        return "badPage"
      }
      return page(index, body)
    },
  }
}
