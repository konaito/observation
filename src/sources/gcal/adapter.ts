import type { Poller, PollResult } from "../../core/poll"
import type { StoredResource } from "../../core/store"
import type { EventDraft, ResourceDraft } from "../../core/types"
import type { AccessToken } from "../google/oauth"
import { calendarApi, GCAL_PAGE_SIZE, type CalendarApi } from "./api"
import { changeEvent, changeOf, eventExternalId, fillCancelled, isChange, isKept, readEvent, resetEvent, timeEvents, toResource, type CalendarEvent } from "./map"
import type { GcalSource } from "./settings"

const SECOND = 1_000
const HOUR = 60 * 60 * SECOND
const DAY = 24 * HOUR
/** これより古い開始と終わりは、Hook が送らない（docs/design/phase-2-hooks.md の5.5） */
export const WINDOW_MAX_MS = DAY
/** 取り直しで、前に読み終えた時刻からこれだけ前の変更も見る。前に積んだ分は、重複の鍵で捨てられる */
export const LATE_MS = HOUR
// 取り合いの持ち時間（60秒）のうちに結果を書けるよう、カレンダー1つ分の要求の上限（20秒）を残して読むのをやめる
export const READ_FOR_MS = 35 * SECOND

type Window = { from: number; to: number; pageToken: string | null }
type Calendar = {
  /** このカレンダーの観測を始めた時刻 */
  since: number
  /** 前に読み終えた同期を始めた時刻 */
  readAt: number
  /** null なら、全体を取る */
  syncToken: string | null
  /** ページを読み進めている途中の同期 */
  run: { startedAt: number; pageToken: string } | null
  /** これより前の開始と終わりは見た */
  seenUntil: number
  window: Window | null
}
type Position = { next: string | null; calendars: Record<string, Calendar> }

type Reading = {
  calendarId: string
  state: Calendar
  changes: CalendarEvent[]
  isFull: boolean
  baseline: number
  /** 窓の中で始まったか終わったかもしれない回 */
  occurrences: { event: CalendarEvent; range: Window }[]
  reset: EventDraft | null
  more: boolean
}

const isTime = (value: unknown) => Number.isSafeInteger(value)
const isState = (c: Calendar) => isTime(c.since) && isTime(c.readAt) && isTime(c.seenUntil) && (c.syncToken === null || typeof c.syncToken === "string")

function readPosition(position: string | null, id: string): Position {
  if (position === null) return { next: null, calendars: {} }
  try {
    const p = JSON.parse(position) as Position
    if (Object.values(p.calendars).every(isState)) return p
  } catch {}
  // 初めてとして読み直すと、その間の変更が黙って落ちる
  throw new Error(`${id} の前回の位置が読めない`)
}

const toSecond = (at: number) => Math.floor(at / SECOND) * SECOND
// 観測を始めた秒に始まった予定は、もう始まっている予定として扱う
const startedNow = (now: number): Calendar => ({ since: now, readAt: now, syncToken: null, run: null, seenUntil: toSecond(now) + SECOND, window: null })

function nextWindow({ window, seenUntil }: Calendar, now: number): Window | null {
  if (window) return window
  const to = toSecond(now)
  const from = Math.max(seenUntil, to - WINDOW_MAX_MS)
  return to > from ? { from, to, pageToken: null } : null
}

async function readCalendar(api: CalendarApi, index: number, calendarId: string, state: Calendar, now: number): Promise<Reading> {
  const { syncToken, run } = state
  const startedAt = run?.startedAt ?? now
  const reading: Reading = { calendarId, state, changes: [], isFull: syncToken === null, baseline: Math.max(state.since, state.readAt - LATE_MS), occurrences: [], reset: null, more: false }

  // 窓で見た回の行を書くのは、同期がそれより新しい所まで読み終えたときだけにする。先に書くと、次の差分で、変わる前の値が失われる。
  // 同期より先に読むのも、2つの要求の間の変更を、同期の側で必ず受けるためである
  const range = syncToken !== null && run === null ? nextWindow(state, now) : null
  const seen = range && (await api.occurrences(index, range))

  const page = await api.changes(index, { syncToken, pageToken: run?.pageToken ?? null })
  if (page === "expired") return { ...reading, state: { ...state, syncToken: null, run: null }, reset: resetEvent(calendarId, state.readAt, now), more: true }
  // 次の間隔まで待って、1ページ目から読み直す。すぐに続けると、断られ続けたときに毎分読み直す
  if (page === "badPage") return { ...reading, state: { ...state, run: null } }

  reading.changes = page.items.map(readEvent)
  if (page.nextPageToken !== null) return { ...reading, state: { ...state, run: { startedAt, pageToken: page.nextPageToken } }, more: true }
  const read = { ...state, readAt: startedAt, syncToken: page.nextSyncToken, run: null }
  if (!range || !seen) return { ...reading, state: read }
  if (seen === "badPage") return { ...reading, state: { ...read, window: null } }
  return {
    ...reading,
    state: seen.nextPageToken === null ? { ...read, seenUntil: range.to, window: null } : { ...read, window: { ...range, pageToken: seen.nextPageToken } },
    occurrences: seen.items.map((item) => ({ event: readEvent(item), range })),
    more: seen.nextPageToken !== null,
  }
}

const latest = (events: CalendarEvent[]) => [...new Map(events.map((e) => [e.eventId, e])).values()]

export function gcalPoller(source: GcalSource, deps: { accessToken: AccessToken }): Poller {
  const { id, calendars, everyMinutes, minutesSource, retentionDays } = source

  function observe(reading: Reading, previous: Map<string, StoredResource>, now: number): { events: EventDraft[]; resources: ResourceDraft[] } {
    const { calendarId, changes, state, isFull, baseline, occurrences, reset } = reading
    const place = { sourceId: id, calendarId, minutesSource, now }
    const run = { isFull, baseline, now }
    const createdAfter = Math.max(state.since, now - retentionDays * DAY)
    const events: EventDraft[] = reset ? [reset] : []
    const resources = new Map<string, ResourceDraft>()
    const cancelled = new Set(changes.filter((e) => e.status === "cancelled").map((e) => e.eventId))

    for (const given of latest(changes)) {
      const externalId = eventExternalId(calendarId, given.eventId)
      const known = previous.get(externalId)
      const event = fillCancelled(given, known)
      const changed = isChange(event, known, run)
      if (!changed && !isKept(event, known, run)) continue
      resources.set(externalId, toResource(event, place))
      // 元の予定を取り消すと、その回も全部取り消される。1つの変更なので、元の予定の Event だけにする
      const isPartOfCancelled = event.status === "cancelled" && event.recurringEventId !== null && cancelled.has(event.recurringEventId)
      if (changed && !isPartOfCancelled) events.push(changeEvent(changeOf(event, known, createdAfter), event, known, place))
    }
    for (const { event, range } of occurrences) {
      const made = timeEvents(event, range, place)
      if (made.length === 0) continue
      events.push(...made)
      const externalId = eventExternalId(calendarId, event.eventId)
      if (!resources.has(externalId)) resources.set(externalId, toResource(event, place))
    }
    return { events, resources: [...resources.values()] }
  }

  return {
    name: id,
    everyMinutes,
    adapter: { id },
    cost: { queries: 1, requests: 1 + 2 * calendars.length },
    async poll(position, now, ctx): Promise<PollResult> {
      const startedAt = Date.now()
      const at = readPosition(position, id)
      const states = Object.fromEntries(calendars.map((c) => [c, Object.hasOwn(at.calendars, c) ? at.calendars[c] : startedNow(now)]))
      const api = await calendarApi(ctx, deps.accessToken, calendars, now)
      const first = Math.max(0, calendars.indexOf(at.next ?? ""))
      const readings: Reading[] = []
      let next: string | null = null
      let room = GCAL_PAGE_SIZE
      for (let turn = 0; turn < calendars.length; turn++) {
        const index = (first + turn) % calendars.length
        const calendarId = calendars[index]
        next = calendarId
        if (room === 0 || (turn > 0 && Date.now() - startedAt > READ_FOR_MS)) break
        const reading = await readCalendar(api, index, calendarId, states[calendarId], now)
        // 入りきらないページは捨て、次の poll の先頭で読み直す。maxResults を減らすと、最初の取得と違う引数になる
        if (reading.changes.length > room) break
        room -= reading.changes.length
        readings.push(reading)
        next = null
      }
      const asked = readings.flatMap(({ calendarId, changes }) => latest(changes).map((e) => eventExternalId(calendarId, e.eventId)))
      const previous = asked.length > 0 ? await ctx.previous(asked) : new Map<string, StoredResource>()
      const made = readings.map((reading) => observe(reading, previous, now))
      for (const { calendarId, state } of readings) states[calendarId] = state
      return {
        observation: { events: made.flatMap((m) => m.events), resources: made.flatMap((m) => m.resources) },
        position: JSON.stringify({ next, calendars: states } satisfies Position),
        more: next !== null || readings.some((r) => r.more),
      }
    },
  }
}
