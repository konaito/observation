import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { dispatch, prepareWaiting } from "../../src/core/hooks/dispatch"
import { createHook, retryExecution, updateHook } from "../../src/core/hooks/store"
import type { HookDefinition, HookDeps } from "../../src/core/hooks/types"
import {
  ANSWER_WITHIN_MS,
  CLOSED_PER_TICK,
  closeDue,
  needsApproval,
  openAfterResult,
  openApproval,
  readIntervention,
  readInterventions,
  RECENT_INTERVENTIONS,
  respond,
  type Decision,
} from "../../src/core/interventions"
import { purgeExpired } from "../../src/core/retention"
import type { Executor, Statement } from "../../src/core/types"
import { showAll } from "../helpers/boundaries"
import { migratedExecutor, sqliteExecutor } from "../helpers/sqlite"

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

/** 結果の Event を書く文は test/core/hooks/track.test.ts が見るので、ここでは行だけを入れる */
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

const PERSON = "owner@example.com"
const DAY = 86_400_000
const answer = (exec: Executor, id: string, decision: Decision, at: number, who: string | null = PERSON, text: string | null = null) => respond(exec, id, { decision, text, respondedBy: who }, at)
const executionOf = (db: Database) => db.query("SELECT status, approval, due_at, expires_at, error_code, finished_at, updated_at FROM executions").get() as Record<string, unknown>

async function asking() {
  const made = await waiting()
  await made.exec.batch(openApproval(made.id, NOW))
  return { ...made, approvalId: `${made.id}:approval` }
}

async function questioned(kind: "question" | "review" = "question") {
  const eventKey = "a:/runs/7:needs_input"
  const made = await ended(eventKey)
  await made.exec.batch(openAfterResult({ executionId: made.id, kind, question: kind === "question" ? "どちらにするか" : null, eventKey }, NOW))
  return { ...made, interventionId: `${made.id}:${kind}` }
}

describe("needsApproval", () => {
  const definition = (target: string, approval?: boolean): HookDefinition => ({
    name: "x",
    trigger: { event: "a.b" },
    conditions: [],
    action: { type: "http", target, method: "POST", path: "/" },
    ...(approval === undefined ? {} : { policy: { approval } }),
  })
  const targets = { gate: { origin: "https://gate.example.com", approval: true }, open: { origin: "https://open.example.com", approval: false }, plain: { origin: "https://plain.example.com" } }
  test("Hook の policy.approval か、宛先の approval が true なら要る。Hook の側の false では、宛先の承認を外せない", () => {
    expect(
      [definition("gate"), definition("gate", false), definition("open"), definition("open", true), definition("plain"), definition("plain", false), definition("missing")].map((d) => needsApproval(d, targets, null)),
    ).toEqual([true, true, false, true, false, false, false])
  })
})

describe("respond", () => {
  test("approve は実行を pending にし、送る期限を24時間後に延ばす。intervention.resolved は深さ0で、答えた人を actor に入れる", async () => {
    const { db, exec, id, approvalId, hookId } = await asking()
    const at = NOW + 5
    const answered = await answer(exec, approvalId, "approve", at, PERSON, "よい")
    expect(answered).toMatchObject({ ok: true, intervention: { status: "resolved", decision: "approve", text: "よい", respondedBy: PERSON, respondedAt: at } })
    expect(executionOf(db)).toEqual({ status: "pending", approval: "approved", due_at: at, expires_at: at + DAY, error_code: null, finished_at: null, updated_at: at })
    expect(eventsOf(db)[1]).toEqual({
      type: "intervention.resolved",
      dedup_key: `${approvalId}:resolved:${at}`,
      resource_id: "a:1",
      actor: PERSON,
      occurred_at: at,
      received_at: at,
      after: { interventionId: approvalId, kind: "approval", question: null, executionId: id, hookId, hookName: "頼む", runId: null, url: null, artifactUrls: [], decision: "approve", text: "よい" },
      payload: null,
      cause_execution_id: id,
      depth: 0,
    })
  })

  test("reject は実行を cancelled（rejected_by_person）にする", async () => {
    const { db, exec, approvalId } = await asking()
    expect(await answer(exec, approvalId, "reject", NOW + 5)).toMatchObject({ ok: true, intervention: { status: "resolved", decision: "reject" } })
    expect(executionOf(db)).toMatchObject({ status: "cancelled", approval: "rejected", error_code: "rejected_by_person", finished_at: NOW + 5, expires_at: LATER })
  })

  test("止めた Hook の承認が後から cancelled に読めても、承認が先なら pending の実行は paused_until まで待つ", async () => {
    const { db, exec, approvalId } = await asking()
    db.exec(`UPDATE hooks SET paused_until = ${NOW + 1_000}`)
    await answer(exec, approvalId, "approve", NOW + 5)
    expect(executionOf(db)).toMatchObject({ status: "pending", due_at: NOW + 1_000 })
  })

  for (const order of [
    ["approve", "reject"],
    ["reject", "approve"],
    ["approve", "approve"],
  ] as const)
    test(`2人が同時に答えると先の1人だけが通り、後の人には409と先の答えが返る（${order.join("、")}）`, async () => {
      const { db, exec, approvalId } = await asking()
      const [first, second] = await Promise.all([answer(exec, approvalId, order[0], NOW + 5, "a@example.com"), answer(exec, approvalId, order[1], NOW + 5, "b@example.com")])
      expect(first).toMatchObject({ ok: true })
      expect(second).toMatchObject({ ok: false, status: 409, error: "もう答えがある", intervention: { status: "resolved", decision: order[0], respondedBy: "a@example.com" } })
      expect(executionOf(db).approval).toBe(order[0] === "approve" ? "approved" : "rejected")
      expect(eventsOf(db).filter((e) => e.type === "intervention.resolved").map((e) => e.actor)).toEqual(["a@example.com"])
    })

  test("質問に2人が同時に答えても、先の1人の答えだけが残る。後の人には409と先の答えが返る", async () => {
    const { db, exec, interventionId } = await questioned()
    const [first, second] = await Promise.all([
      answer(exec, interventionId, "answer", NOW + 5, "a@example.com", "Aにする"),
      answer(exec, interventionId, "answer", NOW + 5, "b@example.com", "Bにする"),
    ])
    expect(first).toMatchObject({ ok: true })
    expect(second).toMatchObject({ ok: false, status: 409, intervention: { text: "Aにする", respondedBy: "a@example.com" } })
    expect(rowsOf(db)).toMatchObject([{ text: "Aにする", responded_by: "a@example.com" }])
    expect(eventsOf(db).filter((e) => e.type === "intervention.resolved").map((e) => e.after.text)).toEqual(["Aにする"])
  })

  test("期限の1ミリ秒前は答えられ、期限ちょうどは409。承認でも質問でも同じ", async () => {
    const opened = async (kind: "approval" | "question") => {
      if (kind === "approval") {
        const made = await asking()
        return { exec: made.exec, id: made.approvalId, decision: "approve" as const }
      }
      const made = await questioned()
      return { exec: made.exec, id: made.interventionId, decision: "dismiss" as const }
    }
    for (const kind of ["approval", "question"] as const)
      for (const [at, ok] of [
        [LATER - 1, true],
        [LATER, false],
      ] as const) {
        const { exec, id, decision } = await opened(kind)
        const answered = await answer(exec, id, decision, at)
        expect({ kind, before: LATER - at, ok: answered.ok, error: answered.ok ? null : answered.error }).toEqual({ kind, before: LATER - at, ok, error: ok ? null : "期限が切れた" })
      }
  })

  test("Hook を止めた後の承認は409で、実行も Event も変えない", async () => {
    const { db, exec, approvalId, hookId } = await asking()
    await updateHook(exec, hookId, { version: 1, enabled: false, createdBy: null }, NOW + 1)
    const before = [executionOf(db), eventsOf(db).length]
    expect(await answer(exec, approvalId, "approve", NOW + 5)).toMatchObject({ ok: false, status: 409, error: "実行が取り消された", intervention: { status: "cancelled" } })
    expect([executionOf(db), eventsOf(db).length]).toEqual(before)
  })

  test("種類に合わない decision と、text の無い answer は400で、何も書かない。無い id は404", async () => {
    const { db, approvalId } = await asking()
    const q = await questioned()
    for (const [made, id, decision, text, path] of [
      [db, approvalId, "answer", "x", "decision"],
      [db, approvalId, "dismiss", null, "decision"],
      [q.db, q.interventionId, "approve", null, "decision"],
      [q.db, q.interventionId, "answer", null, "text"],
      [q.db, q.interventionId, "answer", " \n ", "text"],
    ] as const) {
      const own = sqliteExecutor(made)
      const result = await answer(own, id, decision, NOW + 5, PERSON, text)
      expect(result).toMatchObject({ ok: false, status: 400, path })
      expect(rowsOf(made).every((r) => r.status === "pending")).toBe(true)
    }
    expect(await answer(sqliteExecutor(db), "h_none:1:approval", "approve", NOW)).toEqual({ ok: false, status: 404, error: "その id の介入は無い", intervention: null })
  })

  test("質問に answer すると、文と人を Event に入れる。実行は変えない", async () => {
    const { db, exec, interventionId, id } = await questioned()
    const before = executionOf(db)
    expect(await answer(exec, interventionId, "answer", NOW + 5, PERSON, "Aにする")).toMatchObject({ ok: true, intervention: { status: "resolved", decision: "answer", text: "Aにする" } })
    expect(executionOf(db)).toEqual(before)
    expect(eventsOf(db).at(-1)).toMatchObject({
      type: "intervention.resolved",
      actor: PERSON,
      depth: 0,
      after: { kind: "question", question: "どちらにするか", decision: "answer", text: "Aにする", executionId: id, runId: "7", url: "https://a.example.com/t/7", artifactUrls: ["https://a.example.com/pr/1"] },
    })
  })

  test("確認は approve と reject で答える。手元で確認を飛ばしたとき（答えた人が null）も答えられ、actor は null", async () => {
    const { db, exec, interventionId } = await questioned("review")
    expect(await answer(exec, interventionId, "answer", NOW + 5, null, "x")).toMatchObject({ ok: false, status: 400 })
    expect(await answer(exec, interventionId, "reject", NOW + 5, null)).toMatchObject({ ok: true, intervention: { decision: "reject", respondedBy: null } })
    expect(eventsOf(db).at(-1)).toMatchObject({ type: "intervention.resolved", actor: null, after: { kind: "review", decision: "reject" } })
  })
})

describe("readInterventions と readIntervention", () => {
  async function several() {
    const made = await asking()
    const { db, id } = made
    const add = db.prepare("INSERT INTO interventions (id, execution_id, kind, status, question, created_at, expires_at) VALUES (?, ?, 'question', ?, NULL, ?, ?)")
    add.run("q-soon", id, "pending", NOW + 1, NOW + 100)
    add.run("q-past", id, "pending", NOW + 2, NOW)
    add.run("q-done", id, "resolved", NOW + 3, LATER)
    return made
  }
  const ids = async (exec: Executor, status: Parameters<typeof readInterventions>[1]["status"], limit = 50) => (await readInterventions(exec, { status, limit }, NOW)).map((i) => [i.id, i.status])

  test("pending は期限の近い順で、期限の過ぎた行と、取り消された実行の承認を返さない", async () => {
    const { db, exec, approvalId } = await several()
    expect(await ids(exec, "pending")).toEqual([
      ["q-soon", "pending"],
      [approvalId, "pending"],
    ])
    expect(await ids(exec, "pending", 1)).toEqual([["q-soon", "pending"]])
    db.exec("UPDATE executions SET status = 'cancelled'")
    expect(await ids(exec, "pending")).toEqual([["q-soon", "pending"]])
  })

  test("ほかの status は、新しい順に、読むときの状態で絞る。all は全部", async () => {
    const { db, exec, approvalId } = await several()
    db.exec("UPDATE executions SET status = 'cancelled'")
    expect(await ids(exec, "all")).toEqual([
      ["q-done", "resolved"],
      ["q-past", "expired"],
      ["q-soon", "pending"],
      [approvalId, "cancelled"],
    ])
    expect(await ids(exec, "expired")).toEqual([["q-past", "expired"]])
    expect(await ids(exec, "cancelled")).toEqual([[approvalId, "cancelled"]])
    expect(await ids(exec, "resolved")).toEqual([["q-done", "resolved"]])
    db.exec("UPDATE executions SET status = 'expired'")
    expect(await ids(exec, "expired")).toEqual([
      ["q-past", "expired"],
      [approvalId, "expired"],
    ])
  })

  test(`pending のほかは、新しい ${RECENT_INTERVENTIONS} 件の中だけを見る`, async () => {
    const { db, exec } = await several()
    const add = db.prepare("INSERT INTO interventions (id, execution_id, kind, status, created_at, expires_at) VALUES (?, 'x', 'question', 'pending', 0, ?)")
    db.transaction(() => {
      for (let i = 0; i < RECENT_INTERVENTIONS - 1; i++) add.run(`n${i}`, LATER)
    })()
    expect((await ids(exec, "resolved")).length).toBe(1)
    add.run("last", LATER)
    expect((await ids(exec, "resolved")).length).toBe(0)
  })

  test("1件の形。承認には送る要求が入り、題は Hook の名前と Resource の題をつなぐ", async () => {
    const { db, exec, id, approvalId, hookId } = await asking()
    db.exec("INSERT INTO resources (id, source, type, external_id, title, url, state, data, updated_at, observed_at) VALUES ('a:1', 'a', 'issue', '1', 'ログインできない', 'https://a.example.com/issues/1', 'open', '{}', 0, 0)")
    db.prepare("UPDATE executions SET request = ? WHERE id = ?").run(JSON.stringify({ target: "a", method: "POST", path: "/runs", headers: {}, body: { n: 1 }, acceptStatus: [] }), id)
    expect(await readIntervention(exec, approvalId, NOW)).toEqual({
      id: approvalId,
      kind: "approval",
      status: "pending",
      title: "頼む: ログインできない",
      question: null,
      executionId: id,
      hook: { id: hookId, name: "頼む", version: 1, currentVersion: 1 },
      resource: { id: "a:1", source: "a", title: "ログインできない", url: "https://a.example.com/issues/1" },
      request: { target: "a", method: "POST", path: "/runs", headers: {}, body: { n: 1 }, acceptStatus: [] },
      runId: null,
      runState: null,
      sessionUrl: null,
      artifactUrls: [],
      createdAt: NOW,
      expiresAt: LATER,
      decision: null,
      text: null,
      respondedBy: null,
      respondedAt: null,
    })
    expect(await readIntervention(exec, "nothing", NOW)).toBe(null)
  })

  test("質問には要求を入れず、相手の仕事の URL と成果物を入れる。Resource の行が無ければ、題は Hook の名前だけ", async () => {
    const { exec, interventionId } = await questioned()
    expect(await readIntervention(exec, interventionId, NOW)).toMatchObject({
      title: "頼む",
      question: "どちらにするか",
      resource: { id: "a:1", source: "a", title: null, url: null },
      request: null,
      runId: "7",
      runState: "needs_input",
      sessionUrl: "https://a.example.com/t/7",
      artifactUrls: ["https://a.example.com/pr/1"],
    })
  })
})

describe("きっかけの Event が保持期間を過ぎて消えた後", () => {
  const PURGED_AT = NOW + 2 * 24 * 60 * 60_000
  const purge = async (db: Database, exec: Executor) => {
    await purgeExpired(exec, [{ source: "a", retentionDays: 1 }], PURGED_AT)
    expect(db.query("SELECT count(*) AS n FROM observation_events WHERE source = 'a'").get()).toEqual({ n: 0 })
  }

  test("承認も、結果の後の介入も作れて、intervention.requested を1つずつ書く", async () => {
    const approval = await waiting()
    await purge(approval.db, approval.exec)
    expect(await counts(approval.exec, openApproval(approval.id, PURGED_AT))).toEqual([1, 1])
    expect(eventsOf(approval.db)).toMatchObject([{ type: "intervention.requested", resource_id: null, cause_execution_id: approval.id, depth: 1, after: { kind: "approval", hookName: "頼む" } }])

    const question = await ended("a:/runs/7:needs_input")
    await purge(question.db, question.exec)
    expect(await counts(question.exec, openAfterResult({ executionId: question.id, kind: "question", question: "どちらにするか", eventKey: "a:/runs/7:needs_input" }, PURGED_AT))).toEqual([1, 1])
    expect(eventsOf(question.db)).toMatchObject([{ type: "intervention.requested", resource_id: null, cause_execution_id: question.id, depth: 3, after: { kind: "question", question: "どちらにするか", runId: "7" } }])
  })

  test.each([
    ["承認", async () => asking().then((made) => ({ ...made, interventionId: made.approvalId })), "approve", null],
    ["質問", questioned, "answer", "左"],
  ] as const)("%sは、期限が来れば intervention.expired を、人が答えれば intervention.resolved を1つ書き、一覧にも1件の読み取りにも出る", async (_, make, decision, text) => {
    const expiring = await make()
    await purge(expiring.db, expiring.exec)
    expect(await counts(expiring.exec, closeDue(LATER))).toEqual([1, 1])
    expect(eventsOf(expiring.db).filter((e) => e.type === "intervention.expired")).toMatchObject([{ resource_id: null, cause_execution_id: expiring.id }])
    expect((await readInterventions(expiring.exec, { status: "expired", limit: 50 }, LATER)).map((i) => i.id)).toEqual([expiring.interventionId])

    const { db, exec, id, interventionId } = await make()
    await purge(db, exec)
    const shown = { id: interventionId, status: "pending", title: "頼む", executionId: id, resource: null }
    expect(await readInterventions(exec, { status: "pending", limit: 50 }, PURGED_AT)).toMatchObject([shown])
    expect(await readIntervention(exec, interventionId, PURGED_AT)).toMatchObject(shown)
    expect(await respond(exec, interventionId, { decision, text, respondedBy: "owner@example.com" }, PURGED_AT)).toMatchObject({ ok: true, intervention: { id: interventionId, status: "resolved", decision, text, resource: null } })
    expect(eventsOf(db).filter((e) => e.type === "intervention.resolved")).toMatchObject([{ resource_id: null, actor: "owner@example.com", cause_execution_id: id, depth: 0, after: { decision, text } }])
    expect((await readInterventions(exec, { status: "all", limit: 50 }, PURGED_AT)).map((i) => [i.id, i.status])).toEqual([[interventionId, "resolved"]])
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

  test("答える、読む、retry、クールダウン、待った後の承認、run の文も", async () => {
    const seen: Statement[] = []
    const small = migratedExecutor()
    const capture: Executor = { batch: (statements) => (seen.push(...statements), small.exec.batch(statements)) }
    const clock = { t: NOW }
    const deps: HookDeps = {
      targets: { gate: { origin: "https://gate.example.com", approval: true } },
      secrets: {},
      readers: {},
      boundaries: showAll(["a"]),
      fetch: () => Promise.reject(new Error("送らない")),
      now: () => clock.t,
      log: () => {},
    }
    const definition = (delayMinutes?: number): HookDefinition => ({
      name: "x",
      trigger: { event: "a.b", ...(delayMinutes ? { delayMinutes } : {}) },
      conditions: [],
      action: { type: "http", target: "gate", method: "POST", path: "/runs" },
      policy: { cooldownMinutes: 5 },
    })
    for (const delay of [undefined, 1]) await createHook(small.exec, { definition: definition(delay), enabled: true, createdBy: null }, NOW - 1)
    small.db.prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at) VALUES ('a', 'a.b', 'k', 'a:1', ?, ?)").run(NOW, NOW)
    await dispatch(capture, deps)
    clock.t += 60_000
    await prepareWaiting(capture, deps)
    const [first] = await readInterventions(capture, { status: "pending", limit: 50 }, clock.t)
    for (const status of ["resolved", "all"] as const) await readInterventions(capture, { status, limit: 50 }, clock.t)
    await answer(capture, first.id, "reject", clock.t)
    await retryExecution(capture, first.executionId, clock.t, deps.targets)
    const ours = seen.filter(({ sql }) => /interventions|cooldown|approval|json_each/.test(sql) && !sql.startsWith("INSERT INTO executions"))
    expect(ours.length).toBeGreaterThanOrEqual(14)
    // rowid の範囲は、上限の付いたもの（新しい1,000件）のほかは、古い行を全部たどるので断る
    const bounded = (d: string) => !/USING INTEGER PRIMARY KEY \(rowid<\?\)/.test(d)
    for (const analyzed of [false, true]) {
      if (analyzed) db.exec("ANALYZE")
      for (const { sql, params } of ours) {
        const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail)
        const scans = plan.filter((d) => (d.startsWith("SCAN ") && !d.startsWith("SCAN json_each")) || !bounded(d))
        expect({ analyzed, sql: sql.slice(0, 80), searched: plan.some((d) => d.startsWith("SEARCH ")), scans }).toEqual({ analyzed, sql: sql.slice(0, 80), searched: true, scans: [] })
        if (sql.includes("'cooldown'")) expect(plan).toContain("SEARCH x USING INDEX executions_hook_idx (hook_id=? AND created_at>?)")
      }
    }
  })
})
