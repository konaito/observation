import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { PollError, type Poller, runPollers } from "../../../src/core/poll"
import type { Executor, Json } from "../../../src/core/types"
import { gcalPoller, READ_FOR_MS } from "../../../src/sources/gcal/adapter"
import { GCAL_LIMITED_MS, GCAL_QUOTA_LIMITED_MS } from "../../../src/sources/gcal/api"
import { gcalRules } from "../../../src/sources/gcal/boundary"
import type { GcalSource } from "../../../src/sources/gcal/settings"
import { migratedExecutor } from "../../helpers/sqlite"
import { allDay, FakeCalendar, FakeGoogle, googleError, occurrenceId, type Raw, timed } from "./fake-calendar"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const T0 = Date.parse("2026-12-17T01:00:00Z")
const OWNER = "owner@example.com"
const TEAM = "team@example.com"
const TOKEN = "fake-access-token"

const iso = (at: number) => new Date(at).toISOString()

afterEach(() => setSystemTime())

type Event = { type: string; dedup_key: string; resource_id: string | null; actor: string | null; occurred_at: number; before: { [key: string]: Json } | null; after: { [key: string]: Json } | null; payload: { [key: string]: Json } }
type Resource = { id: string; title: string | null; url: string | null; state: string | null; data: { [key: string]: Json }; created_at: number | null; updated_at: number }
type Job = { position: string; next_at: number | null; failures: number; last_error: string | null; stopped_reason: string | null }

function setup({ calendars = [OWNER], ...rest }: Partial<GcalSource> = {}) {
  const { db, exec } = migratedExecutor()
  const google = new FakeGoogle(Object.fromEntries(calendars.map((c) => [c, new FakeCalendar()])))
  const source: GcalSource = { id: "gcal", kind: "gcal", credential: "default", retentionDays: 90, expose: [], everyMinutes: 5, calendars, ...rest }
  const poller = (changed: Partial<GcalSource> = {}): Poller =>
    gcalPoller(
      { ...source, ...changed },
      {
        accessToken: async (ctx) => {
          await ctx.fetch("https://token.invalid/")
          return TOKEN
        },
      },
    )
  let tokens = 0
  const fetch = async (input: string, init?: RequestInit) => {
    if (input !== "https://token.invalid/") return google.fetch(input, init)
    tokens++
    return new Response()
  }
  const rows = <T>(sql: string, parsed: string[]) => (db.query(sql).all() as Record<string, unknown>[]).map((row) => ({ ...row, ...Object.fromEntries(parsed.map((c) => [c, JSON.parse((row[c] as string) ?? "null")])) }) as T)
  const job = () => db.query("SELECT position, next_at, failures, last_error, stopped_reason FROM jobs WHERE name = 'poll:gcal'").get() as Job
  const events = () => rows<Event>("SELECT * FROM observation_events WHERE source = 'gcal' ORDER BY id", ["before", "after", "payload"])
  const resources = () => new Map(rows<Resource>("SELECT * FROM resources ORDER BY id", ["data"]).map((r) => [r.id, r]))
  const relations = () => db.query("SELECT from_id, origin, to_id, type FROM resource_relations ORDER BY from_id, origin, to_id").all() as { from_id: string; origin: string; to_id: string; type: string }[]
  return {
    db,
    exec,
    google,
    calendar: google.calendars[calendars[0]],
    poller,
    fetch,
    job,
    events,
    resources,
    relations,
    tokens: () => tokens,
    async tick(now: number, { poller: given = poller(), exec: by = exec }: { poller?: Poller; exec?: Executor } = {}) {
      const before = { sent: google.sent.length, tokens, events: events().length }
      await runPollers(by, [given], now, fetch)
      return { sent: google.sent.slice(before.sent), events: events().slice(before.events) }
    },
    /** 続きが無くなるまで、次の tick を流す。失敗したら投げる */
    async settle(now: number) {
      const made: Event[] = []
      for (let i = 0; i < 100; i++) {
        made.push(...(await this.tick(now + i * MINUTE)).events)
        const { last_error, next_at } = job()
        if (last_error !== null) throw new Error(last_error)
        if (next_at !== now + i * MINUTE) return { events: made, ticks: i + 1, at: now + i * MINUTE }
      }
      throw new Error("100回で終わらない")
    },
  }
}

const meeting = (id: string, start: number, changed: Partial<Raw> = {}): Raw => ({
  id,
  status: "confirmed",
  htmlLink: `https://calendar.example.com/event?eid=${id}`,
  created: iso(T0 - 10 * DAY),
  updated: iso(T0 - 10 * DAY),
  summary: `予定 ${id}`,
  organizer: { email: OWNER, self: true },
  start: timed(start),
  end: timed(start + HOUR),
  ...changed,
})

const keys = (events: Event[]) => events.map((e) => e.dedup_key)
const types = (events: Event[]) => events.map((e) => e.type)

describe("初めて", () => {
  test("1ページずつ次の tick で進み、過去と今と先の予定から Event を作らない。書くのは、最近の予定と繰り返しの元の予定だけ", async () => {
    const t = setup()
    for (let i = 0; i < 150; i++) t.calendar.put(meeting(`old${i}`, T0 - 400 * DAY))
    for (let i = 0; i < 60; i++) t.calendar.put(meeting(`soon${i}`, T0 + i * DAY))
    t.calendar.put(meeting("now", T0 - 10 * MINUTE, { created: iso(T0 - 5 * MINUTE), updated: iso(T0 - MINUTE) }))
    t.calendar.put(meeting("edge-out", T0 - 30 * DAY - HOUR))
    t.calendar.put(meeting("edge-in", T0 - 30 * DAY - HOUR + 3 * MINUTE))
    t.calendar.put(meeting("series", T0 - 900 * DAY, { recurrence: ["RRULE:FREQ=DAILY"] }), DAY)
    t.calendar.put({ id: "gone", status: "cancelled" })

    const first = await t.tick(T0)
    expect(first.sent).toHaveLength(1)
    expect(t.job()).toMatchObject({ next_at: T0, failures: 0, last_error: null })
    expect(t.resources().size).toBe(0)
    const done = await t.settle(T0 + MINUTE)
    expect(done.ticks).toBe(2)
    expect(t.events()).toEqual([])
    expect([...t.resources().keys()].sort()).toEqual(["edge-in", "now", "series", ...Array.from({ length: 60 }, (_, i) => `soon${i}`)].map((id) => `gcal:${OWNER}/${id}`).sort())
    expect((await t.tick(done.at + 5 * MINUTE)).events).toEqual([])
  })

  test("読んでいる途中に変わった予定は、観測を始めた後の変更なので Event にする", async () => {
    const t = setup()
    for (let i = 0; i < 150; i++) t.calendar.put(meeting(`m${i}`, T0 + DAY))
    await t.tick(T0)
    t.calendar.put(meeting("m3", T0 + DAY, { updated: iso(T0 + 30_000), summary: "変えた" }))
    t.calendar.put(meeting("new", T0 + DAY, { created: iso(T0 + 40_000), updated: iso(T0 + 40_000) }))
    const { at } = await t.settle(T0 + MINUTE)
    await t.settle(at + 5 * MINUTE)
    expect(keys(t.events())).toEqual([`${OWNER}/m3:${iso(T0 + 30_000)}`, `${OWNER}/new:${iso(T0 + 40_000)}`])
    expect(types(t.events())).toEqual(["gcal.event.updated", "gcal.event.created"])
  })

  test("後から設定に足したカレンダーも、そこからの変更だけを Event にする", async () => {
    const t = setup({ calendars: [OWNER, TEAM] })
    t.google.calendars[TEAM].put(meeting("team", T0 + 5 * DAY, { created: iso(T0 + HOUR), updated: iso(T0 + HOUR) }))
    await t.tick(T0, { poller: t.poller({ calendars: [OWNER] }) })
    await t.tick(T0 + 2 * HOUR)
    expect(t.events()).toEqual([])
    expect([...t.resources().keys()]).toEqual([`gcal:${TEAM}/team`])
    t.google.calendars[TEAM].put(meeting("team", T0 + 5 * DAY, { created: iso(T0 + HOUR), updated: iso(T0 + 3 * HOUR), status: "tentative" }))
    expect(types((await t.tick(T0 + 4 * HOUR)).events)).toEqual(["gcal.event.updated"])
  })
})

describe("差分", () => {
  async function observing(options: Partial<GcalSource> = {}) {
    const t = setup(options)
    t.calendar.put(meeting("a", T0 + DAY, { attendees: [{ email: OWNER, self: true, responseStatus: "accepted" }] }))
    await t.settle(T0)
    return t
  }

  test("追加、変更、取り消しが、それぞれ1つの Event になり、変わった項目だけが before と after に入る", async () => {
    const t = await observing()
    const added = T0 + 2 * MINUTE
    t.calendar.put(meeting("b", T0 + 2 * DAY, { created: iso(added), updated: iso(added) }))
    const [created, ...none] = (await t.tick(T0 + 5 * MINUTE)).events
    expect(none).toEqual([])
    expect(created).toMatchObject({
      type: "gcal.event.created",
      dedup_key: `${OWNER}/b:${iso(added)}`,
      resource_id: `gcal:${OWNER}/b`,
      actor: null,
      occurred_at: added,
      before: null,
      after: { summary: "予定 b", start: iso(T0 + 2 * DAY), end: iso(T0 + 2 * DAY + HOUR), status: "confirmed", attendeeCount: 0 },
    })

    const moved = T0 + 7 * MINUTE
    t.calendar.put(meeting("a", T0 + DAY + HOUR, { updated: iso(moved), attendees: [{ email: OWNER, self: true, responseStatus: "accepted" }, { email: "guest@example.com", responseStatus: "needsAction" }] }))
    const [updated] = (await t.tick(T0 + 10 * MINUTE)).events
    expect(updated).toMatchObject({ type: "gcal.event.updated", dedup_key: `${OWNER}/a:${iso(moved)}` })
    expect(updated.before).toEqual({ start: iso(T0 + DAY), end: iso(T0 + DAY + HOUR), attendeeCount: 1 })
    expect(updated.after).toEqual({ start: iso(T0 + DAY + HOUR), end: iso(T0 + DAY + 2 * HOUR), attendeeCount: 2 })

    t.calendar.put({ ...meeting("b", T0 + 2 * DAY, { updated: iso(T0 + 12 * MINUTE) }), status: "cancelled" })
    const [cancelled] = (await t.tick(T0 + 15 * MINUTE)).events
    expect(cancelled).toMatchObject({ type: "gcal.event.cancelled", before: { status: "confirmed" }, after: { status: "cancelled" } })
    expect(t.resources().get(`gcal:${OWNER}/b`)).toMatchObject({ state: "cancelled", title: "予定 b" })
    expect(t.events()).toHaveLength(3)
  })

  test("id しか無い取り消しでも、題と時刻を前の行から引き継ぎ、同じ取り消しがもう一度届いても Event は1つ", async () => {
    const t = await observing()
    t.calendar.put({ id: "a", status: "cancelled" })
    const [cancelled] = (await t.tick(T0 + 5 * MINUTE)).events
    expect(cancelled).toMatchObject({ type: "gcal.event.cancelled", dedup_key: `${OWNER}/a:after:${iso(T0 - 10 * DAY)}`, before: { status: "confirmed" }, after: { status: "cancelled" } })
    expect(cancelled.payload).toMatchObject({ summary: "予定 a", start: iso(T0 + DAY), attendeeCount: 1, selfResponse: "accepted" })
    expect(t.resources().get(`gcal:${OWNER}/a`)).toMatchObject({ state: "cancelled", title: "予定 a", url: "https://calendar.example.com/event?eid=a", created_at: T0 - 10 * DAY, data: { start: iso(T0 + DAY), attendeeCount: 1 } })

    t.calendar.resend("a")
    t.calendar.put({ id: "unseen", status: "cancelled" })
    expect(keys((await t.tick(T0 + 10 * MINUTE)).events)).toEqual([`${OWNER}/unseen:after:none`])
    t.calendar.put({ ...meeting("a", T0 + DAY), updated: iso(T0 + 12 * MINUTE) })
    t.calendar.resend("unseen")
    expect((await t.tick(T0 + 15 * MINUTE)).events).toMatchObject([{ type: "gcal.event.updated", before: { status: "cancelled" }, after: { status: "confirmed" } }])
    t.calendar.put({ id: "a", status: "cancelled" })
    expect(keys((await t.tick(T0 + 20 * MINUTE)).events)).toEqual([`${OWNER}/a:after:${iso(T0 + 12 * MINUTE)}`])
    t.calendar.put({ id: "a", status: "cancelled", updated: iso(T0 + 22 * MINUTE) })
    expect((await t.tick(T0 + 25 * MINUTE)).events).toEqual([])
  })

  test("updated が変わっていない予定がもう一度届いても Event にせず、行だけを新しくする", async () => {
    const t = await observing()
    t.calendar.put(meeting("a", T0 + DAY, { attendees: [{ email: OWNER, self: true, responseStatus: "declined" }] }))
    expect((await t.tick(T0 + 5 * MINUTE)).events).toEqual([])
    expect(t.resources().get(`gcal:${OWNER}/a`)!.data.selfResponse).toBe("declined")
  })

  test("時刻の帯だけが違う同じ時刻は、変わった項目に数えない。終日の予定は日付で残す", async () => {
    const t = await observing()
    t.calendar.put(meeting("a", T0 + DAY, { updated: iso(T0 + MINUTE), start: { dateTime: "2026-12-18T10:00:00+09:00" }, end: { dateTime: "2026-12-17T21:00:00-0500" }, attendees: [{ email: OWNER, self: true }] }))
    const [event] = (await t.tick(T0 + 5 * MINUTE)).events
    expect([event.before, event.after]).toEqual([{}, {}])
    expect(event.payload).toMatchObject({ start: "2026-12-18T10:00:00+09:00", allDay: false })
    t.calendar.put(meeting("a", 0, { updated: iso(T0 + 6 * MINUTE), start: allDay("2026-12-18"), end: allDay("2026-12-19"), attendees: [{ email: OWNER, self: true }] }))
    expect((await t.tick(T0 + 10 * MINUTE)).events[0]).toMatchObject({ after: { start: "2026-12-18", end: "2026-12-19" }, payload: { allDay: true } })
  })

  test("前の行が無くても、観測を始める前に作られた予定と、保持期間より前に作られた予定は updated にする", async () => {
    const t = setup()
    t.calendar.put(meeting("long-ago", T0 - 60 * DAY))
    await t.settle(T0)
    t.calendar.put(meeting("long-ago", T0 - 60 * DAY, { updated: iso(T0 + MINUTE) }))
    expect((await t.tick(T0 + 5 * MINUTE)).events).toMatchObject([{ type: "gcal.event.updated", before: null }])

    const added = T0 + DAY
    const later = added + 100 * DAY
    t.calendar.put(meeting("far", later + DAY, { created: iso(added), updated: iso(added) }))
    expect(types((await t.tick(added + MINUTE)).events)).toEqual(["gcal.event.created"])
    t.db.exec(`DELETE FROM resources WHERE external_id = '${OWNER}/far'`)
    t.calendar.put(meeting("far", later + DAY, { created: iso(added), updated: iso(later) }))
    expect(types((await t.tick(later + MINUTE)).events)).toEqual(["gcal.event.updated"])
  })

  test("添付の Google ドキュメントを、minutesSource の議事録に結ぶ。外すと関連も外れる", async () => {
    const t = await observing({ minutesSource: "meeting" })
    const doc = { fileId: "doc1", title: "メモ", mimeType: "application/vnd.google-apps.document" }
    t.calendar.put(meeting("a", T0 + DAY, { updated: iso(T0 + MINUTE), attachments: [doc, doc, { fileId: "sheet1", title: "表", mimeType: "application/vnd.google-apps.spreadsheet" }, { title: "外のファイル", mimeType: doc.mimeType }] }))
    await t.tick(T0 + 5 * MINUTE)
    expect(t.relations()).toEqual([{ from_id: `gcal:${OWNER}/a`, origin: "gcal.attachments", to_id: "meeting:doc/doc1", type: "attached" }])
    t.calendar.put(meeting("a", T0 + DAY, { updated: iso(T0 + 6 * MINUTE) }))
    await t.tick(T0 + 10 * MINUTE)
    expect(t.relations()).toEqual([])

    const without = await observing()
    without.calendar.put(meeting("a", T0 + DAY, { updated: iso(T0 + MINUTE), attachments: [doc] }))
    await without.tick(T0 + 5 * MINUTE)
    expect(without.relations()).toEqual([])
  })
})

describe("繰り返しの予定", () => {
  const START = T0 - 400 * DAY + 3 * HOUR
  const at = (day: number) => START + day * DAY

  async function daily() {
    const t = setup()
    t.calendar.put(meeting("s", START, { recurrence: ["RRULE:FREQ=DAILY"] }), DAY)
    // 前からある例外の回。200回は30日より前で、行を書かない
    for (let day = 0; day < 200; day++) t.calendar.put({ id: occurrenceId("s", at(day)), status: "cancelled", recurringEventId: "s", originalStartTime: timed(at(day)) })
    t.calendar.put({ id: occurrenceId("s", at(399)), status: "cancelled", recurringEventId: "s", originalStartTime: timed(at(399)) })
    const { at: settled } = await t.settle(T0)
    return { ...t, settled }
  }

  test("期限の無い繰り返しの元の予定を変えても、Event は1つ。前からある取り消しの回が一緒に届いても増えない", async () => {
    const t = await daily()
    expect(t.events()).toEqual([])
    expect([...t.resources().keys()].sort()).toEqual([`gcal:${OWNER}/s`, `gcal:${OWNER}/${occurrenceId("s", at(399))}`])
    t.calendar.put(meeting("s", START, { recurrence: ["RRULE:FREQ=DAILY"], summary: "新しい題", updated: iso(t.settled + MINUTE) }))
    for (let day = 0; day < 200; day++) t.calendar.resend(occurrenceId("s", at(day)))
    t.calendar.resend(occurrenceId("s", at(399)))
    const { events, ticks } = await t.settle(t.settled + 5 * MINUTE)
    expect(ticks).toBe(3)
    expect(keys(events)).toEqual([`${OWNER}/s:${iso(t.settled + MINUTE)}`])
    expect(t.resources().size).toBe(2)
  })

  test("1回だけの変更と取り消しは、その回の Event になり、元の予定に結ぶ。created にはしない", async () => {
    const t = await daily()
    const [moved, dropped] = [occurrenceId("s", at(401)), occurrenceId("s", at(402))]
    t.calendar.put(meeting(moved, at(401) + HOUR, { recurringEventId: "s", originalStartTime: timed(at(401)), created: iso(t.settled + MINUTE), updated: iso(t.settled + MINUTE) }))
    // 公式の例（recurringevents の Modify or delete instances）は、originalStartTime を文字列で書いている
    t.calendar.put({ id: dropped, status: "cancelled", recurringEventId: "s", originalStartTime: iso(at(402)) })
    const { events } = await t.tick(t.settled + 5 * MINUTE)
    expect(events.map((e) => [e.type, e.resource_id])).toEqual([
      ["gcal.event.updated", `gcal:${OWNER}/${moved}`],
      ["gcal.event.cancelled", `gcal:${OWNER}/${dropped}`],
    ])
    expect(events[1].payload).toMatchObject({ recurringEventId: "s", start: iso(at(402)), summary: null, attendeeCount: null })
    const toSeries = { origin: "gcal.recurrence", to_id: `gcal:${OWNER}/s`, type: "instance_of" }
    expect(t.relations()).toEqual(expect.arrayContaining([moved, dropped].map((id) => ({ from_id: `gcal:${OWNER}/${id}`, ...toSeries }))))
  })

  test("元の予定の取り消しと一緒に届いた回の取り消しは、行だけを変える", async () => {
    const t = await daily()
    const moved = occurrenceId("s", at(401))
    t.calendar.put(meeting(moved, at(401) + HOUR, { recurringEventId: "s", originalStartTime: timed(at(401)), updated: iso(t.settled + MINUTE) }))
    await t.tick(t.settled + 5 * MINUTE)
    t.calendar.put({ id: moved, status: "cancelled", recurringEventId: "s", originalStartTime: timed(at(401)) })
    t.calendar.put({ id: "s", status: "cancelled" })
    const { events } = await t.tick(t.settled + 10 * MINUTE)
    expect(events.map((e) => [e.type, e.resource_id])).toEqual([["gcal.event.cancelled", `gcal:${OWNER}/s`]])
    expect(t.resources().get(`gcal:${OWNER}/${moved}`)!.state).toBe("cancelled")
  })

  test("回ごとの開始と終わりは、その回の行と、元の予定への関連を書く", async () => {
    const t = await daily()
    const id = occurrenceId("s", at(400))
    const { events } = await t.tick(at(400) + MINUTE)
    expect(events.map((e) => [e.type, e.dedup_key])).toEqual([["gcal.event.started", `${OWNER}/${id}:started:${at(400)}`]])
    expect(events[0]).toMatchObject({ occurred_at: at(400), before: null, after: null, payload: { eventId: id, recurringEventId: "s", start: iso(at(400)) } })
    expect(t.resources().get(`gcal:${OWNER}/${id}`)).toMatchObject({ title: "予定 s", state: "confirmed" })
    expect(t.relations()).toContainEqual({ from_id: `gcal:${OWNER}/${id}`, origin: "gcal.recurrence", to_id: `gcal:${OWNER}/s`, type: "instance_of" })
    expect(keys((await t.tick(at(400) + HOUR + MINUTE)).events)).toEqual([`${OWNER}/${id}:ended:${at(400) + HOUR}`])
  })
})

describe("開始と終わり", () => {
  test("見た時刻の境目の開始と終わりを、落とさず、二重にもしない", async () => {
    const t = setup()
    const edge = T0 + 5 * MINUTE
    t.calendar.put(meeting("starts-at-edge", edge))
    t.calendar.put(meeting("ends-at-edge", edge - HOUR))
    t.calendar.put(meeting("instant", edge, { end: timed(edge) }))
    t.calendar.put(meeting("running", T0 - HOUR, { end: timed(T0 + DAY) }))
    await t.tick(T0 + 400)
    expect((await t.tick(edge + 400)).events).toEqual([])
    expect(keys((await t.tick(edge + 5 * MINUTE + 400)).events).sort()).toEqual(["ends-at-edge:ended", "instant:ended", "instant:started", "starts-at-edge:started"].map((k) => `${OWNER}/${k}:${edge}`))
    expect((await t.tick(edge + 10 * MINUTE + 400)).events).toEqual([])
  })

  test("終日の予定、自分が断った予定、取り消した予定からは作らない", async () => {
    const t = setup()
    const start = Date.parse("2026-12-18T00:00:00Z")
    t.calendar.put(meeting("all-day", 0, { start: allDay("2026-12-18"), end: allDay("2026-12-19") }))
    t.calendar.put(meeting("declined", start, { attendees: [{ email: OWNER, self: true, responseStatus: "declined" }] }))
    t.calendar.put(meeting("guest-declined", start, { attendees: [{ email: OWNER, self: true, responseStatus: "accepted" }, { email: "guest@example.com", responseStatus: "declined" }] }))
    t.calendar.put({ ...meeting("cancelled", start), status: "cancelled" })
    await t.settle(start - MINUTE)
    expect(keys((await t.tick(start + 5 * MINUTE)).events)).toEqual([`${OWNER}/guest-declined:started:${start}`])
  })

  test("24時間を超えて止まった分は、最後の24時間だけを作る", async () => {
    const t = setup()
    t.calendar.put(meeting("missed", T0 + DAY - HOUR))
    t.calendar.put(meeting("recent", T0 + 2 * DAY + HOUR))
    await t.settle(T0)
    expect(keys((await t.tick(T0 + 3 * DAY)).events)).toEqual([`${OWNER}/recent:started:${T0 + 2 * DAY + HOUR}`, `${OWNER}/recent:ended:${T0 + 2 * DAY + 2 * HOUR}`])
  })

  test("1ページに入らない数の開始を、次の tick で続け、全部を1回ずつ作る", async () => {
    const t = setup()
    const start = T0 + 2 * MINUTE
    for (let i = 0; i < 150; i++) t.calendar.put(meeting(`m${i}`, start))
    const { at } = await t.settle(T0)
    const { events, ticks } = await t.settle(at + 5 * MINUTE)
    expect(ticks).toBe(2)
    expect(new Set(keys(events)).size).toBe(150)
    expect(events).toHaveLength(150)
  })

  test("同じ poll で変更と開始が届いたら、行には同期で受けた新しい版を残す", async () => {
    const t = setup()
    const start = T0 + 2 * MINUTE
    t.calendar.put(meeting("a", start))
    await t.settle(T0)
    t.google.answer = ({ query }) => {
      if (query.get("singleEvents") !== "true") return null
      const seen = t.calendar.list(query)
      t.calendar.put(meeting("a", start, { summary: "2つの要求の間に変えた題", updated: iso(T0 + 5 * MINUTE + 1) }))
      return seen
    }
    const { events } = await t.tick(T0 + 5 * MINUTE)
    expect(events).toMatchObject([
      { type: "gcal.event.updated", before: { summary: "予定 a" }, after: { summary: "2つの要求の間に変えた題" } },
      { type: "gcal.event.started", payload: { summary: "予定 a" } },
    ])
    expect(t.resources().get(`gcal:${OWNER}/a`)!.title).toBe("2つの要求の間に変えた題")
  })

  test("差分を読み切れない間は窓を進めず、後で見る回の行を先に書いて、変わる前の値を失わない", async () => {
    const t = setup()
    const start = T0 + 4 * MINUTE
    t.calendar.put(meeting("target", start))
    await t.settle(T0)
    for (let i = 0; i < 100; i++) t.calendar.put(meeting(`bulk${i}`, T0 + 9 * DAY, { updated: iso(T0 + MINUTE) }))
    t.calendar.put(meeting("target", start, { summary: "直前に変えた題", updated: iso(T0 + 2 * MINUTE) }))
    expect(types((await t.tick(T0 + 5 * MINUTE)).events)).not.toContain("gcal.event.started")
    const { events } = await t.settle(T0 + 6 * MINUTE)
    expect(events).toMatchObject([{ type: "gcal.event.updated", before: { summary: "予定 target" }, after: { summary: "直前に変えた題" } }])
    const [started] = (await t.tick(T0 + 11 * MINUTE)).events
    expect(started).toMatchObject({ type: "gcal.event.started", payload: { summary: "直前に変えた題" } })
  })
})

describe("syncToken が使えなくなったとき", () => {
  test("初めての取得、変更、410の取り直しを続けて流し、間の変更を1つずつ作る", async () => {
    const t = setup()
    for (let i = 0; i < 120; i++) t.calendar.put(meeting(`m${i}`, T0 + DAY))
    t.calendar.put(meeting("old", T0 - 300 * DAY))
    const { at } = await t.settle(T0)
    expect(t.events()).toEqual([])

    t.calendar.put(meeting("m1", T0 + DAY, { summary: "410の前", updated: iso(at + MINUTE) }))
    const read = at + 5 * MINUTE
    expect(keys((await t.tick(read)).events)).toEqual([`${OWNER}/m1:${iso(at + MINUTE)}`])

    t.calendar.put(meeting("m2", T0 + DAY, { summary: "間", updated: iso(read + MINUTE) }))
    t.calendar.put(meeting("added", T0 + DAY, { created: iso(read + MINUTE), updated: iso(read + MINUTE) }))
    t.calendar.put({ ...meeting("m3", T0 + DAY, { updated: iso(read + MINUTE) }), status: "cancelled" })
    t.calendar.put({ id: "m4", status: "cancelled" })
    t.calendar.expireTokens()

    const reset = await t.tick(read + 5 * MINUTE)
    expect(reset.sent).toHaveLength(2)
    expect(reset.events).toMatchObject([{ type: "gcal.sync.reset", dedup_key: `${OWNER}:reset:${read}`, resource_id: null, occurred_at: read + 5 * MINUTE, payload: { calendarId: OWNER } }])
    expect(t.job()).toMatchObject({ next_at: read + 5 * MINUTE, last_error: null })

    const { events, at: done } = await t.settle(read + 6 * MINUTE)
    expect(events.map((e) => [e.type, e.resource_id]).sort()).toEqual([
      ["gcal.event.cancelled", `gcal:${OWNER}/m3`],
      ["gcal.event.cancelled", `gcal:${OWNER}/m4`],
      ["gcal.event.created", `gcal:${OWNER}/added`],
      ["gcal.event.updated", `gcal:${OWNER}/m2`],
    ])
    expect(events.find((e) => e.resource_id === `gcal:${OWNER}/m2`)).toMatchObject({ before: { summary: "予定 m2" }, after: { summary: "間" } })
    expect((await t.settle(done + 5 * MINUTE)).events).toEqual([])
    t.calendar.put(meeting("m5", T0 + DAY, { updated: iso(done + 6 * MINUTE) }))
    expect(keys((await t.settle(done + 10 * MINUTE)).events)).toEqual([`${OWNER}/m5:${iso(done + 6 * MINUTE)}`])
  })

  test("取り直しで変わっていない行を書き直さない", async () => {
    const t = setup()
    for (let i = 0; i < 50; i++) t.calendar.put(meeting(`m${i}`, T0 + DAY))
    await t.settle(T0)
    t.calendar.expireTokens()
    await t.settle(T0 + 5 * MINUTE)
    expect(t.db.query("SELECT DISTINCT observed_at FROM resources").all()).toEqual([{ observed_at: T0 }])
  })

  test("続きのページが断られたら、次の間隔まで待って1ページ目から読み直す", async () => {
    const t = setup()
    for (let i = 0; i < 150; i++) t.calendar.put(meeting(`m${i}`, T0 + DAY))
    await t.tick(T0)
    t.google.answer = ({ query }) => (query.has("pageToken") ? googleError(400, "badRequest") : null)
    await t.tick(T0 + MINUTE)
    expect(t.job()).toMatchObject({ next_at: T0 + 6 * MINUTE, last_error: null })
    t.google.answer = null
    expect((await t.settle(T0 + 6 * MINUTE)).ticks).toBe(2)
    expect(t.resources().size).toBe(150)
    expect(t.events()).toEqual([])
  })
})

describe("途中で落ちたとき", () => {
  test("結果を書く前に落ちても、書いた後に同じ位置から読み直しても、同じ変更の Event は1つ", async () => {
    const t = setup()
    const start = T0 + 3 * MINUTE
    t.calendar.put(meeting("a", start))
    t.calendar.put(meeting("b", T0 + DAY))
    await t.settle(T0)
    const { position } = t.job()
    t.calendar.put(meeting("a", start, { summary: "変えた", updated: iso(T0 + MINUTE) }))
    t.calendar.put({ id: "b", status: "cancelled" })

    const broken: Executor = {
      batch: async (statements) => {
        if (statements.some((s) => s.sql.startsWith("INSERT INTO observation_events"))) throw new Error("D1 が落ちている")
        return t.exec.batch(statements)
      },
    }
    expect((await t.tick(T0 + 5 * MINUTE, { exec: broken })).events).toEqual([])
    expect(t.job()).toMatchObject({ position, failures: 1 })

    const expected = [`${OWNER}/a:${iso(T0 + MINUTE)}`, `${OWNER}/b:after:${iso(T0 - 10 * DAY)}`, `${OWNER}/a:started:${start}`]
    expect(keys((await t.tick(T0 + HOUR)).events)).toEqual(expected)
    const rewind = () => t.db.query("UPDATE jobs SET position = ?, next_at = NULL").run(position)
    rewind()
    expect((await t.tick(T0 + HOUR + MINUTE)).events.map((e) => e.type)).toEqual([])

    t.calendar.expireTokens()
    rewind()
    await t.tick(T0 + HOUR + 2 * MINUTE)
    rewind()
    await t.tick(T0 + HOUR + 3 * MINUTE)
    expect(types(t.events()).filter((type) => type === "gcal.sync.reset")).toHaveLength(1)
  })
})

describe("枠", () => {
  test("合わせて100件を超えるページは、捨てて次の tick の先頭で読み直し、どのカレンダーも飛ばさない", async () => {
    const calendars = [OWNER, TEAM, "c3@example.com"]
    const t = setup({ calendars })
    await t.settle(T0)
    for (const [i, count] of [60, 90, 30].entries()) for (let n = 0; n < count; n++) t.google.calendars[calendars[i]].put(meeting(`m${n}`, T0 + DAY, { updated: iso(T0 + MINUTE) }))
    const first = await t.tick(T0 + 5 * MINUTE)
    expect(first.events).toHaveLength(60)
    expect(t.job().next_at).toBe(T0 + 5 * MINUTE)
    const second = await t.tick(T0 + 6 * MINUTE)
    expect(second.sent[0].calendarId).toBe(TEAM)
    expect(second.events).toHaveLength(90)
    await t.settle(T0 + 7 * MINUTE)
    expect(new Set(keys(t.events())).size).toBe(180)
  })

  test("1つのカレンダーの全体が長くても、ほかのカレンダーの変更を待たせない", async () => {
    const t = setup({ calendars: [OWNER, TEAM] })
    for (let i = 0; i < 450; i++) t.calendar.put(meeting(`m${i}`, T0 + DAY))
    await t.tick(T0)
    await t.tick(T0 + MINUTE)
    t.google.calendars[TEAM].put(meeting("x", T0 + DAY, { created: iso(T0 + MINUTE + 1), updated: iso(T0 + MINUTE + 1) }))
    await t.tick(T0 + 2 * MINUTE)
    const { events } = await t.tick(T0 + 3 * MINUTE)
    expect([...types(t.events()), ...types(events)]).toContain("gcal.event.created")
  })

  test("5つのカレンダーの全部を見る poll でも、外への要求は cost の11、D1 は previous の1回", async () => {
    const calendars = Array.from({ length: 5 }, (_, i) => `c${i}@example.com`)
    const t = setup({ calendars })
    const poller = t.poller()
    expect(poller.cost).toEqual({ queries: 1, requests: 11 })
    await t.settle(T0)
    for (const c of calendars) for (let i = 0; i < 20; i++) t.google.calendars[c].put(meeting(`m${i}`, T0 + 2 * MINUTE, { updated: iso(T0 + MINUTE) }))
    let batches = 0
    const counted: Executor = { batch: async (statements) => (batches++, t.exec.batch(statements)) }
    const tokens = t.tokens()
    const { sent, events } = await t.tick(T0 + 5 * MINUTE, { exec: counted })
    expect(sent.length + t.tokens() - tokens).toBe(11)
    // jobs を読む、取る、previous、結果を書く
    expect(batches).toBe(4)
    expect(events).toHaveLength(200)
    expect(t.job().last_error).toBeNull()
  })

  test("応答が遅ければ、持ち時間のうちに結果を書けるよう、残りのカレンダーを次の tick に回す", async () => {
    const t = setup({ calendars: [OWNER, TEAM] })
    setSystemTime(new Date(T0))
    t.google.answer = () => (setSystemTime(new Date(Date.now() + READ_FOR_MS + 1)), null)
    expect((await t.tick(T0)).sent.map((s) => s.calendarId)).toEqual([OWNER])
    expect((await t.tick(T0 + MINUTE)).sent.map((s) => s.calendarId)).toEqual([TEAM])
  })

  test("要る項目だけを頼み、説明は頼まない。最初と差分で、syncToken のほかの引数が同じ", async () => {
    const t = setup()
    await t.settle(T0)
    const { sent } = await t.tick(T0 + 5 * MINUTE)
    const [window, sync] = sent.map((s) => Object.fromEntries(s.query))
    const { syncToken, ...same } = sync
    expect(syncToken).toBe("sync:0")
    expect(same).toEqual(Object.fromEntries(t.google.sent[0].query))
    expect(same).toMatchObject({ showDeleted: "true", singleEvents: "false", maxResults: "100" })
    expect(same.fields).not.toContain("description")
    expect(window).toMatchObject({ singleEvents: "true", timeMin: iso(T0), timeMax: iso(T0 + 5 * MINUTE) })
    expect((await t.tick(T0 + 10 * MINUTE)).sent[0].query.get("timeMin")).toBe(iso(T0 + 5 * MINUTE - 1000))
    expect(new Set(t.google.sent.map((s) => s.authorization))).toEqual(new Set([`Bearer ${TOKEN}`]))
  })
})

describe("断られたとき", () => {
  const usage = (status: number, reason: string) => () => googleError(status, reason, "usageLimits")

  test.each([
    ["403 rateLimitExceeded", usage(403, "rateLimitExceeded"), GCAL_LIMITED_MS],
    ["403 userRateLimitExceeded", usage(403, "userRateLimitExceeded"), GCAL_LIMITED_MS],
    ["429", usage(429, "rateLimitExceeded"), GCAL_LIMITED_MS],
    ["403 quotaExceeded", usage(403, "quotaExceeded"), GCAL_QUOTA_LIMITED_MS],
    ["429 と Retry-After", () => new Response("{}", { status: 429, headers: { "retry-after": "7200" } }), 2 * HOUR],
  ])("%s は、時刻まで待ち、失敗に数えない", async (_, answer, wait) => {
    const t = setup()
    t.google.answer = answer
    await t.tick(T0)
    expect(t.job()).toMatchObject({ next_at: T0 + wait, failures: 0, stopped_reason: null })
  })

  test.each([
    ["404", () => googleError(404, "notFound"), "config"],
    ["403 insufficientPermissions", () => googleError(403, "insufficientPermissions"), "auth"],
  ])("%s は、設定か認証の値を直すまで止める", async (_, answer, reason) => {
    const t = setup()
    t.google.answer = answer
    await t.tick(T0)
    expect(t.job()).toMatchObject({ next_at: null, stopped_reason: reason })
  })

  test.each([
    ["401", () => googleError(401, "authError")],
    ["403 accessNotConfigured", () => googleError(403, "accessNotConfigured", "usageLimits")],
    ["最初の要求の400", () => googleError(400, "badRequest")],
    ["503", () => new Response("<html>", { status: 503 })],
    ["転送", () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com/" } })],
    ["JSON でない200", () => new Response("<html>秘密の題</html>")],
    ["次の token の無い200", () => Response.json({ items: [] })],
    ["100件を超える200", () => Response.json({ items: Array.from({ length: 101 }, (_, i) => ({ id: `${i}` })), nextPageToken: "p" })],
    ["空き時間だけの権限", () => Response.json({ accessRole: "freeBusyReader", items: [{ id: "a" }], nextSyncToken: "s" })],
  ])("%s は、止めずに間隔を伸ばす", async (_, answer) => {
    const t = setup()
    t.google.answer = answer
    await t.tick(T0)
    expect(t.job()).toMatchObject({ next_at: T0 + 10 * MINUTE, failures: 1, stopped_reason: null, position: null })
    expect(t.job().last_error).toContain("calendars[0]")
    expect([t.events().length, t.resources().size]).toEqual([0, 0])
  })

  test("トークン、アドレス、予定の中身、応答の本文が、エラーの文と position に入らない", async () => {
    const secrets = [TOKEN, "秘密の題", "guest@example.com", "syncToken", "sync:"]
    const texts: string[] = []
    const answers: ((url: string) => Response)[] = [
      (url) => {
        throw new TypeError(`Unable to connect to ${url}`)
      },
      () => {
        throw new PollError("limited", "秘密の題")
      },
      () => new Response("秘密の題", { status: 500 }),
      () => new Response("{秘密の題"),
      () => googleError(403, "秘密の題 guest@example.com", "calendar", "秘密の題"),
      () => googleError(404, "notFound", "global", "秘密の題"),
      () => googleError(429, "rateLimitExceeded", "usageLimits", "秘密の題"),
    ]
    for (const answer of answers) {
      const t = setup()
      t.calendar.put(meeting("a", T0 + DAY, { summary: "秘密の題", attendees: [{ email: "guest@example.com" }] }))
      await t.settle(T0)
      for (const secret of ["秘密の題", "guest@example.com", TOKEN]) expect(t.job().position).not.toContain(secret)
      t.google.answer = ({ query }) => answer(`https://www.googleapis.com/?${query}`)
      await t.tick(T0 + 5 * MINUTE)
      texts.push(t.job().last_error!)
    }
    expect(texts).toHaveLength(answers.length)
    for (const text of texts) {
      expect(text).toContain("Google カレンダー")
      for (const secret of [...secrets, OWNER]) expect(text).not.toContain(secret)
    }
  })

  test("読めない position からは、初めてとして読み直さない", async () => {
    const t = setup()
    await t.settle(T0)
    for (const broken of ["{", "{}", '{"calendars":{"owner@example.com":{}}}']) {
      t.db.query("UPDATE jobs SET position = ?, next_at = NULL, failures = 0").run(broken)
      expect((await t.tick(T0 + HOUR)).sent).toEqual([])
      expect(t.job()).toMatchObject({ position: broken, last_error: "gcal の前回の位置が読めない" })
    }
  })
})

describe("残す項目", () => {
  const full = (start: number): Raw =>
    meeting("full", start, {
      updated: iso(T0 + MINUTE),
      description: "秘密の説明",
      location: "会議室\nA",
      organizer: { email: "host@example.com", displayName: "主催者の名前" },
      attendees: [{ email: OWNER, self: true, responseStatus: "tentative", comment: "秘密の一言" }, ...Array.from({ length: 80 }, (_, i) => ({ email: `guest${i}@example.com`, displayName: "参加者の名前", responseStatus: "accepted" }))],
      hangoutLink: "https://meet.example.com/aaa-bbbb-ccc",
      conferenceData: { conferenceId: "aaa-bbbb-ccc", entryPoints: [{ uri: "https://meet.example.com/aaa-bbbb-ccc", passcode: "秘密の番号" }] },
      attachments: [{ fileId: "f1", title: "資料", mimeType: "application/pdf", fileUrl: "https://files.example.com/f1" }],
    })

  async function observed() {
    const t = setup()
    await t.settle(T0)
    t.calendar.put(full(T0 + 2 * MINUTE))
    const { events } = await t.tick(T0 + 5 * MINUTE)
    return { t, events }
  }

  test("payload の項目と境界の決まりが、過不足なく合う", async () => {
    const { events } = await observed()
    const ruled = (root: string) => [...new Set(gcalRules.filter((r) => r.path.startsWith(`${root}.`)).map((r) => r.path.slice(root.length + 1).split(".")[0]))].sort()
    expect(types(events)).toEqual(["gcal.event.updated", "gcal.event.started"])
    for (const { payload } of events) expect(Object.keys(payload).sort()).toEqual(ruled("event.payload"))
    expect(Object.keys(events[0].after!).sort()).toEqual(ruled("event.after"))
    expect(ruled("event.before")).toEqual(ruled("event.after"))
    expect(Object.keys((events[0].payload.attachments as { [key: string]: Json }[])[0]).sort()).toEqual(["fileId", "mimeType", "title"])
    expect(events[0].payload).toMatchObject({ location: "会議室 A", organizer: "host@example.com", selfResponse: "tentative", attendeeCount: 81, hasConference: true, conferenceId: "aaa-bbbb-ccc", allDay: false })
    expect(events[0].payload.attendees).toHaveLength(50)
    expect((events[0].payload.attendees as Json[])[0]).toEqual({ email: OWNER, response: "tentative" })
  })

  test("説明、名前、一言、会議の番号を、どの表にも残さない。参加者と場所と会議の URL は、Resource に残さない", async () => {
    const { t } = await observed()
    const dump = (table: string) => JSON.stringify(t.db.query(`SELECT * FROM ${table}`).all())
    for (const text of ["秘密の説明", "主催者の名前", "参加者の名前", "秘密の一言", "秘密の番号", "files.example.com"]) for (const table of ["observation_events", "resources", "jobs", "resource_relations"]) expect(dump(table)).not.toContain(text)
    for (const text of ["guest0@example.com", "host@example.com", "会議室", "meet.example.com", "資料"]) expect(dump("resources")).not.toContain(text)
  })

  test("項目の欠けた予定、知らない形の値、ほかの人のカレンダーの予定が混ざっても落ちない", async () => {
    const t = setup()
    await t.settle(T0)
    const odd: Raw[] = [
      { id: "only-id" },
      { id: "busy", status: "confirmed", visibility: "private", updated: iso(T0 + MINUTE), start: timed(T0 + 2 * MINUTE), end: timed(T0 + HOUR) },
      { id: "others", status: "tentative", updated: iso(T0 + MINUTE), organizer: { id: "x", self: false }, attendees: [{ displayName: "アドレスの無い人" }], start: timed(T0 + DAY), end: timed(T0 + DAY) },
      { id: "no-offset", status: "confirmed", updated: iso(T0 + MINUTE), start: { dateTime: "2026-12-17T10:02:00", timeZone: "Asia/Tokyo" }, end: { dateTime: "壊れた値" } },
      { id: "wrong", status: 1, summary: ["x"], updated: 5, start: "x", end: null, attendees: "x", attachments: [null, 1], conferenceData: 3, recurrence: "x", htmlLink: "javascript:alert(1)" },
      { id: "long", status: "confirmed", updated: iso(T0 + MINUTE), summary: `\u0000${"長".repeat(5_000)}\ud83d`, start: timed(T0 + DAY), end: timed(T0 + DAY) },
    ]
    for (const raw of odd) t.calendar.put(raw)
    const { events } = await t.tick(T0 + 5 * MINUTE)
    expect(t.job().last_error).toBeNull()
    expect(events.map((e) => e.payload.eventId)).toEqual([...odd.map((r) => r.id), "busy"])
    expect(t.resources().get(`gcal:${OWNER}/wrong`)).toMatchObject({ title: null, url: null, state: null })
    expect(t.resources().get(`gcal:${OWNER}/no-offset`)!.data).toMatchObject({ start: null, end: null })
    expect(t.resources().get(`gcal:${OWNER}/long`)!.title).toHaveLength(999)
    for (const raw of odd) t.calendar.resend(raw.id)
    expect((await t.tick(T0 + 10 * MINUTE)).events).toEqual([])
  })
})
