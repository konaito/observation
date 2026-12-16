import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { runPollers } from "../../src/core/poll"
import { PURGED_EVENTS_MAX, PURGED_RESOURCES_MAX, purgeExpired, RETENTION_POLLER, retentionPoller } from "../../src/core/retention"
import type { Executor, Statement } from "../../src/core/types"
import { migratedExecutor } from "../helpers/sqlite"

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const NOW = 1_800_000_000_000
const OLD = NOW - 90 * DAY - 1
const RULES = [{ source: "mail", retentionDays: 90 }]
// Phase 2 までの source と、設定の sources に無い source
const OTHERS = ["github", "schedule", "watch", "manual", "hook", "source", "ci", "mail-work"]

let keys = 0
const addEvent = (db: Database, source: string, receivedAt: number, resource: string | null = null) =>
  db.prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at) VALUES (?, 'x.y.z', ?, ?, 0, ?)").run(source, `k${++keys}`, resource, receivedAt)
const addResource = (db: Database, source: string, externalId: string, observedAt: number) =>
  db.prepare("INSERT INTO resources (id, source, type, external_id, data, updated_at, observed_at) VALUES (?, ?, 'thing', ?, '{}', 0, ?)").run(`${source}:${externalId}`, source, externalId, observedAt)
const relate = (db: Database, from: string, to: string) => db.prepare("INSERT INTO resource_relations (from_id, origin, to_id, type) VALUES (?, 'x.y', ?, 'mentions')").run(from, to)

const countOf = (db: Database, table: string, where = "1") => (db.query(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n
const snapshot = (db: Database, source: string) => ({
  events: db.query("SELECT * FROM observation_events WHERE source = ? ORDER BY id").all(source),
  resources: db.query("SELECT * FROM resources WHERE source = ? ORDER BY id").all(source),
  relations: db.query("SELECT * FROM resource_relations WHERE from_id LIKE ? ORDER BY from_id, to_id").all(`${source}:%`),
})

function counting(exec: Executor) {
  const seen: Statement[][] = []
  return { seen, exec: { batch: (statements: Statement[]) => (seen.push(statements), exec.batch(statements)) } satisfies Executor }
}

describe("purgeExpired", () => {
  test("期間を過ぎた Event、Resource、その Resource からの関連だけを消す", async () => {
    const { db, exec } = migratedExecutor()
    addEvent(db, "mail", OLD, "mail:old")
    addEvent(db, "mail", NOW - 90 * DAY, "mail:edge")
    addEvent(db, "mail", NOW, "mail:new")
    addResource(db, "mail", "old", OLD)
    addResource(db, "mail", "edge", NOW - 90 * DAY)
    addResource(db, "mail", "new", NOW)
    relate(db, "mail:old", "github:example/app#1")
    relate(db, "mail:new", "mail:old")
    relate(db, "github:example/app#2", "mail:old")
    expect(await purgeExpired(exec, RULES, NOW)).toEqual({ more: false })
    expect(db.query("SELECT resource_id FROM observation_events ORDER BY id").all()).toEqual([{ resource_id: "mail:edge" }, { resource_id: "mail:new" }])
    expect(db.query("SELECT id FROM resources ORDER BY id").all()).toEqual([{ id: "mail:edge" }, { id: "mail:new" }])
    expect(db.query("SELECT from_id FROM resource_relations ORDER BY from_id").all()).toEqual([{ from_id: "github:example/app#2" }, { from_id: "mail:new" }])
  })

  test("rules に無い source の行は、どれだけ古くても1行も消さない", async () => {
    const { db, exec } = migratedExecutor()
    for (const source of ["mail", ...OTHERS]) {
      for (let i = 0; i < 30; i++) {
        addEvent(db, source, i, `${source}:${i}`)
        addResource(db, source, String(i), i)
        relate(db, `${source}:${i}`, "mail:1")
      }
    }
    const before = OTHERS.map((source) => snapshot(db, source))
    for (const rows of before) expect([rows.events.length, rows.resources.length, rows.relations.length]).toEqual([30, 30, 30])
    for (let i = 0; i < 3; i++) await purgeExpired(exec, RULES, NOW)
    expect(snapshot(db, "mail")).toEqual({ events: [], resources: [], relations: [] })
    expect(OTHERS.map((source) => snapshot(db, source))).toEqual(before)
  })

  test("source ごとに、自分の期間で消す", async () => {
    const { db, exec } = migratedExecutor()
    for (const source of ["mail", "chat"]) for (const days of [1, 31, 400]) (addEvent(db, source, NOW - days * DAY), addResource(db, source, String(days), NOW - days * DAY))
    await purgeExpired(exec, [{ source: "mail", retentionDays: 365 }, { source: "chat", retentionDays: 30 }], NOW)
    expect(db.query("SELECT id FROM resources ORDER BY id").all()).toEqual([{ id: "chat:1" }, { id: "mail:1" }, { id: "mail:31" }])
    expect([countOf(db, "observation_events", "source = 'mail'"), countOf(db, "observation_events", "source = 'chat'")]).toEqual([2, 1])
  })

  test("1回に1つの source で消すのは、Event が200件、Resource が100件まで。残りがあれば more", async () => {
    const { db, exec } = migratedExecutor()
    for (let i = 0; i < 450; i++) addEvent(db, "mail", i)
    for (let i = 0; i < 150; i++) addResource(db, "mail", String(i), i)
    const steps: unknown[] = []
    const c = counting(exec)
    for (let more = true; more && steps.length < 10; ) {
      ;({ more } = await purgeExpired(c.exec, RULES, NOW))
      steps.push([countOf(db, "observation_events"), countOf(db, "resources"), more])
    }
    // 期間を過ぎた Event が残っている間は、Resource に手を付けない
    expect(steps).toEqual([
      [250, 150, true],
      [50, 150, true],
      [0, 50, true],
      [0, 0, false],
    ])
    expect([PURGED_EVENTS_MAX, PURGED_RESOURCES_MAX]).toEqual([200, 100])
    expect(c.seen.length).toBe(steps.length)
    expect(c.seen.map((statements) => statements.length)).toEqual([3, 3, 3, 3])
  })

  test("古いものから消す", async () => {
    const { db, exec } = migratedExecutor()
    for (let i = 0; i < 300; i++) addEvent(db, "mail", 299 - i)
    await purgeExpired(exec, RULES, NOW)
    expect(db.query("SELECT min(received_at) AS a, max(received_at) AS b FROM observation_events").get()).toEqual({ a: 200, b: 299 })
  })

  test("期間が1以上の整数でなければ、D1 を呼ぶ前に投げる。rules が空なら何もしない", async () => {
    const { exec } = migratedExecutor()
    const c = counting(exec)
    for (const retentionDays of [0, -1, 1.5, Number.NaN, undefined as never]) expect(purgeExpired(c.exec, [{ source: "mail", retentionDays }], NOW)).rejects.toThrow("mail の retentionDays は1以上の整数にする")
    expect(await purgeExpired(c.exec, [], NOW)).toEqual({ more: false })
    expect(c.seen).toEqual([])
  })

  test("どの文も、行の多い表を全部読まない", async () => {
    const { db, exec } = migratedExecutor()
    for (let i = 0; i < 2000; i++) {
      addEvent(db, i % 2 ? "github" : "mail", NOW - i * 1000)
      addResource(db, i % 2 ? "github" : "mail", String(i), NOW - i * 1000)
      relate(db, `github:${i}`, `mail:${i}`)
    }
    const c = counting(exec)
    await purgeExpired(c.exec, RULES, NOW)
    for (const analyzed of [false, true]) {
      if (analyzed) db.exec("ANALYZE")
      for (const s of c.seen[0]) {
        const plan = (db.query(`EXPLAIN QUERY PLAN ${s.sql}`).all(...s.params) as { detail: string }[]).map((r) => r.detail)
        expect(plan.some((d) => d.startsWith("SEARCH"))).toBe(true)
        expect(plan.filter((d) => /\bSCAN\b|TEMP B-TREE/.test(d))).toEqual([])
      }
    }
  })
})

describe("retentionPoller", () => {
  const jobOf = (db: Database) => db.query("SELECT next_at, failures, last_error FROM jobs WHERE name = ?").get(`poll:${RETENTION_POLLER}`)

  test("60分ごとに動き、残りがあれば次の tick で続ける。読む1、取る1、消す1、結果1の4回で、外へは送らない", async () => {
    const { db, exec } = migratedExecutor()
    for (let i = 0; i < 250; i++) addEvent(db, "mail", i)
    const poller = retentionPoller(RULES)
    const fetch = () => Promise.reject(new Error("外へ送った"))
    const c = counting(exec)
    await runPollers(c.exec, [poller], NOW, fetch)
    expect([c.seen.length, countOf(db, "observation_events"), jobOf(db)]).toEqual([4, 50, { next_at: NOW, failures: 0, last_error: null }])
    await runPollers(c.exec, [poller], NOW + MINUTE, fetch)
    expect([countOf(db, "observation_events"), jobOf(db)]).toEqual([0, { next_at: NOW + 61 * MINUTE, failures: 0, last_error: null }])
    expect(poller).toMatchObject({ name: "retention", everyMinutes: 60, cost: { queries: 1, requests: 0 } })
  })
})
