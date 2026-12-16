import { describe, expect, test } from "bun:test"
import { readUsage, USAGE_WINDOW_MS } from "../../src/core/judgment"
import { migratedExecutor } from "../helpers/sqlite"

const now = 1_800_000_000_000
const call = (db: ReturnType<typeof migratedExecutor>["db"], id: string, at: number, cost: number, judgmentId: string | null = `h_1:${id}`) =>
  db.prepare("INSERT INTO ai_calls (id, judgment_id, hook_id, at, cost_nusd, state) VALUES (?, ?, 'h_1', ?, ?, 'calling')").run(id, judgmentId, at, cost)

describe("readUsage", () => {
  test("1回も呼んでいない導入先では、全部が0か null で、問い合わせは1回", async () => {
    const { exec } = migratedExecutor()
    let batches = 0
    const usage = await readUsage({ batch: (statements) => ((batches += 1), exec.batch(statements)) }, now)
    expect(usage).toEqual({ calls: 0, testCalls: 0, costNusd: 0, pausedUntil: null, stopped: null })
    expect(batches).toBe(1)
  })

  test("今から24時間の窓の中だけを数える。予約のままの額も、/test の分も入る", async () => {
    const { db, exec } = migratedExecutor()
    call(db, "old", now - USAGE_WINDOW_MS, 1_000_000)
    call(db, "edge", now - USAGE_WINDOW_MS + 1, 10)
    call(db, "new", now, 20)
    call(db, "test", now - 1, 300, null)
    expect(await readUsage(exec, now)).toMatchObject({ calls: 3, testCalls: 1, costNusd: 330 })
  })

  test("429 の止めは時刻が来るまで、鍵か設定の誤りの止めは外れるまで返す", async () => {
    const { db, exec } = migratedExecutor()
    db.prepare("INSERT INTO jobs (name, next_at, updated_at) VALUES ('judge', ?, 1)").run(now + 1)
    expect(await readUsage(exec, now)).toMatchObject({ pausedUntil: now + 1, stopped: null })
    expect(await readUsage(exec, now + 1)).toMatchObject({ pausedUntil: null, stopped: null })
    db.exec("UPDATE jobs SET next_at = NULL, stopped_reason = 'auth', stopped_at = 5")
    expect(await readUsage(exec, now)).toMatchObject({ pausedUntil: null, stopped: { reason: "auth", at: 5 } })
    db.exec("UPDATE jobs SET name = 'tick'")
    expect(await readUsage(exec, now)).toMatchObject({ stopped: null })
  })
})
