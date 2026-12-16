import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { exposeScope, type FieldRule } from "../../src/core/boundary"
import type { Scope } from "../../src/core/hooks/types"
import { resourceId } from "../../src/core/ids"
import { ingest } from "../../src/core/intake"
import { runPollers, type Poller } from "../../src/core/poll"
import type { Executor, Json } from "../../src/core/types"
import { boundaryOf, chatRules, trackerRules } from "../fixtures/example-source/boundary"
import { CHAT_SIGNATURE_HEADER, CHAT_TIMESTAMP_HEADER, chatAdapter, type ChatCredential, type ChatMessage, type ChatSource } from "../fixtures/example-source/chat"
import { TRACKER_COST, TRACKER_ORIGIN, TRACKER_PAGE_SIZE, trackerPoller, type Ticket, type TrackerCredential, type TrackerSource } from "../fixtures/example-source/tracker"
import { migratedExecutor } from "../helpers/sqlite"

// docs/design/phase-4-sources.md の13章。見本が src/core/ を変えずに、Event、Resource、関連を書けることを見る
const root = join(import.meta.dir, "../..")
const FIXTURE_DIR = join(root, "test/fixtures/example-source")
const CORE_DIR = join(root, "src/core")

const MINUTE = 60_000
const T0 = Date.parse("2026-12-17T01:00:00Z")
const TOKEN = "tracker-token-example"
const SIGNING_SECRET = "chat-signing-secret-example"

const TRACKER: TrackerSource = { id: "tracker", kind: "tracker", credential: "default", retentionDays: 90, expose: [], everyMinutes: 15, project: "acme" }
const CHAT: ChatSource = { id: "chat", kind: "chat", credential: "default", retentionDays: 90, expose: [], workspace: "acme" }

type Sent = { url: URL; authorization: string | null; redirect: RequestRedirect | undefined }

/** 偽の課題管理。updated_since 以後に変わった課題を、時刻の古い順に limit 件ずつ返す */
class FakeTracker {
  tickets = new Map<string, Ticket>()
  sent: Sent[] = []
  /** 入れると、どの要求にもこの応答を返す */
  reply: { status: number; headers?: Record<string, string> } | null = null

  put(...tickets: Ticket[]) {
    for (const t of tickets) this.tickets.set(t.id, t)
  }

  fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input)
    const authorization = new Headers(init?.headers).get("authorization")
    this.sent.push({ url, authorization, redirect: init?.redirect })
    // 本文に秘密めいた値を入れ、last_error に写らないことを見る
    if (this.reply) return new Response('{"error":"secret-detail-in-body"}', { status: this.reply.status, headers: this.reply.headers })
    if (authorization !== `Bearer ${TOKEN}`) return new Response("", { status: 401 })
    if (url.origin !== TRACKER_ORIGIN || url.pathname !== "/api/projects/acme/tickets") return new Response("", { status: 404 })
    const since = Number(url.searchParams.get("updated_since"))
    const limit = Number(url.searchParams.get("limit"))
    const offset = Number(url.searchParams.get("cursor") ?? "0")
    const listed = [...this.tickets.values()].filter((t) => t.updatedAt >= since).sort((a, b) => a.updatedAt - b.updatedAt || (a.id < b.id ? -1 : 1))
    const tickets = listed.slice(offset, offset + limit)
    return Response.json({ tickets, next: offset + limit < listed.length ? String(offset + limit) : null })
  }
}

const ticket = (n: number, changed: Partial<Ticket> = {}): Ticket => ({ id: `T-${n}`, title: `課題 ${n}`, status: "open", parent: null, updatedAt: T0 - 60 * MINUTE + n, ...changed })

type EventRow = { source: string; type: string; dedup_key: string; resource_id: string | null; actor: string | null; before: string | null; after: string | null; payload: string | null }
type ResourceRow = { id: string; title: string | null; url: string | null; state: string | null; data: string }
type Job = { position: string | null; next_at: number | null; failures: number; last_error: string | null; stopped_reason: string | null }

function setup() {
  const { db, exec } = migratedExecutor()
  const tracker = new FakeTracker()
  const credential: TrackerCredential = { ok: true, value: { token: TOKEN } }
  return {
    db,
    exec,
    tracker,
    credential,
    events: (source: string) => db.query("SELECT source, type, dedup_key, resource_id, actor, before, after, payload FROM observation_events WHERE source = ? ORDER BY id").all(source) as EventRow[],
    resources: (source: string) => db.query("SELECT id, title, url, state, data FROM resources WHERE source = ? ORDER BY id").all(source) as ResourceRow[],
    relations: (fromId: string) => db.query("SELECT origin, to_id, type FROM resource_relations WHERE from_id = ? ORDER BY to_id").all(fromId) as { origin: string; to_id: string; type: string }[],
    job: (name: string) => db.query("SELECT position, next_at, failures, last_error, stopped_reason FROM jobs WHERE name = ?").get(`poll:${name}`) as Job | null,
    /** 1回の tick。送った要求の数を返す */
    async tick(now: number, poller: Poller = trackerPoller(TRACKER, credential)) {
      const before = tracker.sent.length
      await runPollers(exec, [poller], now, tracker.fetch)
      return tracker.sent.length - before
    },
  }
}

describe("Polling の見本（tracker）", () => {
  test("初めては Resource と関連だけを書き、Event を作らない。読み切れない分は more で次の tick に続ける", async () => {
    const t = setup()
    const count = TRACKER_PAGE_SIZE + 10
    t.tracker.put(...Array.from({ length: count }, (_, i) => ticket(i + 1, i === 1 ? { parent: "T-1" } : {})))

    expect(await t.tick(T0)).toBe(1)
    expect(t.resources("tracker")).toHaveLength(TRACKER_PAGE_SIZE)
    expect(t.job("tracker")).toMatchObject({ next_at: T0, last_error: null })

    expect(await t.tick(T0 + MINUTE)).toBe(1)
    expect(t.resources("tracker")).toHaveLength(count)
    expect(t.job("tracker")).toMatchObject({ next_at: T0 + MINUTE + TRACKER.everyMinutes * MINUTE, last_error: null })
    expect(t.events("tracker")).toEqual([])
    expect(t.relations(resourceId("tracker", "T-2"))).toEqual([{ origin: "tracker.parent", to_id: "tracker:T-1", type: "child_of" }])
    expect(t.tracker.sent.every((s) => s.authorization === `Bearer ${TOKEN}` && s.redirect === "manual")).toBe(true)
  })

  test("2回目からは、前の状態と比べて変わった分だけ Event にし、before と after を書く", async () => {
    const t = setup()
    t.tracker.put(ticket(1), ticket(2))
    await t.tick(T0)
    expect(t.events("tracker")).toEqual([])

    const later = T0 + 15 * MINUTE
    t.tracker.put(ticket(1, { status: "closed", updatedAt: later - 1 }), ticket(3, { parent: "T-1", updatedAt: later - 1 }))
    expect(await t.tick(later)).toBeLessThanOrEqual(TRACKER_COST.requests)
    expect(t.job("tracker")).toMatchObject({ failures: 0, last_error: null })
    const made = t.events("tracker").map((e) => ({ type: e.type, key: e.dedup_key, resource: e.resource_id, before: JSON.parse(e.before ?? "null"), after: JSON.parse(e.after ?? "null") }))
    expect(made).toEqual([
      { type: "tracker.ticket.updated", key: `T-1:${later - 1}`, resource: "tracker:T-1", before: { status: "open" }, after: { status: "closed" } },
      { type: "tracker.ticket.created", key: "T-3:created", resource: "tracker:T-3", before: null, after: { status: "open", title: "課題 3" } },
    ])
    expect(t.relations("tracker:T-3")).toEqual([{ origin: "tracker.parent", to_id: "tracker:T-1", type: "child_of" }])

    // 変わっていなければ、同じ時刻の課題をもう1度読んでも何も作らない
    await t.tick(later + 15 * MINUTE)
    expect(t.events("tracker")).toHaveLength(2)
  })

  test("429 は limited で、回数を数えずに Retry-After まで待つ。本文は last_error に入れない", async () => {
    const t = setup()
    t.tracker.put(ticket(1))
    await t.tick(T0)
    t.tracker.reply = { status: 429, headers: { "retry-after": "1200" } }
    const later = T0 + 15 * MINUTE
    await t.tick(later)
    const job = t.job("tracker")!
    expect(job).toMatchObject({ next_at: later + 20 * MINUTE, failures: 0, stopped_reason: null })
    expect(job.last_error).toContain("429")
    expect(job.last_error).not.toContain("secret-detail")
  })

  test("401 は auth で止め、source.stopped を書く。registry が付ける指紋が変われば、次の tick で戻る", async () => {
    const t = setup()
    t.tracker.put(ticket(1))
    await t.tick(T0)
    t.tracker.reply = { status: 401 }
    const later = T0 + 15 * MINUTE
    const poller = { ...trackerPoller(TRACKER, t.credential), fingerprint: "before" }
    await t.tick(later, poller)
    expect(t.job("tracker")).toMatchObject({ next_at: null, stopped_reason: "auth", failures: 0 })
    expect(t.events("source").map((e) => [e.type, e.dedup_key])).toEqual([["source.stopped", `tracker:${later}`]])

    t.tracker.reply = null
    expect(await t.tick(later + MINUTE, poller)).toBe(0)
    expect(await t.tick(later + MINUTE, { ...poller, fingerprint: "after" })).toBe(1)
    expect(t.job("tracker")).toMatchObject({ stopped_reason: null, last_error: null })
  })

  test("認証の値が無ければ config で止め、外へ要求を送らない。404 は止めずに間隔を伸ばす", async () => {
    const t = setup()
    expect(await t.tick(T0, trackerPoller(TRACKER, { ok: false, error: "SOURCE_TRACKER に default が無い" }))).toBe(0)
    expect(t.job("tracker")).toMatchObject({ stopped_reason: "config", last_error: "SOURCE_TRACKER に default が無い" })

    const u = setup()
    await u.tick(T0, trackerPoller({ ...TRACKER, project: "missing" }, u.credential))
    expect(u.job("tracker")).toMatchObject({ stopped_reason: null, failures: 1 })
    expect(u.job("tracker")!.last_error).toContain("404")
  })
})

function signed(message: ChatMessage | string, at: number, secret = SIGNING_SECRET): Promise<{ headers: Headers; body: string }> {
  const body = typeof message === "string" ? message : JSON.stringify(message)
  const timestamp = String(Math.floor(at / 1000))
  const encoder = new TextEncoder()
  return crypto.subtle
    .importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
    .then((key) => crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${body}`)))
    .then((mac) => ({
      body,
      headers: new Headers({ [CHAT_TIMESTAMP_HEADER]: timestamp, [CHAT_SIGNATURE_HEADER]: `v1=${Buffer.from(mac).toString("hex")}` }),
    }))
}

const trackerUrl = /^https:\/\/tracker\.example\.com\/acme\/tickets\/(T-\d+)$/
const shared = {
  resourceIdFromUrl: (url: string) => {
    const id = trackerUrl.exec(url)?.[1]
    return id === undefined ? null : resourceId("tracker", id)
  },
  now: () => T0,
}
const message = (changed: Partial<ChatMessage> = {}): ChatMessage => ({ id: "m1", channel: "general", author: "u1", text: `見て ${TRACKER_ORIGIN}/acme/tickets/T-1 と https://other.example.com/x`, postedAt: T0 - MINUTE, ...changed })

function counting(exec: Executor): { batches: number; exec: Executor } {
  const counter = { batches: 0, exec }
  counter.exec = { batch: (statements) => (counter.batches++, exec.batch(statements)) }
  return counter
}

describe("Webhook の見本（chat）", () => {
  const adapter = (credential: ChatCredential = { ok: true, value: { signingSecret: SIGNING_SECRET } }) => chatAdapter(CHAT, credential, shared)

  test("署名の合う要求を ingest で積み、本文の URL から別の Source の Resource への関連を書く。送り直しは重複になる", async () => {
    const t = setup()
    const request = await signed(message(), T0)
    expect(await ingest(adapter(), request, undefined, t.exec, T0)).toEqual({ status: 200, body: { ok: true, stored: true } })
    expect(t.events("chat").map((e) => [e.type, e.dedup_key, e.resource_id, e.actor])).toEqual([["chat.message.posted", "general/m1:posted", "chat:general/m1", "u1"]])
    expect(t.resources("chat").map((r) => [r.id, r.state])).toEqual([["chat:general/m1", "posted"]])
    expect(t.relations("chat:general/m1")).toEqual([{ origin: "chat.links", to_id: "tracker:T-1", type: "mentions" }])

    expect(await ingest(adapter(), await signed(message(), T0), undefined, t.exec, T0 + 1)).toEqual({ status: 200, body: { ok: true, stored: false, reason: "duplicate" } })
  })

  test.each([
    ["別の secret の署名", async () => signed(message(), T0, "other-secret"), 401],
    ["署名の後に書き換えた本文", async () => ({ ...(await signed(message(), T0)), body: JSON.stringify(message({ text: "書き換え" })) }), 401],
    ["署名の header が無い", async () => ({ headers: new Headers({ [CHAT_TIMESTAMP_HEADER]: String(Math.floor(T0 / 1000)) }), body: JSON.stringify(message()) }), 401],
    ["10分前の署名", async () => signed(message(), T0 - 10 * MINUTE), 401],
    ["署名は合うが形の違う本文", async () => signed("[1,2]", T0), 400],
  ])("%s は断り、D1 を1回も呼ばない", async (_, build, status) => {
    const t = setup()
    const counted = counting(t.exec)
    const reply = await ingest(adapter(), await build(), undefined, counted.exec, T0)
    expect(reply.status).toBe(status)
    expect(counted.batches).toBe(0)
    expect(t.events("chat")).toEqual([])
  })

  test("認証の値が無ければ 503 で断る", async () => {
    const t = setup()
    const counted = counting(t.exec)
    const reply = await ingest(adapter({ ok: false, error: "SOURCE_CHAT に default が無い" }), await signed(message(), T0), undefined, counted.exec, T0)
    expect(reply.status).toBe(503)
    expect(counted.batches).toBe(0)
  })
})

// test/sources/kinds.test.ts の検査と同じ。中身を持つ値の path だけを書く
const HOLDS_CONTENT = /^(event\.actor|resource\.(title|url)|(event\.(before|after|payload)|resource\.(data|detail))\.[^.\s]+(\.[^.\s]+)*)$/

function writtenPaths(events: EventRow[], resources: ResourceRow[]): string[] {
  const paths = new Set<string>()
  const add = (prefix: string, value: string | null) => value !== null && Object.keys(JSON.parse(value)).forEach((k) => paths.add(`${prefix}.${k}`))
  for (const e of events) {
    if (e.actor !== null) paths.add("event.actor")
    add("event.before", e.before)
    add("event.after", e.after)
    add("event.payload", e.payload)
  }
  for (const r of resources) {
    if (r.title !== null) paths.add("resource.title")
    if (r.url !== null) paths.add("resource.url")
    add("resource.data", r.data)
  }
  return [...paths].sort()
}

/** 見本の2つの種類で、変化と投稿を1回ずつ積んだ D1 */
async function observed() {
  const t = setup()
  t.tracker.put(ticket(1), ticket(2, { parent: "T-1" }))
  await t.tick(T0)
  t.tracker.put(ticket(1, { status: "closed", title: "題を変えた", updatedAt: T0 + MINUTE }), ticket(3))
  await t.tick(T0 + 15 * MINUTE)
  await ingest(chatAdapter(CHAT, { ok: true, value: { signingSecret: SIGNING_SECRET } }, shared), await signed(message(), T0), undefined, t.exec, T0)
  return t
}

function scopeOf(db: Database, source: string): Scope {
  const event = db.query("SELECT id, source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload FROM observation_events WHERE source = ? ORDER BY id LIMIT 1").get(source) as Record<string, Json>
  const resource = db.query("SELECT id, source, type, external_id, title, url, state, data FROM resources WHERE id = ?").get(event.resource_id as string) as Record<string, Json>
  const parse = (v: Json) => (v === null ? null : (JSON.parse(v as string) as Json))
  return {
    event: { id: event.id, source, type: event.type, deduplicationKey: event.dedup_key, resourceId: event.resource_id, actor: event.actor, before: parse(event.before), after: parse(event.after), payload: parse(event.payload) },
    resource: { id: resource.id, source, type: resource.type, externalId: resource.external_id, title: resource.title, url: resource.url, state: resource.state, data: parse(resource.data) },
    hook: { id: "h_example00000", name: "example" },
    execution: { id: "x_example" },
  }
}

describe("見本の境界の決まり", () => {
  test.each([
    ["tracker", trackerRules],
    ["chat", chatRules],
  ] as [string, readonly FieldRule[]][])("%s の決まりは、書いた値の path を全部1回ずつ持ち、未信頼の値を既定で出さない", async (source, rules) => {
    const t = await observed()
    const paths = rules.map((r) => r.path)
    expect(paths.filter((p) => !HOLDS_CONTENT.test(p))).toEqual([])
    expect(new Set(paths).size).toBe(paths.length)
    expect(rules.filter((r) => r.exposed && r.untrusted)).toEqual([])
    expect(writtenPaths(t.events(source), t.resources(source))).toEqual([...paths].sort())
  })

  test("本文は既定で出さず、設定の expose に書けば未信頼の印を付けて出す", async () => {
    const t = await observed()
    const scope = scopeOf(t.db, "chat")

    const hidden = exposeScope(scope, { chat: boundaryOf(chatRules, []) })
    expect(hidden.scope.event.payload).toEqual({ id: "m1", channel: "general", author: "u1" })
    expect(hidden.scope.resource!.data).toBeUndefined()
    expect(hidden.untrusted).toEqual([])

    const shown = exposeScope(scope, { chat: boundaryOf(chatRules, ["event.payload.text"]) })
    expect((shown.scope.event.payload as { text: string }).text).toContain("T-1")
    expect(shown.untrusted).toEqual(["event.payload.text"])
  })

  test("課題の題は既定で出さず、状態は出す", async () => {
    const t = await observed()
    const updated = t.events("tracker").find((e) => e.type === "tracker.ticket.updated")!
    const scope = { ...scopeOf(t.db, "tracker"), event: { ...scopeOf(t.db, "tracker").event, before: JSON.parse(updated.before!), after: JSON.parse(updated.after!) } }
    const { scope: out } = exposeScope(scope, { tracker: boundaryOf(trackerRules, []) })
    expect(out.event.before).toEqual({ status: "open" })
    expect(out.event.after).toEqual({ status: "closed" })
    expect(out.resource!.title).toBeUndefined()
  })
})

const DIRECT_FETCH = /(?<![\w.])(?:globalThis\.)?fetch\s*\(/
const IMPORT = /(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s+"([^"]+)"|\bimport\(\s*"([^"]+)"\s*\)/g
const fixtureFiles = () => (readdirSync(FIXTURE_DIR, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts")).map((f) => join(FIXTURE_DIR, f))

/** import の先が見本の中でも src/core/ の中でもないもの */
function foreignImports(file: string, code: string): string[] {
  return [...code.matchAll(IMPORT)].flatMap(([, from, dynamic]) => {
    const specifier = from ?? dynamic
    if (!specifier.startsWith(".")) return [`${relative(root, file)}: ${specifier}`]
    const target = resolve(dirname(file), specifier)
    const inside = [FIXTURE_DIR, CORE_DIR].some((dir) => !relative(dir, target).startsWith(".."))
    return inside ? [] : [`${relative(root, file)}: ${specifier}`]
  })
}

describe("見本のファイル", () => {
  test("src/core/ と見本の中だけを import する。src/sources/ を読まずに Source を足せることの証拠になる", () => {
    const files = fixtureFiles()
    expect(files.length).toBeGreaterThanOrEqual(3)
    expect(files.flatMap((f) => foreignImports(f, readFileSync(f, "utf8")))).toEqual([])
    const sample = join(FIXTURE_DIR, "x.ts")
    expect(foreignImports(sample, 'import { KINDS } from "../../../src/sources/kinds"')).toEqual(["test/fixtures/example-source/x.ts: ../../../src/sources/kinds"])
    expect(foreignImports(sample, 'import type { Credential } from "../../../src/sources/credentials"')).toHaveLength(1)
    expect(foreignImports(sample, 'import { z } from "zod"')).toHaveLength(1)
    expect(foreignImports(sample, 'import { PollError } from "../../../src/core/poll"\nimport { x } from "./tracker"')).toEqual([])
  })

  test("外への要求は ctx.fetch だけで送る", () => {
    expect(fixtureFiles().filter((f) => DIRECT_FETCH.test(readFileSync(f, "utf8")))).toEqual([])
  })
})
