import type { Database } from "bun:sqlite"
import { describe, expect, spyOn, test } from "bun:test"
import { LIMITED_DEFAULT_MS, LIMITED_MAX_MS, LIMITED_MIN_MS } from "../../src/core/hooks/classify"
import {
  POLL_ERROR_MAX,
  POLL_FETCH_TIMEOUT_MS,
  POLL_LEASE_MS,
  POLL_MAX_INTERVAL_MS,
  POLL_QUERIES_PER_TICK,
  POLL_REQUESTS_PER_TICK,
  type PollContext,
  PollError,
  type Poller,
  type PollResult,
  pollJobName,
  runPollers,
} from "../../src/core/poll"
import { planRecord } from "../../src/core/store"
import type { Executor, Observation, Statement } from "../../src/core/types"
import { migratedExecutor } from "../helpers/sqlite"

const MINUTE = 60_000
const T0 = 1_800_000_000_000

type Job = { name: string; position: string | null; next_at: number | null; lease_until: number | null; failures: number; last_error: string | null }
type Stop = { stopped_reason: string | null; stopped_at: number | null; stopped_fingerprint: string | null; last_success_at: number | null }

const job = (db: Database, name: string) => db.query("SELECT name, position, next_at, lease_until, failures, last_error FROM jobs WHERE name = ?").get(`poll:${name}`) as Job | null
const stopOf = (db: Database, name: string) => db.query("SELECT stopped_reason, stopped_at, stopped_fingerprint, last_success_at FROM jobs WHERE name = ?").get(`poll:${name}`) as Stop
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

  test("1回の tick で動かすのは期限の古い順に8回の枠に入る分までで、残りは次の tick で先に動く", async () => {
    const { db, exec } = migratedExecutor()
    const pollers = ["a", "b", "c", "d", "e"].map((n) => counter(n))
    const c = counting(exec)
    await runPollers(c.exec, pollers, T0)
    // 読む1、取る1、結果3
    expect(c.seen).toHaveLength(5)
    expect(pollers.map((p) => p.calls)).toEqual([1, 1, 1, 0, 0])

    c.seen.length = 0
    await runPollers(c.exec, pollers, T0 + 1)
    expect(c.seen).toHaveLength(4)
    expect(pollers.map((p) => p.calls)).toEqual([1, 1, 1, 1, 1])

    // 先に期限の来た a、b、c が先で、d と e は次に回る
    await runPollers(c.exec, pollers, T0 + 15 * MINUTE + 1)
    expect(pollers.map((p) => p.calls)).toEqual([2, 2, 2, 1, 1])
    expect(events(db).map((e) => e.dedup_key)).toEqual(["a:1", "b:1", "c:1"])
    await runPollers(c.exec, pollers, T0 + 15 * MINUTE + 2)
    expect(pollers.map((p) => p.calls)).toEqual([2, 2, 2, 2, 2])

    c.seen.length = 0
    await runPollers(c.exec, pollers, T0 + 15 * MINUTE + 3)
    expect(c.seen).toHaveLength(1)
  })

  test("期限の来ていない Poller は呼ばず、読む1回だけで終わる", async () => {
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

  test("読む文も取る文も結果を書く文も jobs を全部読まない", async () => {
    const { db, exec } = migratedExecutor()
    const insert = db.prepare("INSERT INTO jobs (name, updated_at) VALUES (?, 0)")
    for (let i = 0; i < 2000; i++) insert.run(`other:${i}`)
    const c = counting(exec)
    await runPollers(c.exec, [counter("a"), failing("b"), failing("c", new PollError("auth", "切れた"))], T0)
    const statements = c.seen.flat()
    expect(statements.length).toBe(8)
    for (const analyzed of [false, true]) {
      if (analyzed) db.exec("ANALYZE")
      for (const s of statements) {
        const plan = (db.query(`EXPLAIN QUERY PLAN ${s.sql}`).all(...s.params) as { detail: string }[]).map((r) => r.detail)
        expect(plan.filter((d) => /^SCAN (jobs|j)\b/.test(d))).toEqual([])
      }
    }
  })
})

const nothing: Observation = { events: [], resources: [] }
const pollerOf = (over: Partial<Poller> & Pick<Poller, "poll">): Poller => ({ name: "a", everyMinutes: 15, adapter: { id: "mail" }, ...over })
const ok = new Response("{}")

describe("成功と more", () => {
  test("成功した時刻を残し、失敗では書き換えない", async () => {
    const { db, exec } = migratedExecutor()
    await runPollers(exec, [counter("a")], T0)
    expect(stopOf(db, "a").last_success_at).toBe(T0)
    await runPollers(exec, [failing("a")], T0 + 15 * MINUTE)
    expect(stopOf(db, "a").last_success_at).toBe(T0)
    expect(job(db, "a")?.failures).toBe(1)
  })

  test("more なら次の tick で続きを読み、同じ tick では繰り返さない。more が無くなれば everyMinutes に戻る", async () => {
    const { db, exec } = migratedExecutor()
    const pages: (string | null)[] = []
    const p = pollerOf({
      async poll(position) {
        pages.push(position)
        return { observation: nothing, position: String(pages.length), more: pages.length < 3 }
      },
    })
    await runPollers(exec, [p], T0)
    expect(pages).toEqual([null])
    expect(job(db, "a")).toMatchObject({ position: "1", next_at: T0, lease_until: null, failures: 0 })
    await runPollers(exec, [p], T0 + MINUTE)
    await runPollers(exec, [p], T0 + 2 * MINUTE)
    expect(pages).toEqual([null, "1", "2"])
    expect(job(db, "a")).toMatchObject({ position: "3", next_at: T0 + 17 * MINUTE })
    await runPollers(exec, [p], T0 + 3 * MINUTE)
    expect(pages.length).toBe(3)
  })
})

describe("auth と config で止める", () => {
  const broken = (kind: "auth" | "config", fingerprint: string | undefined, calls: number[] = []) =>
    pollerOf({
      fingerprint,
      async poll(_, now) {
        calls.push(now)
        throw new PollError(kind, "トークンが失効している")
      },
    })

  test.each(["auth", "config"] as const)("%s は止めて、source.stopped を1回だけ書き、次の tick から呼ばない", async (kind) => {
    const { db, exec } = migratedExecutor()
    const calls: number[] = []
    const p = broken(kind, "f1", calls)
    for (const at of [0, 1, 15, 30, 60, 24 * 60, 30 * 24 * 60]) await runPollers(exec, [p], T0 + at * MINUTE)
    expect(calls).toEqual([T0])
    expect(job(db, "a")).toEqual({ name: "poll:a", position: null, next_at: null, lease_until: null, failures: 0, last_error: "トークンが失効している" })
    expect(stopOf(db, "a")).toEqual({ stopped_reason: kind, stopped_at: T0, stopped_fingerprint: "f1", last_success_at: null })
    expect(db.query("SELECT source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth FROM observation_events").all()).toEqual([
      {
        source: "source",
        type: "source.stopped",
        dedup_key: `mail:${T0}`,
        resource_id: "source:mail",
        actor: null,
        occurred_at: T0,
        received_at: T0,
        before: null,
        after: JSON.stringify({ sourceId: "mail", poller: "a", reason: kind, error: "トークンが失効している" }),
        payload: null,
        cause_execution_id: null,
        depth: null,
      },
    ])
    expect(db.query("SELECT count(*) AS n FROM resources").get()).toEqual({ n: 0 })
  })

  test("止まった後も、失敗の回数と前回の位置は残る", async () => {
    const { db, exec } = migratedExecutor()
    await runPollers(exec, [counter("a")], T0)
    await runPollers(exec, [failing("a")], T0 + 15 * MINUTE)
    const before = job(db, "a")!
    expect(before).toMatchObject({ position: "0", failures: 1 })
    await runPollers(exec, [broken("auth", "f1")], before.next_at!)
    expect(job(db, "a")).toMatchObject({ position: "0", failures: 1, next_at: null })
  })

  test("指紋が変われば次の tick で戻り、止まった印を消して、続きの位置から読む", async () => {
    const { db, exec } = migratedExecutor()
    await runPollers(exec, [counter("a")], T0)
    await runPollers(exec, [broken("auth", "f1")], T0 + 15 * MINUTE)
    const at = T0 + 16 * MINUTE
    await runPollers(exec, [{ ...counter("a"), fingerprint: "f1" }], at)
    expect(stopOf(db, "a").stopped_at).toBe(T0 + 15 * MINUTE)
    await runPollers(exec, [{ ...counter("a"), fingerprint: "f2" }], at)
    expect(job(db, "a")).toEqual({ name: "poll:a", position: "1", next_at: at + 15 * MINUTE, lease_until: null, failures: 0, last_error: null })
    expect(stopOf(db, "a")).toEqual({ stopped_reason: null, stopped_at: null, stopped_fingerprint: null, last_success_at: at })
    expect(events(db).map((e) => e.type)).toEqual(["source.stopped", "test.changed"])
  })

  test("入れ直した値もだめなら、もう一度止まり、知らせも1つ増える", async () => {
    const { db, exec } = migratedExecutor()
    for (const [i, fingerprint] of ["f1", "f1", "f2", "f2", "f1"].entries()) await runPollers(exec, [broken("auth", fingerprint)], T0 + i * MINUTE)
    expect(events(db).map((e) => e.dedup_key)).toEqual([0, 2, 4].map((i) => `mail:${T0 + i * MINUTE}`))
  })

  test("戻した回がほかの理由で失敗したら、止まらずに間隔を伸ばす", async () => {
    const { db, exec } = migratedExecutor()
    await runPollers(exec, [broken("auth", "f1")], T0)
    await runPollers(exec, [{ ...failing("a"), fingerprint: "f2" }], T0 + MINUTE)
    expect(job(db, "a")).toMatchObject({ failures: 1, next_at: T0 + 31 * MINUTE, last_error: "相手が落ちている" })
    expect(stopOf(db, "a").stopped_at).toBeNull()
  })

  test("重なった2本の tick が同時に止めても、知らせは1つ", async () => {
    const { db, exec } = migratedExecutor()
    const p = broken("auth", "f1")
    await Promise.all([runPollers(exec, [p], T0), runPollers(exec, [p], T0 + 1), runPollers(exec, [p], T0)])
    expect(events(db).map((e) => e.type)).toEqual(["source.stopped"])
  })

  test("持ち時間の切れた遅い tick が止めようとしても、後の tick の結果を残し、知らせを書かない", async () => {
    const { db, exec } = migratedExecutor()
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => (release = r))
    const late = runPollers(exec, [pollerOf({ poll: () => gate.then(() => Promise.reject(new PollError("auth", "切れた"))) })], T0)
    await Bun.sleep(0)
    await runPollers(exec, [pollerOf({ poll: async () => ({ observation: nothing, position: "後" }) })], T0 + 30 * MINUTE)
    release()
    await late
    expect(job(db, "a")).toMatchObject({ position: "後", failures: 0, last_error: null })
    expect(stopOf(db, "a").stopped_at).toBeNull()
    expect(events(db)).toEqual([])
  })

  test("止める batch が落ちたら、止まった印も知らせも残らず、次の回で1回だけ止まる", async () => {
    const { db, exec } = migratedExecutor()
    let down = true
    const flaky: Executor = {
      batch: async (statements) => {
        if (down && statements.some((s) => s.sql.includes("source.stopped"))) throw new Error("D1 が落ちた")
        return exec.batch(statements)
      },
    }
    await runPollers(flaky, [broken("auth", "f1")], T0)
    expect(job(db, "a")).toMatchObject({ failures: 1, next_at: T0 + 30 * MINUTE, last_error: "D1 が落ちた" })
    expect(events(db)).toEqual([])
    down = false
    await runPollers(flaky, [broken("auth", "f1")], T0 + 30 * MINUTE)
    expect(events(db).map((e) => e.type)).toEqual(["source.stopped"])
    expect(stopOf(db, "a").stopped_at).toBe(T0 + 30 * MINUTE)
  })

  test("止まった Poller は、ほかの Poller の枠を使わない", async () => {
    const { exec } = migratedExecutor()
    const others = ["x", "y", "z"].map((n) => counter(n))
    await runPollers(exec, others, T0 - 14 * MINUTE)
    const stopped = ["p", "q", "r"].map((name) => ({ ...broken("auth", "f1"), name }))
    await runPollers(exec, stopped, T0)
    await runPollers(exec, [...stopped, ...others], T0 + MINUTE)
    expect(others.map((p) => p.calls)).toEqual([2, 2, 2])
  })

  test.each([
    ["取った", "lease_until = 1e15"],
    ["終えた", "next_at = 1e15"],
    ["止めた", "next_at = NULL, stopped_reason = 'auth', stopped_at = 1, stopped_fingerprint = 'f1'"],
  ])("期限を読んだ後に別の tick が%s行は、取らない", async (_, change) => {
    const { db, exec } = migratedExecutor()
    const p = { ...counter("a"), fingerprint: "f1" }
    await runPollers(exec, [p], T0)
    const before = job(db, "a")!.position
    let batches = 0
    const raced: Executor = {
      batch: async (statements) => {
        if (++batches === 2) db.exec(`UPDATE jobs SET ${change} WHERE name = 'poll:a'`)
        return exec.batch(statements)
      },
    }
    await runPollers(raced, [p], T0 + 15 * MINUTE)
    expect([batches, job(db, "a")!.position, job(db, "a")!.failures]).toEqual([2, before, 0])
    expect(events(db)).toEqual([])
  })
})

describe("last_error に残す文", () => {
  test("Adapter が書いた文は残し、実行環境が作った例外の文は、応答の一部を含むので残さない", async () => {
    const parse = (text: string) => () => JSON.parse(text)
    const thrown = (run: () => unknown) => {
      try {
        run()
      } catch (error) {
        return error
      }
    }
    const cases: [error: unknown, expected: string][] = [
      [new Error("相手が落ちている"), "相手が落ちている"],
      [new PollError("limited", "429 で待つ"), "429 で待つ"],
      [thrown(parse("<html>ひみつの件名")), "SyntaxError（文は応答の一部を含みうるので残さない）"],
      [new TypeError("Cannot read properties of ひみつの件名"), "TypeError（文は応答の一部を含みうるので残さない）"],
      [new DOMException("ひみつの件名", "TimeoutError"), "TimeoutError（文は応答の一部を含みうるので残さない）"],
      ["ひみつの件名", "Error でない値が投げられた"],
    ]
    for (const [error, expected] of cases) {
      const { db, exec } = migratedExecutor()
      await runPollers(exec, [failing("a", error)], T0)
      expect(job(db, "a")?.last_error).toBe(expected)
    }
  })
})

describe("Poller に渡す ctx", () => {
  const run = async (over: Partial<Poller>, poll: (ctx: PollContext) => Promise<unknown>, fetch?: PollContext["fetch"]) => {
    const { db, exec } = migratedExecutor()
    const c = counting(exec)
    await runPollers(c.exec, [pollerOf({ ...over, poll: async (_, __, ctx) => (await poll(ctx), { observation: nothing, position: "x" }) })], T0, fetch)
    return { db, batches: c.seen.length, job: job(db, "a")! }
  }
  const one: Statement = { sql: "SELECT 1 AS n", params: [] }

  test("exec は渡した文を流し、cost.queries を超えた回は D1 に届かずに投げる", async () => {
    const rows: unknown[] = []
    const within = await run({ cost: { queries: 2, requests: 0 } }, async (ctx) => {
      for (let i = 0; i < 2; i++) rows.push((await ctx.exec.batch([one, one])).map((r) => r.rows))
    })
    expect(rows).toEqual([[[{ n: 1 }], [{ n: 1 }]], [[{ n: 1 }], [{ n: 1 }]]])
    expect([within.batches, within.job.last_error]).toEqual([5, null])

    const over = await run({ cost: { queries: 2, requests: 0 } }, async (ctx) => {
      for (let i = 0; i < 3; i++) await ctx.exec.batch([one])
    })
    expect([over.batches, over.job.failures, over.job.last_error]).toEqual([5, 1, "a が cost.queries の 2 回を超えた"])
  })

  test("cost を省くと、exec は1回も使えず、fetch は1回だけ使える", async () => {
    const queried = await run({}, (ctx) => ctx.exec.batch([one]))
    expect(queried.job.last_error).toBe("a が cost.queries の 0 回を超えた")
    let sent = 0
    const fetch = async () => (sent++, ok.clone())
    expect((await run({}, (ctx) => ctx.fetch("https://api.example.com/"), fetch)).job.last_error).toBeNull()
    const twice = await run({}, async (ctx) => (await ctx.fetch("https://api.example.com/"), await ctx.fetch("https://api.example.com/")), fetch)
    expect([sent, twice.job.last_error]).toEqual([2, "a が cost.requests の 1 回を超えた"])
  })

  test("並べて呼んでも、cost.requests を超えた分は送らない", async () => {
    let sent = 0
    const { job } = await run({ cost: { queries: 0, requests: 3 } }, (ctx) => Promise.all(Array.from({ length: 5 }, () => ctx.fetch("https://api.example.com/"))), async () => (sent++, ok.clone()))
    expect([sent, job.failures]).toEqual([3, 1])
  })

  test("回数は poll ごとに数え直す", async () => {
    const { db, exec } = migratedExecutor()
    const p = pollerOf({ cost: { queries: 1, requests: 1 }, poll: async (_, __, ctx) => (await ctx.exec.batch([one]), await ctx.fetch("https://api.example.com/"), { observation: nothing, position: "x" }) })
    for (let i = 0; i < 3; i++) await runPollers(exec, [p], T0 + i * 15 * MINUTE, async () => ok.clone())
    expect(job(db, "a")).toMatchObject({ failures: 0, last_error: null })
  })

  test("fetch は渡した中身のまま送り、転送を追わず、時間切れを付ける。Poller が書けば、そちらを使う", async () => {
    const seen: [string, RequestInit][] = []
    const fetch = async (input: string, init: RequestInit = {}) => (seen.push([input, init]), ok.clone())
    const own = new AbortController()
    await run({ cost: { queries: 0, requests: 2 } }, async (ctx) => {
      await ctx.fetch("https://api.example.com/a", { method: "POST", headers: { authorization: "Bearer x" }, body: "{}" })
      await ctx.fetch("https://api.example.com/b", { redirect: "follow", signal: own.signal })
    }, fetch)
    expect(seen[0][0]).toBe("https://api.example.com/a")
    expect(seen[0][1]).toMatchObject({ method: "POST", headers: { authorization: "Bearer x" }, body: "{}", redirect: "manual" })
    expect(seen[0][1].signal).toBeInstanceOf(AbortSignal)
    expect([seen[1][1].redirect, seen[1][1].signal]).toEqual(["follow", own.signal])
  })

  test("既定の時間切れは10秒", async () => {
    const timeout = spyOn(AbortSignal, "timeout")
    await run({}, (ctx) => ctx.fetch("https://api.example.com/"), async () => ok.clone())
    expect(timeout.mock.calls).toEqual([[POLL_FETCH_TIMEOUT_MS]])
    expect(POLL_FETCH_TIMEOUT_MS).toBe(10_000)
    timeout.mockRestore()
  })

  test("fetch を渡さなければ、実行環境の fetch を呼ぶ", async () => {
    const spy = spyOn(globalThis, "fetch").mockImplementation((async () => ok.clone()) as unknown as typeof fetch)
    await run({}, (ctx) => ctx.fetch("https://api.example.com/"))
    expect(spy).toHaveBeenCalledTimes(1)
    spy.mockRestore()
  })

  test("previous は、その Poller の Resource だけを external_id で引く。1回と数え、無いものは入らず、空なら D1 を使わない", async () => {
    const { db, exec } = migratedExecutor()
    const resource = (externalId: string, state: string) => ({ type: "thread", externalId, title: null, url: null, state, data: { n: 1 }, createdAt: null, updatedAt: T0 })
    await exec.batch(planRecord({ id: "mail" }, { events: [], resources: [resource("1", "mine"), resource("2", "mine")] }, T0))
    await exec.batch(planRecord({ id: "other" }, { events: [], resources: [resource("1", "other"), resource("3", "other")] }, T0))
    const got: Map<string, unknown>[] = []
    const p = pollerOf({
      cost: { queries: 1, requests: 0 },
      async poll(_, __, ctx) {
        got.push(await ctx.previous([]), await ctx.previous(["1", "3", "無い"]))
        await ctx.previous(["2"])
        return { observation: nothing, position: "x" }
      },
    })
    await runPollers(exec, [p], T0)
    expect(got.map((m) => [...m.keys()])).toEqual([[], ["1"]])
    expect(got[1].get("1")).toMatchObject({ id: "mail:1", sourceId: "mail", state: "mine", data: { n: 1 } })
    expect(job(db, "a")?.last_error).toBe("a が cost.queries の 1 回を超えた")
  })
})

describe("1回の tick の枠", () => {
  // 設計の12.1の表の値
  const costs: [name: string, everyMinutes: number, queries: number, requests: number][] = [
    ["gmail", 5, 1, 15],
    ["gcal", 5, 1, 11],
    ["meeting", 10, 0, 7],
    ["freee", 15, 4, 12],
    ["retention", 60, 1, 0],
    ["watch:status", 5, 0, 1],
  ]

  /** 枠を使い切る Poller。D1 への batch と、外への要求を数える */
  function world(result: (name: string) => PollResult = () => ({ observation: nothing, position: "x" })) {
    const { db, exec } = migratedExecutor()
    const ran: Record<string, number[]> = {}
    const count = { batches: 0, requests: 0 }
    const counted: Executor = { batch: (statements) => (count.batches++, exec.batch(statements)) }
    const fetch = async () => (count.requests++, ok.clone())
    const pollers = costs.map(
      ([name, everyMinutes, queries, requests]): Poller => ({
        name,
        everyMinutes,
        adapter: { id: name },
        cost: { queries, requests },
        async poll(_, now, ctx) {
          ;(ran[name] ??= []).push(now)
          for (let i = 0; i < queries; i++) await ctx.exec.batch([{ sql: "SELECT 1", params: [] }])
          for (let i = 0; i < requests; i++) await ctx.fetch("https://api.example.com/")
          return result(name)
        },
      }),
    )
    const tick = async (now: number, through: Executor = counted) => {
      count.batches = count.requests = 0
      await runPollers(through, pollers, now, fetch)
      return { ...count }
    }
    return { db, pollers, ran, tick, counted, count }
  }

  test("全部の Source を1日動かしても、どの tick も8回と30を超えず、どの Poller も間隔の分だけ動く", async () => {
    const { ran, tick } = world()
    const most = { batches: 0, requests: 0 }
    for (let i = 0; i < 1440; i++) {
      const used = await tick(T0 + i * MINUTE)
      most.batches = Math.max(most.batches, used.batches)
      most.requests = Math.max(most.requests, used.requests)
    }
    expect(most.batches).toBeLessThanOrEqual(POLL_QUERIES_PER_TICK)
    expect(most.requests).toBeLessThanOrEqual(POLL_REQUESTS_PER_TICK)
    for (const [name, everyMinutes] of costs) {
      const gaps = ran[name].slice(1).map((at, i) => (at - ran[name][i]) / MINUTE)
      // 6つが同時に期限を迎えても、回されるのは続けて3回まで
      expect([name, Math.max(...gaps) <= everyMinutes + 3]).toEqual([name, true])
    }
  })

  test("結果を書けずに理由を書く回も、8回に入る", async () => {
    const { tick, counted, count } = world()
    const failingResults: Executor = {
      async batch(statements) {
        if (!statements.some((s) => s.sql.includes("last_success_at = ?"))) return counted.batch(statements)
        count.batches++
        throw new Error("D1 が落ちた")
      },
    }
    const used: number[] = []
    for (let i = 0; i < 4; i++) used.push((await tick(T0 + i, failingResults)).batches)
    expect(Math.max(...used)).toBe(POLL_QUERIES_PER_TICK)
  })

  test.each([
    [["gmail", "meeting", "watch:status"], 2],
    [["gmail", "gcal", "meeting", "watch:status"], 2],
    [costs.map(([name]) => name), 4],
  ])("%j が毎回続きを読むとき、回された Poller は次の tick で先に動き、どれも%d回に1回は読む", async (names, every) => {
    const { pollers, ran } = world(() => ({ observation: nothing, position: "x", more: true }))
    const { exec } = migratedExecutor()
    const chosen = pollers.filter((p) => names.includes(p.name))
    const ticks: string[][] = []
    for (let i = 0; i < 60; i++) {
      await runPollers(exec, chosen, T0 + i * MINUTE, async () => ok.clone())
      ticks.push(names.filter((n) => ran[n]?.at(-1) === T0 + i * MINUTE))
    }
    const lastRun = (name: string, until: number) => ticks.slice(0, until + 1).reduce((last, now, i) => (now.includes(name) ? i : last), -1)
    for (let i = 0; i + 1 < ticks.length; i++) {
      const skipped = names.filter((n) => !ticks[i].includes(n))
      const longest = Math.min(...skipped.map((n) => lastRun(n, i)))
      expect([i, ticks[i + 1].some((n) => skipped.includes(n) && lastRun(n, i) === longest)]).toEqual([i, true])
    }
    for (const name of names) for (let i = 0; i + every <= ticks.length; i++) expect([name, i, ticks.slice(i, i + every).some((now) => now.includes(name))]).toEqual([name, i, true])
  })

  const sized = (name: string, queries: number, requests: number, more = false): Poller & { calls: number } => {
    const p = { ...counter(name), cost: { queries, requests } }
    return Object.assign(p, { poll: async () => (p.calls++, { observation: nothing, position: "x", more }) })
  }

  test("D1 の枠に入っても、外への要求の枠に入らない Poller は次に回す", async () => {
    const { exec } = migratedExecutor()
    const pollers = [sized("a", 0, 20), sized("b", 0, 11), sized("c", 0, 10)]
    await runPollers(exec, pollers, T0)
    expect(pollers.map((p) => p.calls)).toEqual([1, 0, 1])
    await runPollers(exec, pollers, T0 + MINUTE)
    expect(pollers.map((p) => p.calls)).toEqual([1, 1, 1])
  })

  test("入らない Poller を飛ばして、後ろの小さい Poller を動かす", async () => {
    const { exec } = migratedExecutor()
    const pollers = [sized("a", 1, 0), sized("b", 4, 0), sized("c", 1, 0)]
    await runPollers(exec, pollers, T0)
    expect(pollers.map((p) => p.calls)).toEqual([1, 0, 1])
    await runPollers(exec, pollers, T0 + MINUTE)
    expect(pollers.map((p) => p.calls)).toEqual([1, 1, 1])
  })

  test("期限が同じ時刻なら、前の tick で動いたほうが後になる", async () => {
    const { exec } = migratedExecutor()
    const [a, z] = [sized("a", 4, 0, true), sized("z", 4, 0)]
    await runPollers(exec, [z], T0 - 15 * MINUTE)
    await runPollers(exec, [a, z], T0)
    expect([a.calls, z.calls]).toEqual([1, 1])
    await runPollers(exec, [a, z], T0 + MINUTE)
    expect([a.calls, z.calls]).toEqual([1, 2])
  })

  test("1つで枠を超える cost は、D1 を呼ぶ前に投げる", async () => {
    const { exec } = migratedExecutor()
    const c = counting(exec)
    const poll = async () => ({ observation: nothing, position: "x" })
    const at = (queries: number, requests: number) => runPollers(c.exec, [pollerOf({ cost: { queries, requests }, poll })], T0)
    expect(at(5, 0)).rejects.toThrow("a の cost.queries は 4 までにする")
    expect(at(0, 31)).rejects.toThrow("a の cost.requests は 30 までにする")
    for (const [queries, requests] of [[-1, 0], [0.5, 0], [0, -1], [0, Number.NaN]]) expect(at(queries, requests)).rejects.toThrow("0以上の整数")
    expect(c.seen).toHaveLength(0)
    await at(4, 30)
    expect(c.seen.length).toBeGreaterThan(0)
  })
})
