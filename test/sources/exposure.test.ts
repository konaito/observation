import type { Database } from "bun:sqlite"
import { beforeAll, expect, test } from "bun:test"
import type { FieldRule } from "../../src/core/boundary"
import { tryHook } from "../../src/core/hooks/try"
import type { HookDefinition } from "../../src/core/hooks/types"
import { runPollers, type Poller } from "../../src/core/poll"
import type { Executor, Json } from "../../src/core/types"
import { hookDeps } from "../../src/server/hook-env"
import { gcalPoller } from "../../src/sources/gcal/adapter"
import { gmailPoller } from "../../src/sources/gmail/adapter"
import { KINDS } from "../../src/sources/kinds"
import { meetingPoller } from "../../src/sources/meeting/adapter"
import { readers } from "../../src/sources/registry"
import { migratedExecutor } from "../helpers/sqlite"
import { FakeCalendar, FakeGoogle, timed, type Raw } from "./gcal/fake-calendar"
import { accessToken, DAY, FakeGmail, HOUR, MINUTE, T0 } from "./gmail/fake"

// Adapter が書いた Event と Resource を D1 から読み、Hook が送る要求に何が入るかを見る
const OWNER = "owner@example.com"
const base = { credential: "default", retentionDays: 90 }
const SOURCES = {
  gmail: { ...base, id: "gmail", kind: "gmail" as const, everyMinutes: 5, labels: ["INBOX"] },
  meeting: { ...base, id: "meeting", kind: "meeting" as const, everyMinutes: 10, senders: ["notes@vendor.example"] },
  gcal: { ...base, id: "gcal", kind: "gcal" as const, everyMinutes: 5, calendars: [OWNER] },
}
type SourceId = keyof typeof SOURCES
const IDS = Object.keys(SOURCES) as SourceId[]

/** 既定では、要求のどこにも出てはいけない文。件名、題、人のアドレスと名前、本文、場所、会議と添付のリンク */
const PRIVATE = ["ひみつ", "vendor.example", "Alice", "meet.example.com", "conf-secret", "file-secret"]

let db: Database
let exec: Executor
let events: { id: number; source: SourceId; type: string }[]

beforeAll(async () => {
  ;({ db, exec } = migratedExecutor())
  const gmail = new FakeGmail()
  const calendar = new FakeCalendar()
  const google = new FakeGoogle({ [OWNER]: calendar })
  const fetch = (input: string, init?: RequestInit) => (input.includes("/calendar/") ? google.fetch(input, init) : gmail.fetch(input, init))
  const pollers: Poller[] = [
    gmailPoller({ ...SOURCES.gmail, expose: [] }, { accessToken }),
    meetingPoller({ ...SOURCES.meeting, expose: [] }, { accessToken, resourceIdFromUrl: () => null }),
    gcalPoller({ ...SOURCES.gcal, expose: [] }, { accessToken }),
  ]
  let now = T0
  const ticks = async (minutes: number) => {
    for (const end = now + minutes * MINUTE; now < end; now += MINUTE) await runPollers(exec, pollers, (gmail.now = now), fetch)
  }
  await ticks(11)

  const iso = (at: number) => new Date(at).toISOString()
  const meeting = (changed: Partial<Raw>): Raw => ({
    id: "m1",
    status: "confirmed",
    htmlLink: "https://calendar.example.com/event?eid=m1",
    created: iso(now),
    updated: iso(now),
    summary: "ひみつの予定",
    description: "ひみつの説明",
    location: "ひみつの場所",
    organizer: { email: "boss@vendor.example", displayName: "Alice" },
    attendees: [{ email: OWNER, self: true, responseStatus: "accepted" }, { email: "alice@vendor.example", displayName: "Alice", responseStatus: "needsAction" }],
    conferenceData: { conferenceId: "conf-secret" },
    hangoutLink: "https://meet.example.com/conf-secret",
    attachments: [{ fileId: "file-secret", fileUrl: "https://docs.google.com/document/d/file-secret", title: "ひみつの資料", mimeType: "application/vnd.google-apps.document" }],
    start: timed(now + DAY),
    end: timed(now + DAY + HOUR),
    ...changed,
  })
  gmail.deliver({
    at: now,
    from: "Alice <alice@vendor.example>",
    subject: "ひみつの件名",
    headers: [["Cc", "bob@vendor.example"], ["In-Reply-To", "<1@vendor.example>"], ["List-Id", "<list.vendor.example>"]],
    part: { mimeType: "text/plain", body: { data: Buffer.from("ひみつの本文").toString("base64url") } },
  })
  gmail.mails[0].headers = gmail.mails[0].headers.map(([name, value]) => (name === "To" || name === "Message-ID" ? [name, value.replace("example.com", "vendor.example")] : [name, value]))
  gmail.deliver({ at: now, from: "Notes <notes@vendor.example>", subject: "ひみつの定例", part: { mimeType: "text/plain", body: { data: Buffer.from("ひみつの議事録").toString("base64url") } } })
  calendar.put(meeting({}))
  await ticks(15)
  calendar.put(meeting({ updated: iso(now), summary: "ひみつの予定（変えた）" }))
  await ticks(10)
  events = db.query("SELECT id, source, type FROM observation_events WHERE source IN ('gmail', 'meeting', 'gcal') ORDER BY id").all() as typeof events
})

async function requestOf(event: (typeof events)[number], body: Json, expose: string[] = []) {
  const definition: HookDefinition = { name: "example", trigger: { event: event.type }, conditions: [], action: { type: "http", target: "notify", method: "POST", path: "/m", body } }
  const env = { DB: null as unknown as D1Database, HOOK_TARGETS: '{"notify":{"origin":"https://notify.example.com"}}', SOURCES: JSON.stringify(IDS.map((id) => ({ ...SOURCES[id], expose: id === event.source ? expose : [] }))) }
  const [result] = await tryHook(exec, hookDeps(env, readers), { id: "h_1", definition }, event.id)
  return result
}

const ALWAYS = [...["id", "type", "source", "deduplicationKey", "resourceId", "occurredAt", "receivedAt"].map((n) => `event.${n}`), ...["id", "type", "externalId", "state", "createdAt", "updatedAt"].map((n) => `resource.${n}`)]
const TREES = ["event.before", "event.after", "event.payload", "resource.data"]
/** Event か Resource に値のある path */
const present = async (event: (typeof events)[number], paths: string[]) => {
  const everything = { [event.source]: { rules: [{ path: "**", exposed: true, untrusted: false }], expose: [] } }
  const found: string[] = []
  for (const path of paths) {
    const deps = { ...hookDeps({ DB: null as unknown as D1Database }, readers), boundaries: everything }
    const definition: HookDefinition = { name: "example", trigger: { event: event.type }, conditions: [], action: { type: "http", target: "notify", method: "POST", path: "/m", body: `{{${path}}}` } }
    const [{ request }] = await tryHook(exec, deps, { id: "h_1", definition }, event.id)
    if (request && request.body !== null) found.push(path)
  }
  return found
}
const ruleOf = (event: (typeof events)[number]): readonly FieldRule[] => KINDS[event.source].rules

test("見る Event は、Adapter が書いた受信、議事録、予定の作成と変更", () => {
  expect(events.map((e) => e.type).sort()).toEqual(["gcal.event.created", "gcal.event.updated", "gmail.thread.received", "gmail.thread.received", "meeting.transcript.ready"])
  const stored = JSON.stringify([db.query("SELECT * FROM observation_events").all(), db.query("SELECT * FROM resources").all()])
  for (const text of PRIVATE) expect([text, stored.includes(text)]).toEqual([text, true])
})

test("既定では、題、アドレス、本文を、木ごと差し込んでも出さない", async () => {
  for (const event of events) {
    const values = await present(event, [...ALWAYS, "resource.url"])
    expect(values.length).toBeGreaterThan(10)
    const bodies: Json[] = [Object.fromEntries(values.map((p) => [p, `{{${p}}}`])), ...(await present(event, TREES)).map((tree) => `{{${tree}}}`)]
    const results = await Promise.all(bodies.map((body) => requestOf(event, body)))
    // 中身が全部出さない値の木は、空のまま送らずに失敗になる
    for (const { request, error } of results) if (request === null) expect(error).toContain("の決まりで出さない")
    expect(results.filter(({ request }) => request !== null).length).toBeGreaterThan(1)
    for (const text of PRIVATE) expect([event.type, text, JSON.stringify(results.map((r) => r.request)).includes(text)]).toEqual([event.type, text, false])
    for (const { request } of results) if (request) expect(request).not.toHaveProperty("untrusted")
  }
})

test("出さない項目は、1つずつ差し込むと失敗になり、expose に書くと出る。未信頼の項目にだけ印が付く", async () => {
  const seen = new Set<string>()
  for (const event of events) {
    const hidden = ruleOf(event).filter((r) => !r.exposed)
    for (const rule of hidden) {
      const path = rule.path.replaceAll("*", "0")
      if ((await present(event, [path])).length === 0) continue
      seen.add(`${event.source} ${rule.path}`)
      expect(await requestOf(event, { v: `{{${path}}}` })).toMatchObject({ request: null, error: `${path} は、source ${event.source} の決まりで出さない。出すなら、設定の sources の expose に書く` })

      const { request } = await requestOf(event, { v: `{{${path}}}`, id: "{{event.id}}" }, [rule.path])
      const below = ruleOf(event).some((r) => r.untrusted && r.path.startsWith(`${rule.path}.`))
      expect([rule.path, request?.untrusted]).toEqual([rule.path, rule.untrusted || below ? ["/v"] : undefined])

      const others = hidden.filter((r) => r !== rule && !r.path.startsWith(`${rule.path}.`) && !rule.path.startsWith(`${r.path}.`)).map((r) => r.path.replaceAll("*", "0"))
      for (const other of await present(event, others)) expect([rule.path, other, (await requestOf(event, `{{${other}}}`, [rule.path])).request]).toEqual([rule.path, other, null])
    }
  }
  const all = IDS.flatMap((id) => KINDS[id].rules.filter((r) => !r.exposed).map((r) => `${id} ${r.path}`))
  expect(all.filter((name) => !seen.has(name))).toEqual([])
})

test("expose で出した値は、Adapter が書いたとおりの中身になる", async () => {
  const received = events.find((e) => e.source === "meeting")!
  const { request } = await requestOf(received, { text: "{{event.payload.text}}", whole: "{{event.payload}}", title: "{{resource.title}}" }, ["event.payload.text", "resource.title"])
  expect(request).toMatchObject({ body: { text: "ひみつの議事録", whole: { text: "ひみつの議事録" }, title: "ひみつの定例" }, untrusted: ["/text", "/whole", "/title"] })
  expect((request!.body as { whole: object }).whole).not.toHaveProperty("from")
})

test("実行の結果の Event が Gmail の Resource を指しても、件名は出ない。結果の決まりは、設計の表のとおりに印を付ける", async () => {
  const { id: resourceId } = db.query("SELECT id FROM resources WHERE source = 'gmail' ORDER BY id LIMIT 1").get() as { id: string }
  const add = (source: string, type: string, after: Json, payload: Json) =>
    Number(
      db
        .prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at, after, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(source, type, crypto.randomUUID(), resourceId, T0, T0, JSON.stringify(after), payload === null ? null : JSON.stringify(payload)).lastInsertRowid,
    )
  const result = { hookId: "h_1", runId: "run_1", state: "failed", url: "https://runner.example.com/1", artifactUrls: ["https://runner.example.com/a"], error: "外の文" }
  const asked = { hookId: "h_1", kind: "question", question: "外の文", text: "人の答え", url: "https://runner.example.com/1", artifactUrls: ["https://runner.example.com/a"] }
  const marksOf = async (event: (typeof events)[number], paths: string[]) => {
    const { request, error } = await requestOf(event, Object.fromEntries(paths.map((p) => [p, `{{${p}}}`])))
    expect(error).toBeNull()
    return (request!.untrusted ?? []).map((pointer) => pointer.slice(1))
  }
  for (const payload of [{ message: "外の文" }, ["外の文"], "外の文"] as Json[]) {
    const event = { id: add("execution", "execution.failed", result, payload), source: "execution" as SourceId, type: "execution.failed" }
    expect(await marksOf(event, ["event.payload", "event.after.error", "event.after.url", "event.after.artifactUrls", "event.after.artifactUrls.0", "event.after.runId", "event.after.state", "event.after.hookId", "resource.url", "resource.state"])).toEqual([
      "event.payload",
      "event.after.error",
      "event.after.url",
      "event.after.artifactUrls",
      "event.after.artifactUrls.0",
    ])
    expect(await requestOf(event, "{{resource.title}}")).toMatchObject({ request: null, error: expect.stringContaining("source gmail の決まりで出さない") })
  }
  const event = { id: add("intervention", "intervention.responded", asked, null), source: "intervention" as SourceId, type: "intervention.responded" }
  expect(await marksOf(event, ["event.after.question", "event.after.url", "event.after.artifactUrls", "event.after.text", "event.after.kind", "resource.url"])).toEqual(["event.after.question", "event.after.url", "event.after.artifactUrls"])
  expect(await requestOf(event, "{{resource.title}}")).toMatchObject({ request: null, error: expect.stringContaining("source gmail の決まりで出さない") })
})
