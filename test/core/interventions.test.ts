import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { dispatch } from "../../src/core/hooks/dispatch"
import { createHook } from "../../src/core/hooks/store"
import type { HookDeps } from "../../src/core/hooks/types"
import { ANSWER_WITHIN_MS, CLOSED_PER_TICK, closeDue, openAfterResult, openApproval } from "../../src/core/interventions"
import type { Executor, Statement } from "../../src/core/types"
import { migratedExecutor } from "../helpers/sqlite"

const NOW = Date.parse("2026-12-17T00:00:00.123Z")
const LATER = NOW + ANSWER_WITHIN_MS
const WAIT_FOR_PERSON = "UPDATE executions SET status = 'waiting', approval = 'pending', due_at = ?1, expires_at = ?1 WHERE id = ?2"

const deps: HookDeps = { targets: {}, secrets: {}, readers: {}, boundaries: {}, fetch: () => Promise.reject(new Error("送らない")), now: () => NOW, log: () => {} }

const counts = async (exec: Executor, statements: Statement[]) => (await exec.batch(statements)).map((r) => r.changes)

async function execution(depth = 0): Promise<{ db: Database; exec: Executor; id: string; hookId: string }> {
  const { db, exec } = migratedExecutor()
  const created = await createHook(exec, { definition: { name: "頼む", trigger: { event: "a.b" }, conditions: [], action: { type: "http", target: "a", method: "POST", path: "/runs" } }, enabled: true, createdBy: null }, NOW)
  if (!created.ok) throw new Error(created.error)
  db.prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at, depth) VALUES ('a', 'a.b', 'k', 'a:1', ?, ?, ?)").run(NOW, NOW, depth)
  await dispatch(exec, deps)
  const { id } = db.query("SELECT id FROM executions").get() as { id: string }
  return { db, exec, id, hookId: created.hook.id }
}

async function waiting() {
  const made = await execution()
  made.db.prepare(WAIT_FOR_PERSON).run(LATER, made.id)
  return made
}

/** 結果の Event を書く文は #61 が作るので、ここでは行だけを入れる */
async function ended(eventKey = "a:/runs/7:needs_input") {
  const made = await execution(2)
  made.db.prepare("UPDATE executions SET status = 'sent', run_id = '7', run_state = 'needs_input', result = ? WHERE id = ?").run(JSON.stringify({ url: "https://a.example.com/t/7", artifactUrls: ["https://a.example.com/pr/1"], error: null, checkError: null }), made.id)
  made.db.prepare("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, cause_execution_id, depth) VALUES ('execution', 'execution.needs_input', ?, ?, ?, ?, 3)").run(eventKey, NOW, NOW, made.id)
  return made
}

const rowsOf = (db: Database) => db.query("SELECT * FROM interventions ORDER BY id").all() as Record<string, unknown>[]
const eventsOf = (db: Database) =>
  (db.query("SELECT type, dedup_key, resource_id, actor, occurred_at, received_at, after, payload, cause_execution_id, depth FROM observation_events WHERE source = 'intervention' ORDER BY id").all() as { type: string; dedup_key: string; after: string }[]).map((e) => ({ ...e, after: JSON.parse(e.after) }) as Record<string, unknown> & { type: string; after: Record<string, unknown> })

describe("openApproval", () => {
  test("承認待ちの実行に、介入と intervention.requested を1つずつ作る。重ねて流しても増えない", async () => {
    const { db, exec, id, hookId } = await waiting()
    expect(await counts(exec, openApproval(id, NOW))).toEqual([1, 1])
    expect(await counts(exec, openApproval(id, NOW + 5))).toEqual([0, 0])
    expect(rowsOf(db)).toEqual([
      { id: `${id}:approval`, execution_id: id, kind: "approval", status: "pending", question: null, decision: null, text: null, responded_by: null, responded_at: null, created_at: NOW, expires_at: LATER },
    ])
    expect(eventsOf(db)).toEqual([
      {
        type: "intervention.requested",
        dedup_key: `${id}:approval:requested:${NOW}`,
        resource_id: "a:1",
        actor: null,
        occurred_at: NOW,
        received_at: NOW,
        after: { interventionId: `${id}:approval`, kind: "approval", question: null, expiresAt: new Date(LATER).toISOString(), executionId: id, hookId, hookName: "頼む", runId: null, url: null, artifactUrls: [] },
        payload: null,
        cause_execution_id: id,
        depth: 1,
      },
    ])
  })

  test("承認待ちでない実行には、何も作らない", async () => {
    const { db, exec, id } = await execution()
    expect(await counts(exec, openApproval(id, NOW))).toEqual([0, 0])
    db.exec("UPDATE executions SET status = 'waiting'")
    expect(await counts(exec, openApproval(id, NOW))).toEqual([0, 0])
    db.exec("UPDATE executions SET status = 'cancelled', approval = 'pending'")
    expect(await counts(exec, openApproval(id, NOW))).toEqual([0, 0])
    expect(rowsOf(db)).toEqual([])
  })

  test("送り直しで期限が変わったら、前の答えを消して頼み直し、別の Event にする", async () => {
    const { db, exec, id } = await waiting()
    await exec.batch(openApproval(id, NOW))
    db.exec("UPDATE interventions SET status = 'expired', decision = 'reject', text = 'x', responded_by = 'owner@example.com', responded_at = 1")
    db.prepare(WAIT_FOR_PERSON).run(LATER + 1_000, id)
    expect(await counts(exec, openApproval(id, NOW + 1_000))).toEqual([1, 1])
    expect(rowsOf(db)).toMatchObject([{ status: "pending", decision: null, text: null, responded_by: null, responded_at: null, created_at: NOW + 1_000, expires_at: LATER + 1_000 }])
    expect(eventsOf(db).map((e) => e.after.expiresAt)).toEqual([LATER, LATER + 1_000].map((ms) => new Date(ms).toISOString()))
  })
})

describe("openAfterResult", () => {
  const eventKey = "a:/runs/7:needs_input"

  test("この実行が書いた結果の Event があれば、期限が7日後の介入と intervention.requested を作る", async () => {
    const { db, exec, id } = await ended(eventKey)
    const statements = openAfterResult({ executionId: id, kind: "question", question: "どちらにするか", eventKey }, NOW)
    expect(await counts(exec, statements)).toEqual([1, 1])
    expect(await counts(exec, statements)).toEqual([0, 0])
    expect(rowsOf(db)).toMatchObject([{ id: `${id}:question`, execution_id: id, kind: "question", status: "pending", question: "どちらにするか", created_at: NOW, expires_at: LATER }])
    expect(eventsOf(db)).toMatchObject([
      { dedup_key: `${id}:question:requested:${NOW}`, depth: 3, after: { kind: "question", question: "どちらにするか", runId: "7", url: "https://a.example.com/t/7", artifactUrls: ["https://a.example.com/pr/1"] } },
    ])
  })

  test("結果の Event を先に別の実行が書いていれば、何も作らない", async () => {
    const { db, exec, id } = await ended(eventKey)
    db.exec("UPDATE observation_events SET cause_execution_id = 'h_other:1' WHERE source = 'execution'")
    expect(await counts(exec, openAfterResult({ executionId: id, kind: "review", question: null, eventKey }, NOW))).toEqual([0, 0])
    expect(await counts(exec, openAfterResult({ executionId: id, kind: "review", question: null, eventKey: "a:/runs/8:succeeded" }, NOW))).toEqual([0, 0])
    expect([rowsOf(db), eventsOf(db)]).toEqual([[], []])
  })
})

describe("closeDue", () => {
  test("期限ちょうどで expired にして intervention.expired を書き、1ミリ秒前は変えない", async () => {
    const { db, exec, id } = await waiting()
    await exec.batch(openApproval(id, NOW))
    expect(await counts(exec, closeDue(LATER - 1))).toEqual([0, 0])
    expect(await counts(exec, closeDue(LATER))).toEqual([1, 1])
    expect(await counts(exec, closeDue(LATER + 1))).toEqual([0, 0])
    expect(rowsOf(db)).toMatchObject([{ status: "expired", decision: null }])
    const [requested, expired] = eventsOf(db)
    expect(expired).toEqual({ ...requested, type: "intervention.expired", dedup_key: `${id}:approval:expired:${LATER}`, occurred_at: LATER, received_at: LATER })
  })

  test("実行が取り消された承認は cancelled にし、Event を書かない。送信の段が先に expired にした実行では書く", async () => {
    for (const [status, closed, events] of [["cancelled", "cancelled", 0], ["sent", "cancelled", 0], ["expired", "expired", 1]] as const) {
      const { db, exec, id } = await waiting()
      await exec.batch(openApproval(id, NOW))
      db.prepare("UPDATE executions SET status = ?").run(status)
      expect(await counts(exec, closeDue(LATER))).toEqual([events, 1])
      expect(rowsOf(db)).toMatchObject([{ status: closed }])
    }
  })

  test("質問と確認は、実行の状態に関わらず expired にする", async () => {
    const { db, exec, id } = await ended()
    await exec.batch(openAfterResult({ executionId: id, kind: "question", question: null, eventKey: "a:/runs/7:needs_input" }, NOW))
    expect(await counts(exec, closeDue(LATER))).toEqual([1, 1])
    expect(rowsOf(db)).toMatchObject([{ status: "expired" }])
    expect(eventsOf(db).map((e) => e.type)).toEqual(["intervention.requested", "intervention.expired"])
  })

  test(`1回に閉じるのは、期限の早い順に ${CLOSED_PER_TICK} 件まで。Event も同じ行だけ`, async () => {
    const { db, exec, id } = await ended()
    const add = db.prepare("INSERT INTO interventions (id, execution_id, kind, status, created_at, expires_at) VALUES (?, ?, 'question', 'pending', 0, ?)")
    for (let i = 0; i < CLOSED_PER_TICK + 2; i++) add.run(`x${i}`, id, 1_000 - i)
    expect(await counts(exec, closeDue(NOW))).toEqual([CLOSED_PER_TICK, CLOSED_PER_TICK])
    expect(db.query("SELECT id FROM interventions WHERE status = 'pending' ORDER BY id").all()).toEqual([{ id: "x0" }, { id: "x1" }])
    expect(await counts(exec, closeDue(NOW))).toEqual([2, 2])
  })
})

test("expiresAt は、どのミリ秒でも Date の toISOString と同じ文字になる", async () => {
  const { db, exec, id } = await ended()
  const times = Array.from({ length: 2_000 }, (_, i) => NOW + i * 86_399_777 + (i % 1_000))
  const add = db.prepare("INSERT INTO interventions (id, execution_id, kind, status, created_at, expires_at) VALUES (?, ?, 'question', 'pending', 0, ?)")
  times.forEach((ms, i) => add.run(`t${i}`, id, ms))
  for (let i = 0; i < times.length; i += CLOSED_PER_TICK) await exec.batch(closeDue(Number.MAX_SAFE_INTEGER))
  expect(eventsOf(db).map((e) => e.after.expiresAt).sort()).toEqual(times.map((ms) => new Date(ms).toISOString()).sort())
})

describe("行が増えても、表を全部読まない", () => {
  const { db } = migratedExecutor()
  const COUNT = 20_000
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${COUNT})
    INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, created_at, updated_at) SELECT 'e' || i, 'h', 1, i, 0, 'sent', 1, 3, i, i, i, i FROM n`)
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${COUNT})
    INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at) SELECT 'a', 'a.b', i, i, i FROM n`)
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${COUNT})
    INSERT INTO interventions (id, execution_id, kind, status, created_at, expires_at) SELECT 'e' || i || ':question', 'e' || i, 'question', iif(i % 4 = 0, 'pending', 'resolved'), i, i FROM n`)
  const statements: [string, Statement][] = [
    ...openApproval("e1", NOW).map((s, i): [string, Statement] => [`openApproval の${i + 1}つ目`, s]),
    ...openAfterResult({ executionId: "e1", kind: "review", question: null, eventKey: "k" }, NOW).map((s, i): [string, Statement] => [`openAfterResult の${i + 1}つ目`, s]),
    ...closeDue(NOW).map((s, i): [string, Statement] => [`closeDue の${i + 1}つ目`, s]),
  ]
  for (const analyzed of [false, true]) {
    test(`ANALYZE ${analyzed ? "あり" : "なし"}`, () => {
      if (analyzed) db.exec("ANALYZE")
      for (const [name, { sql, params }] of statements) {
        const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail)
        expect({ name, searched: plan.some((d) => d.startsWith("SEARCH ")), scans: plan.filter((d) => d.startsWith("SCAN ")) }).toEqual({ name, searched: true, scans: [] })
      }
    })
  }
})
