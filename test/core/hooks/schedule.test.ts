import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { emitSchedules, nextRun } from "../../../src/core/hooks/schedule"
import type { Executor } from "../../../src/core/types"
import { migratedExecutor } from "../../helpers/sqlite"

const at = (iso: string) => Date.parse(iso)
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())

describe("nextRun", () => {
  test.each([
    ["平日の9時。金曜の次は月曜", "0 9 * * 1-5", "Asia/Tokyo", "2026-12-18T00:00:00Z", "2026-12-21T00:00:00.000Z"],
    ["ちょうどの時刻は含まない", "0 9 * * *", "UTC", "2026-12-18T09:00:00Z", "2026-12-19T09:00:00.000Z"],
    ["1ミリ秒前なら、その時刻", "0 9 * * *", "UTC", "2026-12-18T08:59:59.999Z", "2026-12-18T09:00:00.000Z"],
    ["夏時間の始まる日に無い時刻は、1時間後", "30 2 * * *", "America/New_York", "2026-03-08T05:00:00Z", "2026-03-08T07:00:00.000Z"],
    ["もう来ない日付は null", "0 0 30 2 *", "UTC", "2026-12-18T00:00:00Z", null],
  ])("%s", (_, cron, timezone, after, expected) => {
    expect(iso(nextRun(cron, timezone, at(after)))).toBe(expected)
  })
})

const NINE = at("2026-12-18T09:00:00Z")
const definition = JSON.stringify({ name: "朝", trigger: { schedule: { cron: "0 9 * * *", timezone: "UTC" } }, conditions: [], action: { type: "http", target: "notify", method: "POST", path: "/m" } })

function addHook(db: Database, id: string, nextRunAt: number | null, enabled = 1): void {
  db.prepare("INSERT INTO hooks (id, version, enabled, after_event_id, active_since, next_run_at, created_at, updated_at) VALUES (?, 2, ?, 0, 0, ?, 0, 0)").run(id, enabled, nextRunAt)
  db.prepare("INSERT INTO hook_versions (hook_id, version, definition, created_at) VALUES (?, 1, '{}', 0), (?, 2, ?, 0)").run(id, id, definition)
}

const eventsOf = (db: Database) => db.query("SELECT source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth FROM observation_events ORDER BY dedup_key").all()
const nextOf = (db: Database, id: string) => (db.query("SELECT next_run_at AS n FROM hooks WHERE id = ?").get(id) as { n: number | null }).n

describe("emitSchedules", () => {
  test("時刻の来た Hook の分だけ Event を書き、次の時刻に進める", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db, "h_due", NINE)
    addHook(db, "h_later", NINE + 1_000)
    addHook(db, "h_off", NINE, 0)
    addHook(db, "h_event", null)
    const now = NINE + 500
    await emitSchedules(exec, now)
    expect(eventsOf(db)).toEqual([
      {
        source: "schedule",
        type: "schedule.triggered",
        dedup_key: `h_due:${NINE}`,
        resource_id: null,
        actor: null,
        occurred_at: NINE,
        received_at: now,
        before: null,
        after: null,
        payload: '{"hookId":"h_due","scheduledAt":"2026-12-18T09:00:00.000Z"}',
        cause_execution_id: null,
        depth: null,
      },
    ])
    expect(iso(nextOf(db, "h_due"))).toBe("2026-12-19T09:00:00.000Z")
    expect([nextOf(db, "h_later"), nextOf(db, "h_off"), nextOf(db, "h_event")]).toEqual([NINE + 1_000, NINE, null])
    await emitSchedules(exec, now)
    expect(eventsOf(db).length).toBe(1)
  })

  test("予定を何回過ぎても、最も古い予定の Event を1つだけ書き、次は今より後にする", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db, "h_1", NINE)
    await emitSchedules(exec, NINE + 3 * 86_400_000 + 1)
    expect(eventsOf(db).map((e) => (e as { dedup_key: string }).dedup_key)).toEqual([`h_1:${NINE}`])
    expect(iso(nextOf(db, "h_1"))).toBe("2026-12-22T09:00:00.000Z")
  })

  test("来た予定が無ければ書かない。あっても問い合わせは2回", async () => {
    const { db, exec } = migratedExecutor()
    let batches = 0
    const counting: Executor = { batch: (s) => (batches++, exec.batch(s)) }
    await emitSchedules(counting, NINE)
    expect(batches).toBe(1)
    for (let i = 0; i < 50; i++) addHook(db, `h_${i}`, NINE)
    batches = 0
    await emitSchedules(counting, NINE)
    expect(batches).toBe(2)
    expect(eventsOf(db).length).toBe(50)
  })

  test("書く batch が失敗すると、Event も次の時刻も残らず、次の tick が同じ予定を書く", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db, "h_1", NINE)
    db.exec("CREATE TRIGGER stop BEFORE UPDATE ON hooks BEGIN SELECT RAISE(ABORT, 'stop'); END")
    await expect(emitSchedules(exec, NINE)).rejects.toThrow("stop")
    expect([eventsOf(db).length, nextOf(db, "h_1")]).toEqual([0, NINE])
    db.exec("DROP TRIGGER stop")
    await emitSchedules(exec, NINE)
    expect([eventsOf(db).length, iso(nextOf(db, "h_1"))]).toEqual([1, "2026-12-19T09:00:00.000Z"])
  })

  test.each([
    ["止めた", "UPDATE hooks SET enabled = 0", NINE],
    ["予定を変えた", `UPDATE hooks SET next_run_at = ${NINE + 60_000}`, NINE + 60_000],
  ])("読んだ後に%s Hook では、Event を書かず、次の時刻も変えない", async (_, sql, expected) => {
    const { db, exec } = migratedExecutor()
    addHook(db, "h_1", NINE)
    let batches = 0
    const racing: Executor = {
      async batch(statements) {
        if (batches++ === 1) db.exec(sql)
        return exec.batch(statements)
      },
    }
    await emitSchedules(racing, NINE)
    expect(batches).toBe(2)
    expect([eventsOf(db).length, nextOf(db, "h_1")]).toEqual([0, expected])
  })

  test("2つの tick が同じ予定を読んでも、Event は1行", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db, "h_1", NINE)
    const gate = Promise.withResolvers<void>()
    let batches = 0
    const held: Executor = {
      async batch(statements) {
        if (batches++ === 1) await gate.promise
        return exec.batch(statements)
      },
    }
    const slow = emitSchedules(held, NINE)
    await emitSchedules(exec, NINE + 100)
    gate.resolve()
    await slow
    expect(eventsOf(db).length).toBe(1)
    expect(iso(nextOf(db, "h_1"))).toBe("2026-12-19T09:00:00.000Z")
  })
})
