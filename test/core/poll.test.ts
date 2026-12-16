import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { LIMITED_DEFAULT_MS, LIMITED_MAX_MS, LIMITED_MIN_MS } from "../../src/core/hooks/classify"
import { POLL_ERROR_MAX, POLL_LEASE_MS, POLL_MAX_INTERVAL_MS, PollError, type Poller, pollJobName, runPollers } from "../../src/core/poll"
import type { Executor, Observation, Statement } from "../../src/core/types"
import { migratedExecutor } from "../helpers/sqlite"

const MINUTE = 60_000
const T0 = 1_800_000_000_000

type Job = { name: string; position: string | null; next_at: number | null; lease_until: number | null; failures: number; last_error: string | null }

const job = (db: Database, name: string) => db.query("SELECT name, position, next_at, lease_until, failures, last_error FROM jobs WHERE name = ?").get(`poll:${name}`) as Job | null
const events = (db: Database) => db.query("SELECT source, type, dedup_key, payload FROM observation_events ORDER BY id").all() as { source: string; type: string; dedup_key: string; payload: string | null }[]

const changed = (key: string): Observation => ({
  events: [{ type: "test.changed", dedupKey: key, resourceExternalId: null, actor: null, occurredAt: T0, before: null, after: { key }, payload: null }],
  resources: [],
})

type Step = (position: string | null, now: number) => Promise<{ observation: Observation; position: string }>

function scripted(name: string, step: Step, everyMinutes = 15): Poller & { calls: number } {
  const poller = {
    name,
    everyMinutes,
    adapter: { id: "test" },
    calls: 0,
    poll(position: string | null, now: number) {
      poller.calls++
      return step(position, now)
    },
  }
  return poller
}

// 前回の位置が "n" なら、次は "n+1" と Event を1つ返す。初めては位置だけ
const counter = (name: string, everyMinutes = 15) =>
  scripted(
    name,
    async (position) => {
      if (position === null) return { observation: { events: [], resources: [] }, position: "0" }
      const next = Number(position) + 1
      return { observation: changed(`${name}:${next}`), position: String(next) }
    },
    everyMinutes,
  )

const failing = (name: string, error: unknown = new Error("相手が落ちている"), everyMinutes = 15) =>
  scripted(
    name,
    async () => {
      throw error
    },
    everyMinutes,
  )

function counting(exec: Executor) {
  const seen: Statement[][] = []
  return {
    seen,
    exec: { batch: (statements: Statement[]) => (seen.push(statements), exec.batch(statements)) } satisfies Executor,
  }
}

// 位置を書く文を含む batch だけを落とす
function failingWrites(exec: Executor, times: number): Executor {
  let left = times
  return {
    batch: async (statements) => {
      if (left > 0 && statements.some((s) => s.sql.includes("SET position = ?"))) {
        left--
        throw new Error("D1 が落ちた")
      }
      return exec.batch(statements)
    },
  }
}

describe("runPollers", () => {
  test("Poller が無ければ D1 を呼ばない", async () => {
    const { exec } = migratedExecutor()
    const c = counting(exec)
    await runPollers(c.exec, [], T0)
    expect(c.seen).toHaveLength(0)
  })

  test("初めては位置だけを書き、次は everyMinutes の後に動く", async () => {
    const { db, exec } = migratedExecutor()
    const p = counter("a")
    await runPollers(exec, [p], T0)
    expect(events(db)).toEqual([])
    expect(job(db, "a")).toEqual({ name: "poll:a", position: "0", next_at: T0 + 15 * MINUTE, lease_until: null, failures: 0, last_error: null })

    await runPollers(exec, [p], T0 + 15 * MINUTE - 1)
    expect(p.calls).toBe(1)

    await runPollers(exec, [p], T0 + 15 * MINUTE)
    expect(p.calls).toBe(2)
    expect(events(db).map((e) => e.dedup_key)).toEqual(["a:1"])
    expect(job(db, "a")?.position).toBe("1")
  })

  test("Event を返さない回は、位置と時刻だけを書く", async () => {
    const { db, exec } = migratedExecutor()
    const p = scripted("same", async () => ({ observation: { events: [], resources: [] }, position: "h" }))
    await runPollers(exec, [p], T0)
    await runPollers(exec, [p], T0 + 15 * MINUTE)
    expect(events(db)).toEqual([])
    expect(db.query("SELECT count(*) AS n FROM resources").get()).toEqual({ n: 0 })
    expect(job(db, "same")).toMatchObject({ position: "h", next_at: T0 + 30 * MINUTE, failures: 0 })
  })

  test("書く batch が落ちたら、Event も位置も残らず、次の回に同じ Event が1つ入る", async () => {
    const { db, exec } = migratedExecutor()
    const p = counter("a")
    await runPollers(exec, [p], T0)

    await runPollers(failingWrites(exec, 1), [p], T0 + 15 * MINUTE)
    expect(events(db)).toEqual([])
    const after = job(db, "a")!
    expect(after.position).toBe("0")
    expect(after.failures).toBe(1)
    expect(after.last_error).toBe("D1 が落ちた")
    expect(after.next_at).toBe(T0 + 15 * MINUTE + 30 * MINUTE)

    await runPollers(exec, [p], after.next_at!)
    expect(events(db).map((e) => e.dedup_key)).toEqual(["a:1"])
    expect(job(db, "a")).toMatchObject({ position: "1", failures: 0, last_error: null })
  })

  test("理由を書く batch も落ちたら、取ったときに書いた時刻まで動かない", async () => {
    const { db, exec } = migratedExecutor()
    const p = counter("a")
    await runPollers(exec, [p], T0)
    const down: Executor = {
      batch: async (statements) => {
        if (statements.some((s) => s.sql.startsWith("UPDATE jobs SET") && s.sql.includes("WHERE name = ? AND lease_until = ?"))) throw new Error("D1 が落ちた")
        return exec.batch(statements)
      },
    }
    await runPollers(down, [p], T0 + 15 * MINUTE)
    expect(events(db)).toEqual([])
    expect(job(db, "a")).toMatchObject({ position: "0", failures: 1, next_at: T0 + 45 * MINUTE, lease_until: T0 + 15 * MINUTE + POLL_LEASE_MS })

    await runPollers(exec, [p], T0 + 15 * MINUTE + POLL_LEASE_MS)
    expect(p.calls).toBe(2)
  })

  test("2本の tick が同時に動いても、poll は1回で Event は1つ", async () => {
    const { db, exec } = migratedExecutor()
    const p = counter("a")
    await runPollers(exec, [p], T0)
    const now = T0 + 15 * MINUTE
    await Promise.all([runPollers(exec, [p], now), runPollers(exec, [p], now + 1)])
    expect(p.calls).toBe(2)
    expect(events(db).map((e) => e.dedup_key)).toEqual(["a:1"])
  })

  test("持ち時間の切れた遅い tick は、後の tick の位置を書き戻さず、Event も増やさない", async () => {
    const { db, exec } = migratedExecutor()
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => (release = r))
    let slow = true
    const p = scripted("a", async (position) => {
      if (position === null) return { observation: { events: [], resources: [] }, position: "0" }
      if (slow) {
        slow = false
        await gate
      }
      const next = Number(position) + 1
      return { observation: changed(`a:${next}`), position: String(next) }
    })
    await runPollers(exec, [p], T0)
    const first = T0 + 15 * MINUTE
    const late = runPollers(exec, [p], first)
    await Bun.sleep(0)

    // 先の tick が失敗の分として書いた時刻を過ぎ、持ち時間も切れた後に、別の tick が取る
    const second = first + 30 * MINUTE
    await runPollers(exec, [p], second)
    expect(job(db, "a")).toMatchObject({ position: "1", next_at: second + 15 * MINUTE })

    release()
    await late
    expect(events(db).map((e) => e.dedup_key)).toEqual(["a:1"])
    expect(job(db, "a")).toMatchObject({ position: "1", next_at: second + 15 * MINUTE, lease_until: null, failures: 0 })
  })

  test("1回の tick で動かすのは期限の古い2つまでで、batch は3回まで", async () => {
    const { db, exec } = migratedExecutor()
    const pollers = ["a", "b", "c", "d", "e"].map((n) => counter(n))
    const c = counting(exec)
    await runPollers(c.exec, pollers, T0)
    expect(c.seen).toHaveLength(3)
    expect(pollers.map((p) => p.calls)).toEqual([1, 1, 0, 0, 0])

    c.seen.length = 0
    await runPollers(c.exec, pollers, T0 + 1)
    expect(c.seen).toHaveLength(3)
    expect(pollers.map((p) => p.calls)).toEqual([1, 1, 1, 1, 0])

    c.seen.length = 0
    // まだ一度も動いていない e が先で、次に期限の古い a
    await runPollers(c.exec, pollers, T0 + 15 * MINUTE)
    expect(pollers.map((p) => p.calls)).toEqual([2, 1, 1, 1, 1])
    expect(events(db).map((e) => e.dedup_key)).toEqual(["a:1"])

    await runPollers(c.exec, pollers, T0 + 15 * MINUTE + 1)
    await runPollers(c.exec, pollers, T0 + 15 * MINUTE + 2)
    expect(pollers.map((p) => p.calls)).toEqual([2, 2, 2, 2, 1])

    c.seen.length = 0
    await runPollers(c.exec, pollers, T0 + 15 * MINUTE + 3)
    expect(c.seen).toHaveLength(1)
  })

  test("期限の来ていない Poller は呼ばず、取り合いの1回だけで終わる", async () => {
    const { exec } = migratedExecutor()
    const p = counter("a")
    await runPollers(exec, [p], T0)
    const c = counting(exec)
    await runPollers(c.exec, [p], T0 + MINUTE)
    expect(c.seen).toHaveLength(1)
    expect(p.calls).toBe(1)
  })

  test("失敗は間隔を2倍ずつ1日まで伸ばし、成功で戻す", async () => {
    const { db, exec } = migratedExecutor()
    let broken = true
    const p = scripted("a", async () => {
      if (broken) throw new Error("相手が落ちている")
      return { observation: { events: [], resources: [] }, position: "x" }
    })
    let now = T0
    const intervals: number[] = []
    for (let i = 0; i < 9; i++) {
      await runPollers(exec, [p], now)
      const j = job(db, "a")!
      intervals.push((j.next_at! - now) / MINUTE)
      expect(j.failures).toBe(i + 1)
      expect(j.last_error).toBe("相手が落ちている")
      expect(j.lease_until).toBeNull()
      now = j.next_at!
    }
    expect(intervals).toEqual([30, 60, 120, 240, 480, 960, 1440, 1440, 1440])
    expect(POLL_MAX_INTERVAL_MS).toBe(1440 * MINUTE)

    broken = false
    await runPollers(exec, [p], now)
    expect(job(db, "a")).toMatchObject({ position: "x", next_at: now + 15 * MINUTE, failures: 0, last_error: null })
  })

  test("失敗の理由は200文字で切る", async () => {
    const { db, exec } = migratedExecutor()
    await runPollers(exec, [failing("a", new Error("あ".repeat(500)))], T0)
    expect(job(db, "a")?.last_error).toBe("あ".repeat(POLL_ERROR_MAX))
  })

  test("1つが失敗しても、もう1つは書く", async () => {
    const { db, exec } = migratedExecutor()
    const ok = counter("ok")
    await runPollers(exec, [failing("bad"), ok], T0)
    expect(job(db, "bad")).toMatchObject({ failures: 1, position: null })
    expect(job(db, "ok")).toMatchObject({ failures: 0, position: "0" })
  })

  test("limited は失敗に数えず、時刻を5分から7日の間に収め、無ければ1時間待つ", async () => {
    const cases: [retryAt: number | null, expected: number][] = [
      [T0 + 3 * 60 * MINUTE, T0 + 3 * 60 * MINUTE],
      [T0 + MINUTE, T0 + LIMITED_MIN_MS],
      [T0 - MINUTE, T0 + LIMITED_MIN_MS],
      [T0 + 30 * 24 * 60 * MINUTE, T0 + LIMITED_MAX_MS],
      [null, T0 + LIMITED_DEFAULT_MS],
    ]
    for (const [retryAt, expected] of cases) {
      const { db, exec } = migratedExecutor()
      await runPollers(exec, [failing("a", new PollError("limited", "429 で待つ", retryAt))], T0)
      expect(job(db, "a")).toMatchObject({ next_at: expected, failures: 0, last_error: "429 で待つ", lease_until: null, position: null })
    }
  })

  test("name が重なるか、everyMinutes が1未満なら投げる", async () => {
    const { exec } = migratedExecutor()
    expect(runPollers(exec, [counter("a"), counter("a")], T0)).rejects.toThrow()
    expect(runPollers(exec, [counter("a", 0)], T0)).rejects.toThrow()
    expect(runPollers(exec, [counter("a", 1.5)], T0)).rejects.toThrow()
  })

  test("jobs の名前は poll:<name>", () => {
    expect(pollJobName({ name: "x:y" })).toBe("poll:x:y")
  })

  test("取り合いの文は jobs を全部読まない", async () => {
    const { db, exec } = migratedExecutor()
    const insert = db.prepare("INSERT INTO jobs (name, updated_at) VALUES (?, 0)")
    for (let i = 0; i < 2000; i++) insert.run(`other:${i}`)
    const c = counting(exec)
    const pollers = ["a", "b", "c"].map((n) => counter(n))
    await runPollers(c.exec, pollers, T0)
    for (const analyzed of [false, true]) {
      if (analyzed) db.exec("ANALYZE")
      for (const s of c.seen[0]) {
        const plan = (db.query(`EXPLAIN QUERY PLAN ${s.sql}`).all(...s.params) as { detail: string }[]).map((r) => r.detail)
        expect(plan.filter((d) => /^SCAN (jobs|j)\b/.test(d))).toEqual([])
      }
    }
  })
})
