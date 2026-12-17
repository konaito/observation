import type { Database } from "bun:sqlite"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { createHook } from "../src/core/hooks/store"
import type { HookDefinition } from "../src/core/hooks/types"
import type { HookEnv } from "../src/server/hook-env"
import { tick } from "../src/server/tick"
import { migratedDatabase, sqliteD1, sqliteExecutor } from "./helpers/sqlite"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const START = Date.parse("2026-12-17T00:00:00Z")
const ENV = { HOOK_TARGETS: '{"notify":{"origin":"https://notify.example.com"}}', HOOK_SECRETS: "{}" }

// 無料プランの1日10万行を、毎分の tick の1,440回で割ると約69行。D1 は索引の行も数えるので、変えた行の数ではその3分の1以下に抑える
const WRITES_PER_TICK = 20

const definition = (maxPerHour: number): HookDefinition => ({
  name: "example",
  trigger: { event: "github.issue.created" },
  conditions: [],
  action: { type: "http", target: "notify", method: "POST", path: "/m", body: { text: "{{event.after.title}}" } },
  policy: { maxPerHour },
})

const spies: { mockRestore: () => void }[] = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

type Reply = () => Response
const busy = (seconds: number): Reply => () => new Response("", { status: 429, headers: { "retry-after": String(seconds) } })
const ok: Reply = () => new Response("ok")

function world() {
  const db = migratedDatabase()
  const clock = { now: START }
  const keys: string[] = []
  const target = { reply: busy(600) }
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation((async (_: string, init: RequestInit) => {
      keys.push(new Headers(init.headers).get("idempotency-key") ?? "")
      return target.reply()
    }) as unknown as typeof fetch),
    spyOn(Date, "now").mockImplementation(() => clock.now),
    spyOn(console, "error").mockImplementation(() => {}),
  )
  const { binding } = sqliteD1(db)
  const env = { DB: binding, ...ENV } as HookEnv
  const changes = () => (db.query("SELECT total_changes() AS n").get() as { n: number }).n
  /** 1回の tick で INSERT、UPDATE、DELETE した行の数を返す */
  const runTick = async () => {
    const before = changes()
    await tick(env, clock.now)
    return changes() - before
  }
  return { db, clock, keys, target, runTick }
}

async function addHook(db: Database, now: number, maxPerHour: number): Promise<string> {
  const created = await createHook(sqliteExecutor(db), { definition: definition(maxPerHour), enabled: true, createdBy: null }, now)
  if (!created.ok) throw new Error(created.error)
  return created.hook.id
}

let made = 0
function addEvents(db: Database, count: number, receivedAt: number): void {
  const from = made
  made += count
  db.exec(`WITH RECURSIVE n(i) AS (SELECT ${from + 1} UNION ALL SELECT i + 1 FROM n WHERE i < ${made})
    INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, after)
    SELECT 'github', 'github.issue.created', 'd' || i, ${receivedAt}, ${receivedAt}, json_object('title', 't' || i) FROM n`)
}

const pausedUntil = (db: Database, id: string) => (db.query("SELECT paused_until AS p FROM hooks WHERE id = ?").get(id) as { p: number | null }).p
const countOf = (db: Database, where: string) => (db.query(`SELECT count(*) AS n FROM executions WHERE ${where}`).get() as { n: number }).n

/** 1件目で 429 を受けて止め、止まっている間に count 件の Event を判定の段に通す */
async function backlog(count: number, maxPerHour: number) {
  const w = world()
  const hook = await addHook(w.db, w.clock.now, maxPerHour)
  addEvents(w.db, 1, w.clock.now)
  w.target.reply = busy(6 * 3600)
  await w.runTick()
  expect(w.keys.length).toBe(1)
  addEvents(w.db, count, w.clock.now)
  while (countOf(w.db, "1") < count + 1) {
    w.clock.now += MINUTE
    await w.runTick()
  }
  expect(w.clock.now).toBeLessThan(pausedUntil(w.db, hook)!)
  expect([w.keys.length, countOf(w.db, "status = 'pending'")]).toEqual([1, count + 1])
  return { ...w, hook }
}

describe("宛先が 429 を返し続けるとき（docs/design/phase-2-hooks.md の7.2）", () => {
  test("止まっている間に pending が1万行溜まっても、1回の tick で変える行は上限を超えない", async () => {
    const w = await backlog(10_000, 300)
    w.target.reply = busy(600)
    const writes: number[] = []
    for (let pause = 0; pause < 3; pause++) {
      w.clock.now = pausedUntil(w.db, w.hook)!
      writes.push(await w.runTick())
      w.clock.now += MINUTE
      writes.push(await w.runTick())
    }
    expect(w.keys.length).toBe(4)
    expect(countOf(w.db, "status = 'pending'")).toBe(10_001)
    expect(Math.max(...writes)).toBeLessThanOrEqual(WRITES_PER_TICK)
  }, 60_000)
})

describe("宛先が直った後", () => {
  test("溜まった pending を、Event の順に全部送る", async () => {
    const w = await backlog(40, 300)
    w.target.reply = ok
    w.clock.now = pausedUntil(w.db, w.hook)!
    const writes: number[] = []
    for (let i = 0; i < 30 && countOf(w.db, "status IN ('waiting', 'pending', 'sending')") > 0; i++) {
      writes.push(await w.runTick())
      w.clock.now += MINUTE
    }
    const sent = w.db.query("SELECT id FROM executions WHERE status = 'sent' ORDER BY event_id").all() as { id: string }[]
    expect(sent.length).toBe(41)
    expect(w.keys.slice(1)).toEqual(sent.map((s) => s.id))
    expect(new Set(w.keys.slice(1)).size).toBe(41)
    expect(countOf(w.db, "status <> 'sent'")).toBe(0)
  })

  test("溜まった数が1時間の上限を超えれば、今までどおり上限まで送ってから Hook を止め、残りを取り消す", async () => {
    const w = await backlog(30, 20)
    w.target.reply = ok
    w.clock.now = pausedUntil(w.db, w.hook)!
    for (let i = 0; i < 15; i++) {
      await w.runTick()
      w.clock.now += MINUTE
    }
    // 429 を受けた1件目は、始めたのが1時間より前なので上限に数えない
    expect(w.keys.length - 1).toBe(21)
    expect(w.db.query("SELECT enabled, stopped_reason AS reason FROM hooks").get()).toEqual({ enabled: 0, reason: "hourly_limit" })
    expect([countOf(w.db, "status = 'sent'"), countOf(w.db, "status = 'cancelled' AND error_code = 'hourly_limit'")]).toEqual([21, 10])
  })
})
