import type { Database } from "bun:sqlite"
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { Hono, type Handler } from "hono"
import { createHook, retryExecution, runHook } from "../../../src/core/hooks/store"
import type { HookDefinition } from "../../../src/core/hooks/types"
import { tryHook } from "../../../src/core/hooks/try"
import { runPollers } from "../../../src/core/poll"
import type { Executor } from "../../../src/core/types"
import { toolCall } from "../../../src/server/mcp/handler"
import { callTool } from "../../../src/server/mcp/tools"
import { hookDeps, type HookEnv } from "../../../src/server/hook-env"
import { tick } from "../../../src/server/tick"
import { backfillCore, LINK_BODIES, linkInsert } from "../../../src/sources/github/backfill-sql"
import { CLEAR_PAYLOADS, PAYLOAD_RETENTION_MIN_DAYS, PAYLOAD_WINDOW, payloadRetentionPoller, PAYLOADS_CLEARED_MAX } from "../../../src/sources/github/payload-retention"
import { githubReader } from "../../../src/sources/github/reader"
import { pollers, readers, type SourceEnv } from "../../../src/sources/registry"
import { screenApp, textsIn } from "../../screen/helpers"
import * as eventApi from "../../../routes/api/events/[id]"
import * as eventScreen from "../../../routes/(screen)/events/[id]"
import * as inboxScreen from "../../../routes/(screen)/inbox/index"
import * as overviewScreen from "../../../routes/(screen)/overview"
import * as settingsScreen from "../../../routes/(screen)/settings"
import { listHooks } from "../../../src/server/hook-api"
import { migratedDatabase, migratedExecutor, sqliteD1, sqliteExecutor } from "../../helpers/sqlite"

// void/db の db は Worker の中でしか作れない。同じ表を持つ bun:sqlite の drizzle に差し替える
let sqlite: Database = migratedDatabase()
const real = await import("void/db")
const current = new Proxy({} as ReturnType<typeof drizzle>, {
  get(_, key) {
    const d = drizzle(sqlite)
    const value = Reflect.get(d, key)
    return typeof value === "function" ? value.bind(d) : value
  },
})
mock.module("void/db", () => ({ ...real, db: current }))
const item = await import("../../../routes/item")

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const NOW = Date.parse("2027-06-01T00:00:00Z")
const DAYS = 90
const OLD = NOW - DAYS * DAY - 1
const EDGE = NOW - DAYS * DAY
const REPO = "example/app"
const BODY = JSON.stringify({ action: "opened", pull_request: { number: 2, body: "Closes #1" }, repository: { full_name: REPO } })

let keys = 0
function addDelivery(db: Database, receivedAt: number, over: { payload?: string | null; id?: string; number?: number; kind?: string; updatedAt?: string } = {}): string {
  const id = over.id ?? `d${++keys}`
  db.prepare(
    "INSERT INTO events (delivery_id, event, action, installation_id, account, repo, number, kind, title, state, actor, item_updated_at, received_at, payload, payload_bytes) " +
      "VALUES (?, 'pull_request', 'opened', 1, 'example', ?, ?, ?, 'title', 'open', 'example', ?, ?, ?, 123)",
  ).run(id, REPO, over.number ?? 2, over.kind ?? "pr", over.updatedAt ?? "2027-01-01T00:00:00Z", receivedAt, over.payload === undefined ? BODY : over.payload)
  return id
}
function addCore(db: Database, deliveryId: string, receivedAt: number): number {
  return Number(
    db
      .prepare("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, after) VALUES ('github', 'github.pr.created', ?, ?, ?, '{\"title\":\"title\"}')")
      .run(deliveryId, receivedAt, receivedAt).lastInsertRowid,
  )
}

const rows = (db: Database) => db.query("SELECT * FROM events ORDER BY id").all() as Record<string, unknown>[]
const kept = (db: Database) => (db.query("SELECT delivery_id FROM events WHERE payload IS NOT NULL ORDER BY id").all() as { delivery_id: string }[]).map((r) => r.delivery_id)
const jobOf = (db: Database) => db.query("SELECT position, next_at, failures, last_error FROM jobs WHERE name = 'poll:payload:github'").get() as Record<string, unknown> | null
const run = (exec: Executor, now: number, days = DAYS) => runPollers(exec, [payloadRetentionPoller(days)], now)

describe("payloadRetentionPoller", () => {
  test("日数を過ぎた行の payload だけを空にし、行と他の列と、期限ちょうどの行は残す", async () => {
    const { db, exec } = migratedExecutor()
    addDelivery(db, OLD, { id: "old" })
    addDelivery(db, EDGE, { id: "edge" })
    addDelivery(db, NOW, { id: "new" })
    addCore(db, "old", OLD)
    const before = rows(db)
    const core = db.query("SELECT * FROM observation_events").all()
    await run(exec, NOW)
    expect(rows(db)).toEqual([{ ...before[0], payload: null }, before[1], before[2]])
    expect(db.query("SELECT * FROM observation_events").all()).toEqual(core)
    expect(jobOf(db)).toEqual({ position: `${OLD}:1`, next_at: NOW + 60 * MINUTE, failures: 0, last_error: null })
  })

  test("1回で読み書きする行に上限があり、残りは次の tick で続ける。追いついた後は消した行も期限内の行も読まない", async () => {
    const { db, exec } = migratedExecutor()
    const total = PAYLOADS_CLEARED_MAX * 2 + 1
    // 同じ時刻の行が上限をまたいでも、id で続きから読む。900KB を超えて最初から null の行でも位置は進む
    for (let i = 0; i < total; i++) addDelivery(db, OLD, { payload: i < 3 ? null : BODY })
    addDelivery(db, NOW, { id: "new" })
    const changed: number[] = []
    const counting: Executor = {
      async batch(statements) {
        const results = await exec.batch(statements)
        if (statements[0].sql === CLEAR_PAYLOADS) changed.push(results[0].changes, results[1].rows.length)
        return results
      },
    }
    let now = NOW
    for (let i = 0; i < 3; i++) {
      await run(counting, now)
      now = Math.max(now + MINUTE, jobOf(db)!.next_at as number)
    }
    await run(counting, now)
    expect(changed).toEqual([PAYLOADS_CLEARED_MAX - 3, PAYLOADS_CLEARED_MAX, PAYLOADS_CLEARED_MAX, PAYLOADS_CLEARED_MAX, 1, 1, 0, 0])
    expect(kept(db)).toEqual(["new"])
    expect(jobOf(db)!.position).toBe(`${OLD}:${total}`)
  })

  test("2本の文は events_received_idx を位置と期限の間だけ引き、表の全部を読まない", () => {
    const { db } = migratedExecutor()
    for (const sql of [CLEAR_PAYLOADS, PAYLOAD_WINDOW]) {
      const plan = (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(0, 0, 0) as { detail: string }[]).map((r) => r.detail).join("\n")
      expect(plan).toMatch(/SEARCH events USING (COVERING )?INDEX events_received_idx \(.*received_at.*received_at<\?\)/)
      expect(plan).not.toMatch(/SCAN events|TEMP B-TREE/)
    }
  })

  test.each([0, 30, 31.5, Number.NaN])("日数が %p なら1行も消さず、jobs に理由を残す", async (days) => {
    const { db, exec } = migratedExecutor()
    addDelivery(db, 0, { id: "old" })
    await run(exec, NOW, days)
    expect(kept(db)).toEqual(["old"])
    expect(jobOf(db)!.last_error).toContain(`${PAYLOAD_RETENTION_MIN_DAYS} 以上`)
  })

  test("最小の日数は、Hook が待てる上限の30日と送る期限の1日の和", () => {
    expect(PAYLOAD_RETENTION_MIN_DAYS).toBe(31)
  })
})

describe("配線", () => {
  const names = async (env: Record<string, string>) => (await pollers(env as SourceEnv, { targets: {}, secrets: {}, fetch })).map((p) => p.name)
  const SOURCES = JSON.stringify([{ id: "mail", kind: "gmail", credential: "default", labels: ["INBOX"], everyMinutes: 5, retentionDays: 90, expose: [] }])

  test("設定が無ければ Poller を足さない", async () => {
    expect(await names({})).toEqual([])
    expect(await names({ GITHUB_PAYLOAD_RETENTION_DAYS: "" })).toEqual([])
    expect(await names({ GITHUB_PAYLOAD_RETENTION_DAYS: "90" })).toEqual(["payload:github"])
    expect(await names({ GITHUB_PAYLOAD_RETENTION_DAYS: "90", SOURCES })).toEqual(["mail", "retention", "payload:github"])
  })

  test("targets も sources も無い導入先でも、設定があれば tick が消す。無ければ D1 を読まない", async () => {
    const db = migratedDatabase()
    addDelivery(db, OLD, { id: "old" })
    const { binding, batches } = sqliteD1(db)
    await tick({ DB: binding }, NOW)
    expect([batches.length, kept(db)]).toEqual([0, ["old"]])
    await tick({ DB: binding, GITHUB_PAYLOAD_RETENTION_DAYS: "90" } as HookEnv & SourceEnv, NOW)
    expect(kept(db)).toEqual([])
  })
})

describe("本文を空にした行を読む場所", () => {
  const spies: { mockRestore: () => void }[] = []
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore()
  })

  async function cleared() {
    sqlite = migratedDatabase()
    const exec = sqliteExecutor(sqlite)
    addDelivery(sqlite, OLD, { id: "old" })
    const eventId = addCore(sqlite, "old", OLD)
    sqlite.run("INSERT INTO items (key, repo, number, kind, title, state, updated_at, last_event, last_received_at) VALUES ('example/app#2', 'example/app', 2, 'pr', 'title', 'open', '2027-01-01T00:00:00Z', 'pull_request', 0)")
    await run(exec, NOW)
    expect(kept(sqlite)).toEqual([])
    return { db: sqlite, exec, eventId }
  }
  const env: HookEnv = { HOOK_TARGETS: '{"notify":{"origin":"https://notify.example.com"}}' } as HookEnv
  const definition = (over: Partial<HookDefinition> = {}): HookDefinition => ({
    name: "example",
    trigger: { event: "github.pr.created" },
    conditions: [],
    action: { type: "http", target: "notify", method: "POST", path: "/m", body: { text: "{{event.payload.pull_request.body}}" } },
    ...over,
  })
  async function addHook(db: Database, over: Partial<HookDefinition> = {}) {
    const created = await createHook(sqliteExecutor(db), { definition: definition(over), enabled: true, createdBy: null }, NOW)
    if (!created.ok) throw new Error(created.error)
    return created.hook
  }

  test("reader.payloads は null を返す", async () => {
    const { exec } = await cleared()
    expect(await githubReader.payloads(exec, ["old"])).toEqual(new Map([["old", null]]))
  })

  test("GET /api/events/:id と /events/:id は、payload を null として返す", async () => {
    const { db, eventId } = await cleared()
    const app = screenApp({ "/api/events/:id": eventApi as never, "/events/:id": eventScreen as never }, { db })
    const api = await app.get(`/api/events/${eventId}`)
    expect(api.status).toBe(200)
    expect(await api.json()).toMatchObject({ event: { id: eventId, payload: null } })
    const page = await app.get(`/events/${eventId}`)
    expect(page.status).toBe(200)
    expect(textsIn(await page.text(), "h2").length).toBeGreaterThan(0)
  })

  test("MCP の get_event は、payload を null として返す", async () => {
    const { db, eventId } = await cleared()
    const result = await callTool(toolCall({ DB: sqliteD1(db).binding } as never, { kind: "agent", id: "agent@example.com", source: null, role: "read" }), "get_event", { id: eventId })
    expect(result).toMatchObject({ ok: true, value: { event: { id: eventId, payload: null } } })
  })

  test("/item の履歴は、そのまま出る", async () => {
    const { db } = await cleared()
    const app = new Hono()
    app.get("/item", item.GET as unknown as Handler)
    const res = await app.request(`/item?repo=${REPO}&number=2`, {}, { DB: sqliteD1(db).binding })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('data-event-id="1"')
  })

  test("Hook の試行と手動の実行は、本文の条件を外れとし、本文を差し込む要求は組み立てずに断る", async () => {
    const { db, exec, eventId } = await cleared()
    const deps = hookDeps(env, readers)
    const hook = await addHook(db, { conditions: [{ path: "event.payload.action", op: "eq", value: "opened" }] })
    const [tried] = await tryHook(exec, deps, hook, eventId)
    expect([tried.evaluation.matched, tried.request]).toEqual([false, null])
    const ran = await runHook(exec, deps, hook.id, eventId)
    expect(ran).toMatchObject({ ok: false, status: 409 })
    expect(db.query("SELECT count(*) AS n FROM executions").get()).toEqual({ n: 0 })
  })

  test("送り直しは保存した要求を使うので、本文を空にした後も通る", async () => {
    const { db, exec, eventId } = await cleared()
    const hook = await addHook(db)
    db.run("INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, request, created_at, updated_at) VALUES ('x', ?, 1, ?, 0, 'failed', 1, 1, 0, 0, '{\"target\":\"notify\"}', 0, 0)", [hook.id, eventId])
    expect(await retryExecution(exec, "x", NOW, hookDeps(env, readers).targets)).toMatchObject({ ok: true, execution: { status: "pending" } })
    expect(db.query("SELECT request FROM executions").get()).toEqual({ request: '{"target":"notify"}' })
  })

  test("最小の日数でも、delayMinutes の上限まで待つ Hook は本文を読んで送る", async () => {
    const db = migratedDatabase()
    const now = Date.now()
    const clock = { now }
    const sent: string[] = []
    spies.push(
      spyOn(Date, "now").mockImplementation(() => clock.now),
      spyOn(globalThis, "fetch").mockImplementation((async (_: string, init: RequestInit) => (sent.push(String(init.body)), new Response("ok"))) as unknown as typeof fetch),
    )
    const hook = await createHook(sqliteExecutor(db), { definition: definition({ trigger: { event: "github.pr.created", delayMinutes: 30 * 24 * 60 } }), enabled: true, createdBy: null }, now)
    expect(hook.ok).toBe(true)
    addDelivery(db, now, { id: "late" })
    addCore(db, "late", now)
    const ran = { ...env, DB: sqliteD1(db).binding, GITHUB_PAYLOAD_RETENTION_DAYS: String(PAYLOAD_RETENTION_MIN_DAYS) } as HookEnv & SourceEnv
    await tick(ran, now)
    clock.now = now + 31 * DAY - MINUTE
    await tick(ran, clock.now)
    expect(sent).toEqual(['{"text":"Closes #1"}'])
    expect(kept(db)).toEqual(["late"])
  })

  test.each<[string, HookDefinition["conditions"], number]>([
    ["本文の値を求める条件", [{ path: "event.payload.action", op: "eq", value: "opened" }], 0],
    ["本文の値が無いことを求める条件", [{ path: "event.payload.action", op: "exists", not: true }], 1],
  ])("tick が保持の日数より長く止まった後の dispatch は、%s の古い Event を送らずに読み進める", async (_, conditions, expired) => {
    const db = migratedDatabase()
    const start = Date.now()
    const clock = { now: start }
    const sent: string[] = []
    spies.push(
      spyOn(Date, "now").mockImplementation(() => clock.now),
      spyOn(globalThis, "fetch").mockImplementation((async (url: string) => (sent.push(url), new Response("ok"))) as unknown as typeof fetch),
    )
    const created = await createHook(sqliteExecutor(db), { definition: definition({ conditions, action: { type: "http", target: "notify", method: "POST", path: "/m", body: { text: "x" } } }), enabled: true, createdBy: null }, start)
    expect(created.ok).toBe(true)
    addDelivery(db, start, { id: "stale" })
    const eventId = addCore(db, "stale", start)
    clock.now = start + (DAYS + 1) * DAY
    await tick({ ...env, DB: sqliteD1(db).binding, GITHUB_PAYLOAD_RETENTION_DAYS: String(DAYS) } as HookEnv & SourceEnv, clock.now)
    expect(kept(db)).toEqual([])
    expect(sent).toEqual([])
    expect(db.query("SELECT status FROM executions").all()).toEqual(Array(expired).fill({ status: "expired" }))
    expect(db.query("SELECT json_extract(after, '$.count') AS count FROM observation_events WHERE type = 'execution.expired'").all()).toEqual(Array(expired).fill({ count: 1 }))
    expect(db.query("SELECT CAST(position AS INTEGER) >= ? AS read FROM jobs WHERE name = 'dispatch'").get(eventId)).toEqual({ read: 1 })
    expect(db.query("SELECT last_error FROM jobs WHERE name = 'tick'").get()).toEqual({ last_error: null })
  })

  test("Poller の jobs の行は、失敗の理由があっても /api/hooks に出て、概要、設定、自分の番の画面は開ける", async () => {
    const db = migratedDatabase()
    await run(sqliteExecutor(db), NOW, 1)
    const api = await listHooks(sqliteExecutor(db))
    expect(api).toMatchObject({ status: 200, body: { polls: [{ name: "payload:github", failures: 1, lastError: expect.stringContaining("31 以上") }] } })
    const app = screenApp({ "/overview": overviewScreen as never, "/settings": settingsScreen as never, "/inbox": inboxScreen as never }, { db, env: { GITHUB_PAYLOAD_RETENTION_DAYS: "1" } })
    for (const path of ["/overview", "/settings", "/inbox"]) expect([path, (await app.get(path)).status]).toEqual([path, 200])
  })

  test("backfill-core は payload を読まないので、空にした行も写る", async () => {
    const results = async (payload: string | null) => {
      const { db, exec } = migratedExecutor()
      addDelivery(db, OLD, { id: "same", payload })
      await backfillCore(async (sql) => (await exec.batch([{ sql, params: [] }]))[0], { apply: true })
      return db.query("SELECT * FROM observation_events").all()
    }
    const without = await results(null)
    expect(without).toHaveLength(1)
    expect(without).toEqual(await results(BODY))
  })

  test("backfill-links は空にした行を読まず、既にある links を消さず、古い本文で参照を戻さない", async () => {
    const { db, exec } = migratedExecutor()
    const linksOf = () => db.query("SELECT pr_number, issue_number FROM links ORDER BY pr_number, issue_number").all()
    db.run("INSERT INTO links (pr_repo, pr_number, issue_repo, issue_number, kind, pr_updated_at) VALUES (?, 2, ?, 9, 'closes', '2027-01-01T00:00:00Z')", [REPO, REPO])
    db.run("INSERT INTO items (key, repo, number, kind, title, state, updated_at, last_event, last_received_at) VALUES ('example/app#2', ?, 2, 'pr', 'title', 'open', '2027-01-02T00:00:00Z', 'pull_request', 0)", [REPO])
    // 新しい版の本文が先に届き、古い版の本文が後から届いた形。空になるのは先に届いた新しい版だけ
    addDelivery(db, OLD, { updatedAt: "2027-01-02T00:00:00Z" })
    addDelivery(db, EDGE, { updatedAt: "2027-01-01T00:00:00Z" })
    await run(exec, NOW)
    const bodies = db.query(LINK_BODIES).all() as { repo: string; number: number; item_updated_at: string }[]
    expect(bodies.map((b) => b.item_updated_at)).toEqual(["2027-01-01T00:00:00Z"])
    for (const p of bodies) db.run(linkInsert(p, { issueRepo: REPO, issueNumber: 1, kind: "closes" }))
    expect(linksOf()).toEqual([{ pr_number: 2, issue_number: 9 }])
  })
})
