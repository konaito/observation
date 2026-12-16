import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Hono } from "hono"
import { GET } from "../routes/api/sources"
import { POLL_QUERIES_PER_TICK, POLL_REQUESTS_PER_TICK } from "../src/core/poll"
import { createHook } from "../src/core/hooks/store"
import type { HookDefinition } from "../src/core/hooks/types"
import type { Statement } from "../src/core/types"
import { maskMail } from "../src/server/sources-api"
import { tick } from "../src/server/tick"
import { pollFetch, pollers } from "../src/sources/registry"
import { FakeCalendar, FakeGoogle, timed } from "./sources/gcal/fake-calendar"
import { FakeFreee, SECRET as FREEE_SECRET } from "./sources/freee/fake-freee"
import { FakeGmail } from "./sources/gmail/fake"
import { migratedDatabase, sqliteD1, sqliteExecutor } from "./helpers/sqlite"

const MINUTE = 60_000
const T0 = 1_800_000_000_000
const GOOGLE = { clientId: "example-client", clientSecret: "example-secret", refreshToken: "example-refresh" }
const ALL_SOURCES = [
  { id: "gmail", kind: "gmail", credential: "default", labels: ["INBOX"], everyMinutes: 5, retentionDays: 90, expose: [] },
  { id: "gcal", kind: "gcal", credential: "default", calendars: ["owner@example.com"], minutesSource: "meeting", everyMinutes: 5, retentionDays: 90, expose: [] },
  { id: "meeting", kind: "meeting", credential: "default", senders: ["notes@example.com"], subjectIncludes: [], everyMinutes: 10, retentionDays: 90, expose: [] },
  { id: "freee", kind: "freee", credential: "default", companyId: 1, lookbackDays: 180, everyMinutes: 15, retentionDays: 90, expose: [] },
  { id: "slack", kind: "slack", credential: "default", workspace: "example", channels: ["C0123456789"], includeBots: false, retentionDays: 90, expose: [] },
]
const TARGETS = '{"notify":{"origin":"https://notify.example.com"}}'

const spies: { mockRestore: () => void }[] = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

/** 偽の Gmail、Calendar、freee と宛先に、host で振り分ける */
function world({ google = GOOGLE }: { google?: typeof GOOGLE } = {}) {
  const db = migratedDatabase()
  const clock = { now: T0 }
  const gmail = new FakeGmail()
  const calendar = new FakeCalendar()
  const gcal = new FakeGoogle({ "owner@example.com": calendar })
  const freee = new FakeFreee()
  const sent: string[] = []
  const route = async (input: string, init?: RequestInit): Promise<Response> => {
    sent.push(input)
    const { host } = new URL(input)
    if (host === "oauth2.googleapis.com" || host === "gmail.googleapis.com") return gmail.fetch(input, init)
    if (host === "www.googleapis.com") return gcal.fetch(input, init)
    if (host.endsWith("freee.co.jp")) return freee.fetch(input, init)
    return new Response("ok")
  }
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation(route as unknown as typeof fetch),
    spyOn(Date, "now").mockImplementation(() => clock.now),
    spyOn(console, "error").mockImplementation(() => {}),
  )
  const { binding, batches } = sqliteD1(db)
  const env = (over: Record<string, string | undefined> = {}) => ({
    DB: binding,
    SOURCES: JSON.stringify(ALL_SOURCES),
    SOURCE_GOOGLE: JSON.stringify({ default: google }),
    SOURCE_FREEE: JSON.stringify({ default: FREEE_SECRET }),
    ...over,
  })
  const job = (name: string) => db.query("SELECT * FROM jobs WHERE name = ?").get(`poll:${name}`) as Record<string, number | string | null> | null
  const types = () => (db.query("SELECT type FROM observation_events ORDER BY id").all() as { type: string }[]).map((r) => r.type)
  return { db, clock, gmail, calendar, freee, sent, batches, env, job, types }
}

const hasSql = (sql: string) => (statements: Statement[]) => statements.some((s) => s.sql.includes(sql))

describe("sources の Poller", () => {
  test("targets が空でも sources があれば、Polling だけを動かし、Hook の段は動かさない", async () => {
    const { db, batches, env, job, sent } = world()
    await createHook(sqliteExecutor(db), { definition: { name: "x", trigger: { event: "gmail.thread.received" }, conditions: [], action: { type: "http", target: "notify", method: "POST", path: "/m", headers: {}, body: null } } as HookDefinition, enabled: true, createdBy: null }, T0)
    await tick(env(), T0)
    const ran = batches.map((statements) => statements.map((s) => s.sql.split(" ").slice(0, 3).join(" ")))
    expect(batches.filter(hasSql("FROM jobs WHERE name IN (SELECT value FROM json_each(?))")).length).toBe(1)
    for (const stage of ["h.next_run_at <= ?", "SELECT max(id) AS m FROM observation_events", "RETURNING id, hook_id", "FROM jobs WHERE name = ?"]) expect({ stage, ran: batches.some(hasSql(stage)) }).toEqual({ stage, ran: false })
    expect(ran.length).toBeLessThanOrEqual(1 + POLL_QUERIES_PER_TICK)
    expect(job("gmail") ?? job("gcal") ?? job("meeting") ?? job("freee") ?? job("retention")).not.toBeNull()
    expect(sent.every((url) => !url.startsWith("https://notify.example.com"))).toBe(true)
  })

  test("sources の無い導入先の Poller は、前と同じ watch だけで、保持期間の Poller を足さない", async () => {
    const deps = { targets: { notify: { origin: "https://notify.example.com" } }, secrets: {}, fetch: async () => new Response() }
    const WATCHES = JSON.stringify([{ id: "w0", target: "notify", path: "/w0.json", everyMinutes: 5 }])
    for (const SOURCES of [undefined, "", "[]"]) expect((await pollers({ WATCHES, SOURCES }, deps)).map((p) => p.name)).toEqual(["watch:w0"])
    expect((await pollers({ WATCHES, SOURCES: JSON.stringify(ALL_SOURCES) }, deps)).map((p) => p.name)).toEqual(["watch:w0", "gmail", "gcal", "meeting", "freee", "retention"])
  })

  test("Source の Poller には全部 fingerprint が付き、設定か認証の値が変われば変わる", async () => {
    const deps = { targets: {}, secrets: {}, fetch: async () => new Response() }
    const base = { SOURCES: JSON.stringify(ALL_SOURCES), SOURCE_GOOGLE: JSON.stringify({ default: GOOGLE }), SOURCE_FREEE: JSON.stringify({ default: FREEE_SECRET }) }
    const prints = async (env: Record<string, string | undefined>) => Object.fromEntries((await pollers(env, deps)).filter((p) => p.name !== "retention").map((p) => [p.name, p.fingerprint]))
    const before = await prints(base)
    expect(Object.values(before).every((f) => typeof f === "string" && /^[0-9a-f]{16}$/.test(f))).toBe(true)
    expect(await prints(base)).toEqual(before)
    const google = await prints({ ...base, SOURCE_GOOGLE: JSON.stringify({ default: { ...GOOGLE, refreshToken: "another" } }) })
    expect([google.gmail !== before.gmail, google.gcal !== before.gcal, google.meeting !== before.meeting, google.freee === before.freee]).toEqual([true, true, true, true])
    const missing = await prints({ ...base, SOURCE_FREEE: undefined })
    expect([missing.freee !== before.freee, missing.gmail === before.gmail]).toEqual([true, true])
    const moved = await prints({ ...base, SOURCES: JSON.stringify(ALL_SOURCES.map((s) => (s.id === "gmail" ? { ...s, labels: ["INBOX", "Label_1"] } : s))) })
    expect([moved.gmail !== before.gmail, moved.gcal === before.gcal]).toEqual([true, true])
  })

  test("全部の Source の期限が来続けても、1回の tick の D1 は Polling の8回の枠と合わせて50回、外への要求は30回に収まる", async () => {
    const { clock, gmail, calendar, sent, batches, env, job } = world()
    let ran = 0
    for (let i = 0; i < 24; i++) {
      // 毎回、どの Source も変化を持つ
      gmail.deliver({ at: clock.now - 1 })
      calendar.put({ id: `e${i}`, status: "confirmed", summary: "予定", start: timed(clock.now + MINUTE), end: timed(clock.now + 2 * MINUTE), updated: new Date(clock.now).toISOString() })
      const [from, fetched] = [batches.length, sent.length]
      await tick(env({ HOOK_TARGETS: TARGETS }), clock.now)
      const used = batches.length - from
      expect({ i, used: used <= 1 + POLL_QUERIES_PER_TICK + 1, fetched: sent.length - fetched <= POLL_REQUESTS_PER_TICK }).toEqual({ i, used: true, fetched: true })
      ran += used
      clock.now += 5 * MINUTE
    }
    expect(ran).toBeGreaterThan(0)
    for (const name of ["gmail", "gcal", "meeting", "freee", "retention"]) expect({ name, success: job(name)?.last_success_at !== null && job(name) !== null }).toEqual({ name, success: true })
  })

  test("Google の認証が切れても、freee と保持期間の Poller と Hook の送信は動き続ける", async () => {
    const { db, clock, gmail, sent, env, job, types } = world()
    const hook = await createHook(
      sqliteExecutor(db),
      { definition: { name: "知らせる", trigger: { event: "source.stopped" }, conditions: [], action: { type: "http", target: "notify", method: "POST", path: "/stopped", headers: {}, body: { reason: "{{event.after.reason}}" } } } as HookDefinition, enabled: true, createdBy: null },
      T0,
    )
    expect(hook.ok).toBe(true)
    gmail.before = (url) => (url.host === "oauth2.googleapis.com" ? Response.json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, { status: 400 }) : undefined)
    for (let i = 0; i < 12; i++) {
      await tick(env({ HOOK_TARGETS: TARGETS }), clock.now)
      clock.now += 5 * MINUTE
    }
    for (const name of ["gmail", "gcal", "meeting"]) expect(job(name)).toMatchObject({ name: `poll:${name}`, stopped_reason: "auth", next_at: null })
    expect(job("gmail")?.last_error).toContain("SOURCE_GOOGLE を入れ直す")
    for (const name of ["freee", "retention"]) expect({ name, stopped: job(name)?.stopped_reason, success: job(name)?.last_success_at !== null }).toEqual({ name, stopped: null, success: true })
    expect(types().filter((t) => t === "source.stopped").length).toBe(3)
    expect(sent.filter((url) => url === "https://notify.example.com/stopped").length).toBe(3)
  })

  test("DEV_SOURCE_ORIGIN は、DEV_NO_AUTH=1 で loopback の http のときだけ、要求を偽のサービスへ向ける", async () => {
    const seen: string[] = []
    spies.push(spyOn(globalThis, "fetch").mockImplementation((async (input: string) => (seen.push(input), new Response("ok"))) as unknown as typeof fetch))
    const target = "https://oauth2.googleapis.com/token?x=1"
    await pollFetch({})(target)
    await pollFetch({ DEV_SOURCE_ORIGIN: "" })(target)
    await pollFetch({ DEV_NO_AUTH: "1", DEV_SOURCE_ORIGIN: "http://127.0.0.1:5470" })(target)
    await pollFetch({ DEV_NO_AUTH: "1", DEV_SOURCE_ORIGIN: "http://localhost:5470" })("https://api.freee.co.jp/api/1/deals")
    expect(seen).toEqual([target, target, "http://127.0.0.1:5470/oauth2.googleapis.com/token?x=1", "http://localhost:5470/api.freee.co.jp/api/1/deals"])
    for (const DEV_NO_AUTH of [undefined, "", "0", "true"]) expect(() => pollFetch({ DEV_NO_AUTH, DEV_SOURCE_ORIGIN: "http://127.0.0.1:5470" })).toThrow("DEV_SOURCE_ORIGIN")
    for (const origin of ["https://127.0.0.1:5470", "http://127.0.0.1:5470/", "http://example.com:5470", "http://127.0.0.2:5470", "http://127.0.0.1", "http://127.0.0.1:5470@example.com", "x"])
      expect(() => pollFetch({ DEV_NO_AUTH: "1", DEV_SOURCE_ORIGIN: origin })).toThrow("DEV_SOURCE_ORIGIN")
  })

  test("DEV_SOURCE_ORIGIN の形が違えば、tick の Polling の段だけが失敗し、本物のサービスへは送らない", async () => {
    const { db, sent, env } = world()
    await tick(env({ DEV_SOURCE_ORIGIN: "http://127.0.0.1:5470" }), T0)
    expect(sent).toEqual([])
    expect((db.query("SELECT last_error FROM jobs WHERE name = 'tick'").get() as { last_error: string }).last_error).toContain("DEV_SOURCE_ORIGIN")
  })
})

describe("GET /api/sources", () => {
  const read = async (env: Record<string, unknown>) => {
    const app = new Hono()
    app.get("/api/sources", async (c) => (await GET(c as never)) as Response)
    const res = await app.request("http://localhost/api/sources", undefined, env)
    return { status: res.status, text: await res.text() }
  }

  test("止まった Source は理由と直し方が読め、秘密の値、件名、本文、金額、メールアドレスを1つも出さない", async () => {
    const leaky = ["秘密の件名", "secret-sender@example.com", "owner@example.com", "notes@example.com", "98765", "本文の一部", "MARK-IN-ERROR"]
    const google = { clientId: "example-client", clientSecret: "client-secret-MARK", refreshToken: "refresh-token-MARK" }
    const { db, clock, gmail, batches, env } = world({ google })
    const vars = env({ HOOK_TARGETS: TARGETS, WATCHES: JSON.stringify([{ id: "w0", target: "notify", path: "/w0.json", everyMinutes: 5 }]), ACCESS_EVENT_CLIENTS: "event.access=ci" })
    for (let i = 0; i < 10; i++) {
      gmail.deliver({ at: clock.now - 1, subject: "秘密の件名", from: "Sender <secret-sender@example.com>" })
      await tick(vars, clock.now)
      clock.now += 5 * MINUTE
    }
    db.prepare("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, payload) VALUES ('freee', 'freee.deal.unsettled', 'k', ?1, ?1, ?2)").run(clock.now, JSON.stringify({ amount: 98765, text: "本文の一部" }))
    db.prepare("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at) VALUES ('ci', 'ci.done', 'k', ?1, ?1)").run(clock.now - 1)
    gmail.before = (url) =>
      url.host === "oauth2.googleapis.com" ? Response.json({ error: "invalid_grant", error_description: "MARK-IN-ERROR for owner@example.com refresh-token-MARK" }, { status: 400 }) : undefined
    for (let i = 0; i < 6; i++) {
      await tick(vars, clock.now)
      clock.now += 5 * MINUTE
    }

    const from = batches.length
    const { status, text } = await read(vars)
    expect([status, batches.length - from]).toEqual([200, 1])
    for (const secret of [...leaky, google.clientSecret, google.refreshToken, FREEE_SECRET.clientSecret, FREEE_SECRET.refreshToken]) expect({ secret, found: text.includes(secret) }).toEqual({ secret, found: false })

    const body = JSON.parse(text)
    expect(body.sources.map((s: { id: string; method: string }) => `${s.id}:${s.method}`)).toEqual(["gmail:poll", "gcal:poll", "meeting:poll", "freee:poll", "slack:webhook", "github:webhook", "watch:poll", "ci:push", "manual:push"])
    const byId = (id: string) => body.sources.find((s: { id: string }) => s.id === id)
    expect(byId("gmail")).toMatchObject({ kind: "gmail", everyMinutes: 5, scope: { labels: ["INBOX"] }, retentionDays: 90, state: "stopped", stoppedReason: "auth", nextAt: null, lastEventAt: expect.any(String) })
    expect(byId("gmail").lastError).toContain("scripts/google-auth.ts で認可し直し、SOURCE_GOOGLE を入れ直す")
    expect(byId("gcal").scope).toEqual({ calendars: ["o***@example.com"] })
    expect(byId("meeting").scope).toEqual({ senders: ["n***@example.com"], subjectIncludes: [] })
    expect(byId("slack")).toEqual({ id: "slack", kind: "slack", scope: { channels: ["C0123456789"] }, retentionDays: 90, method: "webhook", state: "active", lastEventAt: null })
    expect(byId("freee")).toMatchObject({ scope: { companyId: 1, lookbackDays: 180 }, state: "active", stoppedReason: null, lastEventAt: new Date(clock.now - 30 * MINUTE).toISOString() })
    expect(byId("ci")).toEqual({ id: "ci", kind: "push", method: "push", state: "active", lastEventAt: new Date(clock.now - 30 * MINUTE - 1).toISOString() })
    expect(body.tick.lastAt).toBe(new Date(clock.now - 5 * MINUTE).toISOString())
  })

  test("sources を書かない導入先は、github と manual だけを返し、D1 を1回だけ読む", async () => {
    const db = migratedDatabase()
    const { binding, batches } = sqliteD1(db)
    const { status, text } = await read({ DB: binding })
    expect([status, batches.length]).toEqual([200, 1])
    expect(JSON.parse(text)).toEqual({
      sources: [
        { id: "github", kind: "github", method: "webhook", state: "active", lastEventAt: null },
        { id: "manual", kind: "push", method: "push", state: "active", lastEventAt: null },
      ],
      tick: { lastAt: null },
    })
  })

  test("maskMail は @ を含む値だけを伏せ、ラベルやチャンネルの id はそのまま返す", () => {
    expect(["owner@example.com", "abc123@example.com", "INBOX", "Label_1", "C0123456789", "a@b", "Google の応答（x@example.com）"].map(maskMail)).toEqual([
      "o***@example.com",
      "a***@example.com",
      "INBOX",
      "Label_1",
      "C0123456789",
      "a***@b",
      "Google の応答（x***@example.com）",
    ])
  })
})
