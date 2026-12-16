import { resourceId } from "../../core/ids"
import type { StoredResource } from "../../core/store"
import type { EventDraft, Json, RelationSet, ResourceDraft } from "../../core/types"
import { isObject, objectsIn, type RawEvent } from "./api"

const DAY = 24 * 60 * 60_000
/** 全体を取るときに、これより前に終わった予定を書かない */
export const PAST_KEPT_MS = 30 * DAY
export const ATTENDEES_MAX = 50
export const TEXT_MAX = 1_000
// 1つの予定に付けられる数の上限（https://developers.google.com/workspace/calendar/api/v3/reference/events の attachments[]）
const ATTACHMENTS_MAX = 25
const GOOGLE_DOC = "application/vnd.google-apps.document"
const CANCELLED = "cancelled"

type Moment = { text: string; at: number; allDay: boolean }
type Attachment = { fileId: string | null; title: string | null; mimeType: string | null }
type Details = {
  location: string | null
  organizer: string | null
  attendees: { email: string | null; response: string | null }[]
  conferenceId: string | null
  hangoutLink: string | null
  attachments: Attachment[]
}

export type CalendarEvent = {
  eventId: string
  recurringEventId: string | null
  isSeries: boolean
  status: string | null
  createdAt: number | null
  /** 予定の中身を最後に変えた時刻。取り消した予定では無いことがある */
  updatedAt: number | null
  summary: string | null
  url: string | null
  start: Moment | null
  end: Moment | null
  /** 繰り返しの1回が、動かす前に始まるはずだった時刻 */
  originalStart: Moment | null
  selfResponse: string | null
  attendeeCount: number | null
  hasConference: boolean | null
  details: Details
}

/** 外の人が書ける値は、制御文字と、対になっていないサロゲートを残さない */
function textIn(value: unknown): string | null {
  if (typeof value !== "string") return null
  const text = [...value]
    .slice(0, TEXT_MAX)
    .join("")
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\p{Cs}/gu, "\ufffd")
    .trim()
  return text === "" ? null : text
}

const linkIn = (value: unknown) => (typeof value === "string" && value.startsWith("https://") ? value : null)

const DATE = /^\d{4}-\d{2}-\d{2}$/
const DATE_TIME = /^(\d{4}-\d{2}-\d{2})[Tt](\d{2}:\d{2}:\d{2})(\.\d{1,3})?\d*(?:([Zz])|([+-]\d{2}):?(\d{2}))$/

/** 時差の無い時刻は、どの時刻か決まらないので読まない */
function timeIn(value: unknown): number | null {
  const found = typeof value === "string" ? DATE_TIME.exec(value) : null
  if (!found) return null
  const [, date, time, fraction = "", utc, hours, minutes] = found
  const at = Date.parse(`${date}T${time}${fraction}${utc ? "Z" : `${hours}:${minutes}`}`)
  return Number.isNaN(at) ? null : at
}

function momentIn(value: unknown): Moment | null {
  // 公式の例の originalStartTime は、欄の定義と違って文字列で書かれている
  const { date, dateTime } = isObject(value) ? value : { date: undefined, dateTime: value }
  const at = timeIn(dateTime)
  if (at !== null) return { text: dateTime as string, at, allDay: false }
  if (typeof date !== "string" || !DATE.test(date)) return null
  const midnight = Date.parse(`${date}T00:00:00Z`)
  return Number.isNaN(midnight) ? null : { text: date, at: midnight, allDay: true }
}

export function readEvent(raw: RawEvent): CalendarEvent {
  const attendees = objectsIn(raw.attendees)
  const conference = isObject(raw.conferenceData) ? raw.conferenceData : null
  const hangoutLink = linkIn(raw.hangoutLink)
  const status = textIn(raw.status)
  // 取り消した予定の応答に無い項目は、0人や「無い」ではなく、分からない値として扱う
  const ifAbsent = <T>(value: T) => (status === CANCELLED ? null : value)
  return {
    eventId: raw.id,
    recurringEventId: typeof raw.recurringEventId === "string" && raw.recurringEventId !== "" ? raw.recurringEventId : null,
    isSeries: Array.isArray(raw.recurrence) && raw.recurrence.length > 0,
    status,
    createdAt: timeIn(raw.created),
    updatedAt: timeIn(raw.updated),
    summary: textIn(raw.summary),
    url: linkIn(raw.htmlLink),
    start: momentIn(raw.start),
    end: momentIn(raw.end),
    originalStart: momentIn(raw.originalStartTime),
    selfResponse: textIn(attendees.find((a) => a.self === true)?.responseStatus),
    attendeeCount: Array.isArray(raw.attendees) ? attendees.length : ifAbsent(0),
    hasConference: conference !== null || hangoutLink !== null ? true : ifAbsent(false),
    details: {
      location: textIn(raw.location),
      organizer: isObject(raw.organizer) ? textIn(raw.organizer.email) : null,
      attendees: attendees.slice(0, ATTENDEES_MAX).map((a) => ({ email: textIn(a.email), response: textIn(a.responseStatus) })),
      conferenceId: textIn(conference?.conferenceId),
      hangoutLink,
      attachments: objectsIn(raw.attachments)
        .slice(0, ATTACHMENTS_MAX)
        .map((a) => ({ fileId: textIn(a.fileId), title: textIn(a.title), mimeType: textIn(a.mimeType) })),
    },
  }
}

const storedMoment = (value: Json | undefined) => momentIn(typeof value === "string" && DATE.test(value) ? { date: value } : { dateTime: value })
const storedText = (value: Json | undefined) => (typeof value === "string" ? value : null)

/** 取り消した予定は id しか入っていないことがあるので、足りない値を前に観測した行から引き継ぐ */
export function fillCancelled(event: CalendarEvent, known: StoredResource | undefined): CalendarEvent {
  if (event.status !== CANCELLED) return event
  const before = known?.data ?? {}
  return {
    ...event,
    recurringEventId: event.recurringEventId ?? storedText(before.recurringEventId),
    createdAt: event.createdAt ?? (known?.createdAt ? Date.parse(known.createdAt) : null),
    summary: event.summary ?? known?.title ?? null,
    url: event.url ?? known?.url ?? null,
    start: event.start ?? storedMoment(before.start) ?? event.originalStart,
    end: event.end ?? storedMoment(before.end),
    selfResponse: event.selfResponse ?? storedText(before.selfResponse),
    attendeeCount: event.attendeeCount ?? (typeof before.attendeeCount === "number" ? before.attendeeCount : null),
    hasConference: event.hasConference ?? (typeof before.hasConference === "boolean" ? before.hasConference : null),
  }
}

type Tracked = { [key: string]: Json }

const trackedNow = (event: CalendarEvent): Tracked => ({
  summary: event.summary,
  start: event.start?.text ?? null,
  end: event.end?.text ?? null,
  status: event.status,
  attendeeCount: event.attendeeCount,
})

const trackedBefore = ({ title, state, data }: StoredResource): Tracked => ({
  summary: title,
  start: data.start ?? null,
  end: data.end ?? null,
  status: state,
  attendeeCount: data.attendeeCount ?? null,
})

// カレンダーの時刻の帯を変えると、同じ時刻が別の書き方で届く
function isSame(a: Json, b: Json): boolean {
  if (a === b) return true
  const [x, y] = [timeIn(a), timeIn(b)]
  return x !== null && x === y
}

/** 前の行が無ければ before は null で、after に今の値を全部入れる */
export function difference(event: CalendarEvent, known: StoredResource | undefined): { before: Tracked | null; after: Tracked } {
  const now = trackedNow(event)
  if (!known) return { before: null, after: now }
  const before = trackedBefore(known)
  const changed = Object.keys(now).filter((key) => !isSame(before[key], now[key]))
  const pick = (from: Tracked) => Object.fromEntries(changed.map((key) => [key, from[key]]))
  return { before: pick(before), after: pick(now) }
}

type Run = {
  /** syncToken 無しで、全体を取っている */
  isFull: boolean
  /** これより後の変更を、まだ観測していないものとして扱う */
  baseline: number
  now: number
}

const isOld = (event: CalendarEvent, now: number) => {
  const end = event.end ?? event.originalStart
  return end !== null && end.at <= now - PAST_KEPT_MS
}

/** 前の行より新しいか。updated が無ければ、中身で比べる */
function isNewer(event: CalendarEvent, known: StoredResource | undefined): boolean {
  if (!known) return true
  if (event.updatedAt !== null) return event.updatedAt > Date.parse(known.updatedAt)
  return Object.keys(difference(event, known).after).length > 0
}

/** Event にする変更か */
export function isChange(event: CalendarEvent, known: StoredResource | undefined, { isFull, baseline, now }: Run): boolean {
  if (event.status === CANCELLED && known?.state === CANCELLED) return false
  if (!isNewer(event, known)) return false
  if (isFull) return event.updatedAt === null ? known !== undefined : event.updatedAt > baseline
  if (known || event.recurringEventId === null) return true
  // 元の予定を変えたときに、前からある例外の回が一緒に届いても、その数だけ Event を作らない
  return event.updatedAt === null ? !isOld(event, now) : event.updatedAt > baseline
}

/** Event にしない予定の行を書くか */
export function isKept(event: CalendarEvent, known: StoredResource | undefined, { isFull, now }: Run): boolean {
  if (!isFull) return known !== undefined
  if (!isNewer(event, known)) return false
  return event.isSeries || ((event.end !== null || event.originalStart !== null) && !isOld(event, now))
}

export const eventExternalId = (calendarId: string, eventId: string) => `${calendarId}/${eventId}`

const iso = (at: number) => new Date(at).toISOString()

const facts = (calendarId: string, event: CalendarEvent): { [key: string]: Json } => ({
  calendarId,
  eventId: event.eventId,
  recurringEventId: event.recurringEventId,
  start: event.start?.text ?? null,
  end: event.end?.text ?? null,
  allDay: event.start?.allDay ?? null,
  selfResponse: event.selfResponse,
  attendeeCount: event.attendeeCount,
  hasConference: event.hasConference,
})

const payloadOf = (calendarId: string, event: CalendarEvent) => JSON.stringify({ ...facts(calendarId, event), status: event.status, summary: event.summary, ...event.details })

type Place = { sourceId: string; calendarId: string; minutesSource: string | undefined; now: number }

export function toResource(event: CalendarEvent, { sourceId, calendarId, minutesSource, now }: Place): ResourceDraft {
  const relationSets: RelationSet[] = []
  if (event.recurringEventId !== null) {
    relationSets.push({ origin: "gcal.recurrence", relations: [{ toId: resourceId(sourceId, eventExternalId(calendarId, event.recurringEventId)), type: "instance_of" }] })
  }
  // 取り消した予定の応答に添付が無いのは、外したからとは限らない
  if (minutesSource !== undefined && event.status !== CANCELLED) {
    const docs = event.details.attachments.flatMap((a) => (a.mimeType === GOOGLE_DOC && a.fileId !== null ? [a.fileId] : []))
    relationSets.push({ origin: "gcal.attachments", relations: [...new Set(docs)].map((fileId) => ({ toId: resourceId(minutesSource, `doc/${fileId}`), type: "attached" })) })
  }
  return {
    type: "event",
    externalId: eventExternalId(calendarId, event.eventId),
    title: event.summary,
    url: event.url,
    state: event.status,
    data: facts(calendarId, event),
    createdAt: event.createdAt,
    updatedAt: event.updatedAt ?? now,
    relationSets,
  }
}

export type Change = "created" | "updated" | "cancelled"

/**
 * createdAfter より前に作られた予定は、前の行が無くても、保持期間で消えただけかもしれない。
 * 繰り返しの1回だけを変えた予定は、元の予定の created を持って初めて届く
 */
export function changeOf(event: CalendarEvent, known: StoredResource | undefined, createdAfter: number): Change {
  if (event.status === CANCELLED) return "cancelled"
  return !known && event.recurringEventId === null && event.createdAt !== null && event.createdAt > createdAfter ? "created" : "updated"
}

export function changeEvent(change: Change, event: CalendarEvent, known: StoredResource | undefined, { calendarId, now }: Place): EventDraft {
  const externalId = eventExternalId(calendarId, event.eventId)
  return {
    type: `gcal.event.${change}`,
    dedupKey: `${externalId}:${event.updatedAt !== null ? iso(event.updatedAt) : `after:${known?.updatedAt ?? "none"}`}`,
    resourceExternalId: externalId,
    actor: null,
    occurredAt: event.updatedAt ?? now,
    ...difference(event, known),
    payload: payloadOf(calendarId, event),
  }
}

/** 開始か終わりが from 以後 to より前に入る回の Event。終日の予定と、自分が断った予定からは作らない */
export function timeEvents(event: CalendarEvent, { from, to }: { from: number; to: number }, { calendarId }: Place): EventDraft[] {
  if (event.status === CANCELLED || event.selfResponse === "declined") return []
  const externalId = eventExternalId(calendarId, event.eventId)
  const edges: [string, Moment | null][] = [
    ["started", event.start],
    ["ended", event.end],
  ]
  return edges.flatMap(([edge, moment]) =>
    moment === null || moment.allDay || moment.at < from || moment.at >= to
      ? []
      : [
          {
            type: `gcal.event.${edge}`,
            dedupKey: `${externalId}:${edge}:${moment.at}`,
            resourceExternalId: externalId,
            actor: null,
            occurredAt: moment.at,
            before: null,
            after: null,
            payload: payloadOf(calendarId, event),
          },
        ],
  )
}

/** readAt は、使えなくなった syncToken で前に読み終えた同期の時刻。同じ位置から読み直しても同じ鍵になる */
export const resetEvent = (calendarId: string, readAt: number, now: number): EventDraft => ({
  type: "gcal.sync.reset",
  dedupKey: `${calendarId}:reset:${readAt}`,
  resourceExternalId: null,
  actor: null,
  occurredAt: now,
  before: null,
  after: null,
  payload: JSON.stringify({ calendarId }),
})
