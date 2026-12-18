import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { boundariesForAi, type Boundaries } from "../../src/core/boundary"
import { dispatch, prepareWaiting } from "../../src/core/hooks/dispatch"
import { EXPIRED } from "../../src/core/hooks/send"
import { createHook, deleteHook, readExecution, retryExecution, runHook, updateHook } from "../../src/core/hooks/store"
import { tryHook } from "../../src/core/hooks/try"
import type { HookDefinition, HookDeps, HttpAction, Policy, Scope } from "../../src/core/hooks/types"
import { ANSWER_WITHIN_MS } from "../../src/core/interventions"
import { costCeiling, costOf, DATA_MAX_BYTES, nanoUsd, promptBytes, worstCost, type Judge, type JudgeAnswer, type JudgeInput, type JudgeLimits, type JudgeSettings } from "../../src/core/judge"
import {
  CLOSED_PER_TICK,
  JUDGE_ATTEMPTS_MAX,
  JUDGE_LEASE_MS,
  judgeInput,
  judgingDue,
  outcomeOf,
  readHookCalls,
  readUsage,
  REASON_MAX_CHARS,
  runJudgments,
  testCallsLeft,
  USAGE_WINDOW_MS,
  type JudgedInput,
} from "../../src/core/judgment"
import { JUDGMENT_INPUT_KEPT_MS } from "../../src/core/retention"
import type { Executor, Statement } from "../../src/core/types"
import { AI_LIMITS } from "../../src/judges/settings"
import { showAll } from "../helpers/boundaries"
import { migratedExecutor } from "../helpers/sqlite"

const now = 1_800_000_000_000
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const PRICE = { inputPerMTok: 0.1, outputPerMTok: 0.5 }
const USAGE = { inputTokens: 500, outputTokens: 40 }
const costly: JudgeAnswer = { kind: "answer", match: true, reason: "高い", stopReason: "end_turn", usage: { inputTokens: 1e7, outputTokens: 0 } }
const yes = (reason = "見積もりを求めている"): JudgeAnswer => ({ kind: "answer", match: true, reason, stopReason: "end_turn", usage: USAGE })
const no = (reason = "請求書の受け取りだけ"): JudgeAnswer => ({ kind: "answer", match: false, reason, stopReason: "end_turn", usage: USAGE })

const call = (db: Database, id: string, at: number, cost: number, judgmentId: string | null = `h_1:${id}`, hook = "h_1") =>
  db.prepare("INSERT INTO ai_calls (id, judgment_id, hook_id, at, cost_nusd, state) VALUES (?, ?, ?, ?, ?, 'calling')").run(id, judgmentId, hook, at, cost)

describe("testCallsLeft と readHookCalls", () => {
  test("3つの上限の残りのうち、いちばん少ないものを返す。0より下にしない。hookCalls が null なら Hook ごとの上限は見ない", () => {
    const limits = { testCallsPerDay: 20, callsPerDay: 300, callsPerHookPerDay: 50 }
    expect(testCallsLeft(limits, { calls: 0, testCalls: 0, hookCalls: 0 })).toEqual({ left: 20, by: "testCallsPerDay" })
    expect(testCallsLeft(limits, { calls: 295, testCalls: 0, hookCalls: 0 })).toEqual({ left: 5, by: "callsPerDay" })
    expect(testCallsLeft(limits, { calls: 48, testCalls: 0, hookCalls: 48 })).toEqual({ left: 2, by: "callsPerHookPerDay" })
    expect(testCallsLeft(limits, { calls: 48, testCalls: 0, hookCalls: null })).toEqual({ left: 20, by: "testCallsPerDay" })
    expect(testCallsLeft(limits, { calls: 310, testCalls: 25, hookCalls: 60 })).toEqual({ left: 0, by: "callsPerDay" })
  })

  test("readHookCalls は、その Hook の24時間の窓の中だけを数える。/test の分も入る", async () => {
    const { db, exec } = migratedExecutor()
    call(db, "old", now - USAGE_WINDOW_MS, 1)
    call(db, "edge", now - USAGE_WINDOW_MS + 1, 1)
    call(db, "test", now, 1, null)
    call(db, "other", now, 1, "h_2:x", "h_2")
    expect([await readHookCalls(exec, "h_1", now), await readHookCalls(exec, "h_2", now), await readHookCalls(exec, "h_3", now)]).toEqual([2, 1, 0])
  })
})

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

describe("outcomeOf（3.5の表）", () => {
  test.each([
    [yes(), 1, { kind: "done", outcome: "yes", errorCode: null }],
    [no(), 1, { kind: "done", outcome: "no", errorCode: "judged_no" }],
    [{ kind: "refused", stopReason: "refusal", usage: USAGE }, 1, { kind: "done", outcome: "refused", errorCode: "judge_refused" }],
    [{ kind: "malformed", detail: "x", stopReason: "max_tokens", usage: null }, 1, { kind: "done", outcome: "malformed", errorCode: "judge_malformed" }],
    [{ kind: "retry", detail: "503" }, 1, { kind: "again", afterMs: MINUTE }],
    [{ kind: "retry", detail: "503" }, 2, { kind: "again", afterMs: 5 * MINUTE }],
    [{ kind: "retry", detail: "503" }, JUDGE_ATTEMPTS_MAX, { kind: "done", outcome: "failed", errorCode: "judge_failed" }],
    [{ kind: "paused", until: now + 1, detail: "429" }, 1, { kind: "paused", until: now + 1 }],
    [{ kind: "broken", reason: "auth", detail: "401" }, 1, { kind: "stopped", reason: "auth" }],
    [{ kind: "broken", reason: "config", detail: "404" }, 1, { kind: "stopped", reason: "config" }],
  ] satisfies [JudgeAnswer, number, ReturnType<typeof outcomeOf>][])("%j の %i 回目は %j", (answer, attempts, settled) => {
    expect(outcomeOf(answer, attempts)).toEqual(settled)
  })
})

describe("judgeInput", () => {
  const boundaries = (rules: Boundaries) => boundariesForAi(rules, [])
  const scopeOf = (payload: unknown, resource: Scope["resource"] = null): Scope => ({
    event: { id: 1, source: "mail", type: "mail.received", after: { labels: ["INBOX"] }, payload: payload as Scope["event"]["payload"] },
    resource,
    hook: { id: "h_1", name: "x" },
    execution: { id: "h_1:1" },
  })
  const mail: Boundaries = {
    mail: {
      rules: [
        { path: "event.**", exposed: true, untrusted: false },
        { path: "event.payload.body", exposed: true, untrusted: true },
        { path: "event.payload.secret", exposed: false, untrusted: false },
      ],
      expose: [],
    },
  }
  const spec = (fields: string[]) => ({ question: "見積もりか", fields })

  test("fields の値だけを path の鍵で送り、未信頼の path を印にする", () => {
    const given = judgeInput(scopeOf({ subject: "件名", body: "本文", other: "送らない" }), spec(["event.payload.subject", "event.payload.body", "event.after.missing"]), boundaries(mail))
    expect(given).toEqual({
      ok: true,
      input: {
        question: "見積もりか",
        data: { "event.payload.subject": "件名", "event.payload.body": "本文", "event.after.missing": null },
        untrusted: ["event.payload.body"],
        truncated: [],
        bytes: promptBytes({ "event.payload.subject": "件名", "event.payload.body": "本文", "event.after.missing": null }),
        prompt: "v1",
      },
    })
  })

  test("上の path が未信頼の値を含めば、その path を印にする", () => {
    const given = judgeInput(scopeOf({ body: "本文" }), spec(["event.payload"]), boundaries(mail))
    expect(given.ok && given.input.untrusted).toEqual(["event.payload"])
  })

  test("出さない値を含む path と、決まりの無い source の値は送らない", () => {
    expect(judgeInput(scopeOf({ secret: "s" }), spec(["event.payload.secret"]), boundaries(mail))).toMatchObject({ ok: false, error: expect.stringContaining("event.payload.secret") })
    expect(judgeInput(scopeOf({ secret: "s", body: "b" }), spec(["event.payload"]), boundaries(mail))).toMatchObject({ ok: false, error: expect.stringContaining("出さない値がある") })
    for (const field of ["event.type", "event.id", "event.payload.body"]) expect(judgeInput(scopeOf({ body: "b" }), spec([field]), boundaries({}))).toMatchObject({ ok: false, error: expect.stringContaining("mail") })
    const resource = { id: "r:1", source: "other", type: "doc", state: "open" }
    expect(judgeInput(scopeOf({}, resource), spec(["resource.state"]), boundaries(mail))).toMatchObject({ ok: false, error: expect.stringContaining("other") })
    expect(judgeInput(scopeOf({}), spec(["resource.state"]), boundaries(mail))).toMatchObject({ ok: true, input: { data: { "resource.state": null } } })
  })

  test("data が8,192バイトを超えれば、長い値から後ろを切り、切った path を残す。文字列でない値は JSON の文字列にして切る", () => {
    const long = "<".repeat(3_000)
    const given = judgeInput(scopeOf({ subject: "短い", body: long, list: Array.from({ length: 2_000 }, (_, i) => i) }), spec(["event.payload.subject", "event.payload.body", "event.payload.list"]), boundaries(mail))
    if (!given.ok) throw new Error(given.error)
    expect(given.input.bytes).toBe(promptBytes(given.input.data))
    expect(given.input.bytes).toBeLessThanOrEqual(DATA_MAX_BYTES)
    expect(given.input.bytes).toBeGreaterThan(DATA_MAX_BYTES - 6)
    expect(given.input.data["event.payload.subject"]).toBe("短い")
    expect(given.input.truncated.length).toBeGreaterThan(0)
    for (const path of given.input.truncated) expect(typeof given.input.data[path]).toBe("string")
  })

  test("どの入力でも、data は上限に収まり、最悪の額は予約の額を超えない", () => {
    const pieces = ["a", "あ", "𠮷", "<", "&", "\u0000", "\ud800", "ÿ¼", "\n"]
    let seed = 7
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647
    for (let round = 0; round < 60; round++) {
      const fields = Array.from({ length: 1 + Math.floor(random() * 8) }, (_, i) => `event.payload.f${i}`)
      const payload = Object.fromEntries(
        fields.map((path, i) => {
          const text = Array.from({ length: Math.floor(random() * 6_000) }, () => pieces[Math.floor(random() * pieces.length)]).join("")
          return [path.slice("event.payload.".length), i % 3 === 2 ? { nested: [text, 1, null] } : text]
        }),
      )
      const question = Array.from({ length: 500 }, () => pieces[Math.floor(random() * pieces.length)]).join("")
      const given = judgeInput(scopeOf(payload), { question, fields }, boundaries(mail))
      if (!given.ok) throw new Error(given.error)
      expect(promptBytes(given.input.data)).toBeLessThanOrEqual(DATA_MAX_BYTES)
      expect(worstCost(given.input, PRICE)).toBeLessThanOrEqual(costCeiling(PRICE))
    }
  }, 15_000)
})

type Held = { input: JudgeInput; resolve: (answer: JudgeAnswer) => void }

/** 答えを試験から決める偽の Judge。answer を渡さなければ、resolve を呼ぶまで待つ */
function fakeJudge(answer?: (input: JudgeInput, n: number) => JudgeAnswer) {
  const calls: JudgeInput[] = []
  const held: Held[] = []
  const judge: Judge = {
    model: "fake-model",
    judge: (input) => {
      calls.push(input)
      if (answer) return Promise.resolve(answer(input, calls.length))
      return new Promise((resolve) => held.push({ input, resolve }))
    },
  }
  return { judge, calls, held }
}

const settingsOf = (judge: Judge, limits: Partial<JudgeLimits> = {}, fingerprint = { value: "fp-1" }): JudgeSettings => ({
  judge,
  price: PRICE,
  limits: { ...AI_LIMITS, ...limits },
  fingerprint: async () => fingerprint.value,
})

const JUDGE_CONDITION = { path: "judgment.match", op: "eq" as const, value: true, judge: { question: "追加の見積もりを求めているか", fields: ["event.after.title", "event.payload.body"] } }

const definitionOf = (over: Partial<HookDefinition> = {}, policy?: Policy): HookDefinition => ({
  name: "見積もりの依頼を知らせる",
  trigger: { event: "mail.received" },
  conditions: [{ path: "event.after.title", op: "exists" }, JUDGE_CONDITION],
  action: { type: "http", target: "notify", method: "POST", path: "/messages", body: { text: "{{event.after.title}}" } },
  ...(policy && { policy }),
  ...over,
})

async function world(options: { definition?: HookDefinition; judge?: JudgeSettings | null; boundaries?: Boundaries } = {}) {
  const { db, exec } = migratedExecutor()
  const clock = { t: now }
  const batches: Statement[][] = []
  const counted: Executor = { batch: (statements) => (batches.push(statements), exec.batch(statements)) }
  const rules = options.boundaries ?? showAll(["mail"])
  const fake = fakeJudge(() => yes())
  const deps: HookDeps = {
    targets: { notify: { origin: "https://notify.example.com" }, gate: { origin: "https://gate.example.com", approval: true } },
    secrets: {},
    readers: {},
    boundaries: rules,
    aiBoundaries: boundariesForAi(rules, []),
    judge: options.judge === undefined ? settingsOf(fake.judge) : options.judge,
    fetch: () => Promise.reject(new Error("送らない")),
    now: () => clock.t,
    log: () => {},
  }
  const created = await createHook(exec, { definition: options.definition ?? definitionOf(), enabled: true, createdBy: null }, now)
  if (!created.ok) throw new Error(created.error)
  const hookId = created.hook.id
  let keys = 0
  const event = (title: string | null = "追加の見積もり", resource: string | null = "mail:1", body = "本文") =>
    Number(
      db
        .prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at, after, payload) VALUES ('mail', 'mail.received', ?, ?, ?, ?, ?, ?)")
        .run(`k${++keys}`, resource, clock.t, clock.t, JSON.stringify(title === null ? {} : { title }), JSON.stringify({ body }))
        .lastInsertRowid,
    )
  const execution = (eventId: number, hook = hookId) =>
    db.query("SELECT status, error_code, approval, request, due_at, expires_at FROM executions WHERE id = ?").get(`${hook}:${eventId}`) as {
      status: string
      error_code: string | null
      approval: string | null
      request: string | null
      due_at: number
      expires_at: number
    } | null
  const judgment = (eventId: number, hook = hookId) =>
    db.query("SELECT state, outcome, input, request, reason, model, cost_nusd, attempts, due_at, error, finished_at FROM judgments WHERE execution_id = ?").get(`${hook}:${eventId}`) as {
      state: string
      outcome: string | null
      input: string | null
      request: string | null
      reason: string | null
      model: string | null
      cost_nusd: number | null
      attempts: number
      due_at: number
      error: string | null
      finished_at: number | null
    } | null
  const calls = () => db.query("SELECT id, judgment_id, hook_id, cost_nusd, state, model, input_tokens, error FROM ai_calls ORDER BY rowid").all() as { judgment_id: string | null; cost_nusd: number; state: string; error: string | null }[]
  const stopped = () => db.query("SELECT dedup_key, after FROM observation_events WHERE source = 'judgment' ORDER BY id").all() as { dedup_key: string; after: string }[]
  const job = () => db.query("SELECT next_at, stopped_reason, stopped_fingerprint FROM jobs WHERE name = 'judge'").get() as { next_at: number | null; stopped_reason: string | null; stopped_fingerprint: string | null } | null
  const due = async () => (await exec.batch([judgingDue(clock.t)]))[0].rows[0].due === 1
  return {
    db,
    exec,
    counted,
    batches,
    clock,
    deps,
    fake,
    hookId,
    event,
    execution,
    judgment,
    calls,
    stopped,
    job,
    due,
    dispatch: () => dispatch(exec, deps),
    judge: () => runJudgments(counted, deps),
    useJudge: (answer?: (input: JudgeInput, n: number) => JudgeAnswer, limits?: Partial<JudgeLimits>, fingerprint?: { value: string }) => {
      const replaced = fakeJudge(answer)
      deps.judge = settingsOf(replaced.judge, limits, fingerprint)
      return replaced
    },
  }
}

const REQUEST = { target: "notify", method: "POST", path: "/messages", headers: {}, body: { text: "追加の見積もり" }, acceptStatus: [] }

describe("判定待ちの行（3.3）", () => {
  test("決まった条件が当たった組は、要求を判定の行に置き、実行は request の無い waiting で待つ", async () => {
    const w = await world()
    const id = w.event()
    const skipped = w.event(null)
    await w.dispatch()
    const row = w.execution(id)
    expect(row).toMatchObject({ status: "waiting", approval: null, request: null })
    expect(row?.due_at).toBe(row?.expires_at)
    expect(w.execution(skipped)).toBe(null)
    const judged = w.judgment(id)
    expect(judged).toMatchObject({ state: "queued", outcome: null, attempts: 0, due_at: now })
    expect(JSON.parse(judged?.request ?? "")).toEqual(REQUEST)
    expect(JSON.parse(judged?.input ?? "")).toEqual({
      question: JUDGE_CONDITION.judge.question,
      data: { "event.after.title": "追加の見積もり", "event.payload.body": "本文" },
      untrusted: [],
      truncated: [],
      bytes: promptBytes({ "event.after.title": "追加の見積もり", "event.payload.body": "本文" }),
      prompt: "v1",
    })
  })

  test("判定待ちの行は、待つ Hook の段も、送り直しも拾わない", async () => {
    const w = await world()
    const id = w.event()
    await w.dispatch()
    w.clock.t += MINUTE
    await prepareWaiting(w.exec, w.deps)
    expect(w.execution(id)).toMatchObject({ status: "waiting", request: null })
    expect(await retryExecution(w.exec, `${w.hookId}:${id}`, w.clock.t, w.deps.targets)).toMatchObject({ ok: false, status: 409 })
  })

  test("delayMinutes の Hook は、待った後に resource の条件を見てから判定を待つ", async () => {
    const definition = definitionOf({ trigger: { event: "mail.received", delayMinutes: 5 }, conditions: [{ path: "resource.state", op: "eq", value: "open" }, JUDGE_CONDITION] })
    const w = await world({ definition })
    w.db.prepare("INSERT INTO resources (id, source, type, external_id, title, url, state, data, created_at, updated_at, observed_at) VALUES ('mail:1', 'mail', 'thread', '1', 't', 'u', 'open', '{}', 1, 1, 1)").run()
    const open = w.event()
    const closed = w.event("題", "mail:2")
    await w.dispatch()
    expect(w.judgment(open)).toBe(null)
    expect(w.execution(open)?.status).toBe("waiting")
    await w.judge()
    expect(w.fake.calls).toHaveLength(0)
    w.clock.t += 5 * MINUTE
    await prepareWaiting(w.exec, w.deps)
    expect(w.execution(open)).toMatchObject({ status: "waiting", request: null })
    expect(w.execution(open)?.due_at).toBe(w.execution(open)?.expires_at)
    expect(w.judgment(open)?.state).toBe("queued")
    expect(w.execution(closed)).toMatchObject({ status: "skipped", error_code: "condition" })
    expect(w.judgment(closed)).toBe(null)
  })

  test("fields に出さない値があれば、AI を呼ばずに skipped（judge_withheld）にし、判定の行に理由を残す", async () => {
    const rules: Boundaries = { mail: { rules: [{ path: "event.**", exposed: true, untrusted: false }, { path: "event.payload.body", exposed: false, untrusted: false }], expose: [] } }
    const w = await world({ boundaries: rules })
    const id = w.event()
    await w.dispatch()
    expect(w.execution(id)).toMatchObject({ status: "skipped", error_code: "judge_withheld", request: null })
    expect(w.judgment(id)).toMatchObject({ state: "done", outcome: "withheld", input: null, request: null, error: expect.stringContaining("event.payload.body") })
    await w.judge()
    expect(w.fake.calls).toHaveLength(0)
  })

  test("AI に渡さない source（aiBoundaries に無い）の Event は、type だけを読む fields でも judge_withheld にする", async () => {
    const w = await world({ definition: definitionOf({ conditions: [{ ...JUDGE_CONDITION, judge: { question: "q", fields: ["event.type"] } }] }) })
    w.deps.aiBoundaries = boundariesForAi(showAll(["mail"]), ["mail"])
    const id = w.event()
    await w.dispatch()
    expect(w.execution(id)).toMatchObject({ status: "skipped", error_code: "judge_withheld" })
  })

  test("aiBoundaries の無い deps では、どの source の値も渡さない", async () => {
    const w = await world()
    delete w.deps.aiBoundaries
    const id = w.event()
    await w.dispatch()
    expect(w.execution(id)).toMatchObject({ status: "skipped", error_code: "judge_withheld" })
  })
})

describe("答えの扱い（3.5の表）", () => {
  test("true なら、要求を写して pending にし、判定を yes で閉じ、送る要求を判定の行から消す", async () => {
    const w = await world()
    const id = w.event()
    await w.dispatch()
    await w.judge()
    expect(w.fake.calls).toHaveLength(1)
    expect(w.execution(id)).toMatchObject({ status: "pending", due_at: now })
    expect(JSON.parse(w.execution(id)?.request ?? "")).toEqual(REQUEST)
    const cost = costOf(USAGE, PRICE)
    expect(w.judgment(id)).toMatchObject({ state: "done", outcome: "yes", request: null, reason: "見積もりを求めている", model: "fake-model", cost_nusd: cost, attempts: 1, finished_at: now })
    expect(w.calls()).toMatchObject([{ judgment_id: `${w.hookId}:${id}`, cost_nusd: cost, state: "done", model: "fake-model", input_tokens: 500 }])
  })

  test("false、断られた、形が違う答えは、やり直さずに skipped にする", async () => {
    const cases: [JudgeAnswer, string, string][] = [
      [no(), "no", "judged_no"],
      [{ kind: "refused", stopReason: "refusal", usage: USAGE }, "refused", "judge_refused"],
      [{ kind: "malformed", detail: "キーが余る", stopReason: "end_turn", usage: USAGE }, "malformed", "judge_malformed"],
      [{ kind: "malformed", detail: "max_tokens で切れた", stopReason: "max_tokens", usage: null }, "malformed", "judge_malformed"],
    ]
    for (const [answer, outcome, errorCode] of cases) {
      const w = await world()
      w.useJudge(() => answer)
      const id = w.event()
      await w.dispatch()
      await w.judge()
      w.clock.t += 10 * MINUTE
      await w.judge()
      expect(w.execution(id)).toMatchObject({ status: "skipped", error_code: errorCode, request: null })
      expect(w.judgment(id)).toMatchObject({ state: "done", outcome, request: null, attempts: 1 })
      expect(w.calls()).toHaveLength(1)
    }
  })

  test("false の理由は300文字で切って残す。usage の無い答えは予約した額を費用に残す", async () => {
    const w = await world()
    w.useJudge(() => no("あ".repeat(400)))
    const id = w.event()
    await w.dispatch()
    await w.judge()
    expect(Array.from(w.judgment(id)?.reason ?? "").length).toBe(REASON_MAX_CHARS)
    const v = await world()
    v.useJudge(() => ({ kind: "malformed", detail: "読めない", stopReason: null, usage: null }))
    const other = v.event()
    await v.dispatch()
    await v.judge()
    expect(v.judgment(other)?.cost_nusd).toBe(costCeiling(PRICE))
  })

  test("時間切れと5xxは1分後と5分後の2回までやり直し、3回とも失敗したら judge_failed。費用は3回の合計を写す", async () => {
    const w = await world()
    const judge = w.useJudge(() => ({ kind: "retry", detail: "503" }))
    const id = w.event()
    await w.dispatch()
    await w.judge()
    expect(w.judgment(id)).toMatchObject({ state: "queued", attempts: 1, due_at: now + MINUTE, error: "503" })
    expect(w.execution(id)?.status).toBe("waiting")
    w.clock.t = now + MINUTE - 1
    expect(await w.due()).toBe(false)
    w.clock.t = now + MINUTE
    expect(await w.due()).toBe(true)
    await w.judge()
    expect(w.judgment(id)).toMatchObject({ state: "queued", attempts: 2, due_at: now + 6 * MINUTE })
    w.clock.t = now + 6 * MINUTE
    await w.judge()
    expect(judge.calls).toHaveLength(3)
    expect(w.execution(id)).toMatchObject({ status: "skipped", error_code: "judge_failed" })
    expect(w.judgment(id)).toMatchObject({ state: "done", outcome: "failed", attempts: 3, cost_nusd: 3 * costCeiling(PRICE), model: "fake-model" })
  })

  test("429 と混雑は、段ごと retry-after まで止め、回数を戻し、予約を消す。止めが明けた tick は1件だけ呼ぶ。止めている間は何も読まず、期限を過ぎれば expired", async () => {
    const w = await world()
    const judge = w.useJudge(() => ({ kind: "paused", until: now + 10 * MINUTE, detail: "429" }))
    const first = w.event()
    const second = w.event("2件目")
    await w.dispatch()
    await w.judge()
    expect(judge.calls).toHaveLength(2)
    expect(w.job()).toMatchObject({ next_at: now + 10 * MINUTE, stopped_reason: null })
    expect(w.judgment(first)).toMatchObject({ state: "queued", attempts: 0 })
    expect(w.calls()).toEqual([])
    expect(w.job()?.next_at).toBe(now + 10 * MINUTE)
    expect(w.stopped().map((e) => e.dedup_key)).toEqual(["stopped:rate_limited:-:2027-01-15"])
    expect(JSON.parse(w.stopped()[0].after)).toEqual({ reason: "rate_limited", hookId: null, limit: null, used: null, until: new Date(now + 10 * MINUTE).toISOString() })
    w.clock.t = now + 10 * MINUTE - 1
    expect(await w.due()).toBe(false)
    w.clock.t = now + 10 * MINUTE
    w.useJudge(() => yes())
    expect(await w.due()).toBe(true)
    await w.judge()
    expect([w.execution(first)?.status, w.execution(second)?.status]).toEqual(["pending", "waiting"])
    w.clock.t += MINUTE
    await w.judge()
    expect([w.execution(first)?.status, w.execution(second)?.status]).toEqual(["pending", "pending"])
    expect(w.calls().map((c) => [c.state, c.cost_nusd])).toEqual(Array(2).fill(["done", costOf(USAGE, PRICE)]))

    const v = await world()
    v.useJudge(() => ({ kind: "paused", until: now + 2 * DAY, detail: "529" }))
    const late = v.event()
    await v.dispatch()
    await v.judge()
    v.clock.t = now + DAY
    await v.exec.batch([{ sql: EXPIRED, params: Array(5).fill(v.clock.t) }])
    v.clock.t = now + 2 * DAY
    await v.judge()
    expect(v.execution(late)?.status).toBe("expired")
    expect(v.judgment(late)).toMatchObject({ state: "done", outcome: "cancelled", request: null })
  })

  test("401、403、400、404 は段を止め、次の tick で判定待ちを judge_unavailable にし、judgment.stopped を出す。鍵か設定が変われば戻る", async () => {
    for (const reason of ["auth", "config"] as const) {
      const w = await world()
      const fingerprint = { value: "fp-1" }
      const judge = w.useJudge(() => ({ kind: "broken", reason, detail: "401" }), {}, fingerprint)
      const first = w.event()
      await w.dispatch()
      await w.judge()
      expect(w.job()).toMatchObject({ stopped_reason: reason, stopped_fingerprint: "fp-1" })
      expect(w.judgment(first)).toMatchObject({ state: "queued", attempts: 0 })
      w.clock.t += MINUTE
      await w.judge()
      expect(judge.calls).toHaveLength(1)
      expect(w.execution(first)).toMatchObject({ status: "skipped", error_code: "judge_unavailable" })
      expect(w.judgment(first)).toMatchObject({ state: "done", outcome: "unavailable", request: null, model: "fake-model", cost_nusd: costCeiling(PRICE) })
      expect(w.stopped().map((e) => e.dedup_key)).toEqual([`stopped:${reason}:-:2027-01-15`])
      const second = w.event("2件目")
      await w.dispatch()
      fingerprint.value = "fp-2"
      const fixed = w.useJudge(() => yes(), {}, fingerprint)
      await w.judge()
      expect(fixed.calls).toHaveLength(1)
      expect(w.job()?.stopped_reason).toBe(null)
      expect(w.execution(second)?.status).toBe("pending")
    }
  })

  test("登録の後に設定の ai か鍵を外したら、呼ばずに judge_unavailable にし、unconfigured を出す", async () => {
    const w = await world()
    const id = w.event()
    await w.dispatch()
    w.deps.judge = null
    await w.judge()
    expect(w.execution(id)).toMatchObject({ status: "skipped", error_code: "judge_unavailable" })
    expect(w.judgment(id)).toMatchObject({ state: "done", outcome: "unavailable", model: null, cost_nusd: null })
    expect(w.stopped().map((e) => e.dedup_key)).toEqual(["stopped:unconfigured:-:2027-01-15"])
    expect(w.calls()).toEqual([])
  })

  test("Judge が投げても、やり直しとして扱い、例外の文を残さない", async () => {
    const w = await world()
    w.deps.judge = settingsOf({ model: "m", judge: () => Promise.reject(new Error("鍵 sk-secret を含む文")) })
    const id = w.event()
    await w.dispatch()
    await w.judge()
    expect(w.judgment(id)).toMatchObject({ state: "queued", attempts: 1 })
    expect(JSON.stringify(w.calls())).not.toContain("sk-secret")
  })
})

describe("費用と回数の上限（5.1）", () => {
  async function filled(count: number, limits: Partial<JudgeLimits>, used: { hook?: number; other?: number; cost?: number } = {}) {
    const w = await world()
    w.useJudge(() => yes(), limits)
    for (let i = 0; i < (used.hook ?? 0); i++) call(w.db, `u${i}`, now - MINUTE, used.cost ?? 1, null, w.hookId)
    for (let i = 0; i < (used.other ?? 0); i++) call(w.db, `o${i}`, now - MINUTE, used.cost ?? 1, null, "h_other")
    const ids = Array.from({ length: count }, (_, i) => w.event(`題${i}`))
    await w.dispatch()
    return { w, ids }
  }

  test("全体の額: 予約の額を足すと usdPerDay を超える判定は呼ばずに judge_limited にし、judgment.stopped を1日1回出す", async () => {
    const ceiling = costCeiling(PRICE)
    const { w, ids } = await filled(3, { usdPerDay: (ceiling * 2.5) / 1e9 })
    await w.judge()
    expect(ids.map((id) => w.execution(id)?.status)).toEqual(["pending", "pending", "skipped"])
    expect(w.execution(ids[2])?.error_code).toBe("judge_limited")
    expect(w.judgment(ids[2])).toMatchObject({ state: "done", outcome: "limited", request: null, model: null, cost_nusd: null })
    const events = w.stopped()
    expect(events.map((e) => e.dedup_key)).toEqual(["stopped:usdPerDay:-:2027-01-15"])
    // 締めるのは予約の batch の中なので、同じ batch で予約した2件は、まだ予約の額で数える
    const used = (2 * ceiling) / 1e9
    expect(JSON.parse(events[0].after)).toEqual({ reason: "usdPerDay", hookId: null, limit: (ceiling * 2.5) / 1e9, used, until: new Date(now + USAGE_WINDOW_MS).toISOString() })
    w.event("次")
    await w.dispatch()
    await w.judge()
    expect(w.stopped()).toHaveLength(2 - 1)
  })

  test("全体の回数: callsPerDay に達したら judge_limited。/test の分も数える", async () => {
    const { w, ids } = await filled(2, { callsPerDay: 3 }, { other: 2 })
    await w.judge()
    expect(ids.map((id) => w.execution(id)?.error_code ?? w.execution(id)?.status)).toEqual(["pending", "judge_limited"])
    expect(w.stopped().map((e) => e.dedup_key)).toEqual(["stopped:callsPerDay:-:2027-01-15"])
  })

  test("Hook ごとの回数: callsPerHookPerDay に達した Hook だけを judge_limited にし、Hook の id で出す", async () => {
    const { w, ids } = await filled(2, { callsPerHookPerDay: 2 }, { hook: 1, other: 5 })
    await w.judge()
    expect(ids.map((id) => w.execution(id)?.error_code ?? w.execution(id)?.status)).toEqual(["pending", "judge_limited"])
    const [event] = w.stopped()
    expect(event.dedup_key).toBe(`stopped:callsPerHookPerDay:${w.hookId}:2027-01-15`)
    expect(JSON.parse(event.after)).toMatchObject({ reason: "callsPerHookPerDay", hookId: w.hookId, limit: 2, used: 2 })
  })

  test("24時間より前の呼び出しは数えない。上限で締めるのは1回に20件まで", async () => {
    const { w, ids } = await filled(CLOSED_PER_TICK + 3, { callsPerDay: 1 }, { other: 1 })
    w.db.exec(`UPDATE ai_calls SET at = ${now - USAGE_WINDOW_MS}`)
    await w.judge()
    const statuses = ids.map((id) => w.execution(id)?.error_code ?? w.execution(id)?.status)
    expect(statuses.filter((s) => s === "pending")).toHaveLength(1)
    expect(statuses.filter((s) => s === "judge_limited")).toHaveLength(CLOSED_PER_TICK)
    expect(statuses.filter((s) => s === "waiting")).toHaveLength(2)
  })

  test("/test の回数: testCallsPerDay に達したら /test だけを断り、tick の判定は動く", async () => {
    const w = await world()
    w.useJudge(() => yes(), { testCallsPerDay: 1 })
    const id = w.event()
    const hook = { id: w.hookId, definition: definitionOf() }
    expect((await tryHook(w.exec, w.deps, hook, id, { judge: true }))[0].judgment).toMatchObject({ state: "judged", outcome: "yes" })
    expect((await tryHook(w.exec, w.deps, hook, id, { judge: true }))[0].judgment).toMatchObject({ state: "limited" })
    await w.dispatch()
    await w.judge()
    expect(w.execution(id)?.status).toBe("pending")
  })

  test("/test の1回は、その入力の最悪の額で予約し、usdPerCall を超える額なら呼ばない", async () => {
    const w = await world()
    const judge = w.useJudge(() => ({ kind: "retry", detail: "時間切れ" }))
    const id = w.event()
    const hook = { id: w.hookId, definition: definitionOf() }
    const [tried] = await tryHook(w.exec, w.deps, hook, id, { judge: true })
    expect(tried.judgment).toMatchObject({ state: "judged", outcome: "failed" })
    const reserved = w.calls()[0].cost_nusd
    expect(reserved).toBeLessThan(costCeiling(PRICE))
    expect(reserved).toBeGreaterThan(0)
    w.deps.judge = { ...settingsOf(judge.judge), limits: { ...AI_LIMITS, usdPerCall: (reserved - 1) / 1e9 } }
    expect((await tryHook(w.exec, w.deps, hook, id, { judge: true }))[0].judgment).toMatchObject({ state: "limited" })
    expect(judge.calls).toHaveLength(1)
  })
})

describe("429 と 529 は上限に数えない（3.5、5.1）", () => {
  type World = Awaited<ReturnType<typeof world>>
  /** 毎分の tick と同じく、送信の段の EXPIRED を流し、段を動かす tick だけ判定の段を流す。stop が true になった tick で止める */
  async function tickUntil(w: World, end: number, stop: () => boolean = () => false) {
    while (w.clock.t < end) {
      w.clock.t += MINUTE
      await w.exec.batch([{ sql: EXPIRED, params: Array(5).fill(w.clock.t) }])
      if (await w.due()) await w.judge()
      if (stop()) return
    }
  }
  const rateLimited = (w: World, afterMs: number) => w.useJudge(() => ({ kind: "paused", until: w.clock.t + afterMs, detail: "429" }))

  test("retry-after の無い 429 が続いても、250分で judge_limited にならず、24時間で expired になる。台帳に残さず、回数と額に数えない", async () => {
    const w = await world()
    const judge = rateLimited(w, 5 * MINUTE)
    const id = w.event()
    await w.dispatch()
    await w.judge()
    await tickUntil(w, now + 260 * MINUTE)
    expect(w.execution(id)).toMatchObject({ status: "waiting", error_code: null })
    expect(w.judgment(id)).toMatchObject({ state: "queued", attempts: 0, outcome: null })
    expect([await readHookCalls(w.exec, w.hookId, w.clock.t), await readUsage(w.exec, w.clock.t)]).toMatchObject([0, { calls: 0, costNusd: 0 }])
    expect(w.calls()).toEqual([])
    await tickUntil(w, now + DAY + 30 * MINUTE)
    expect(w.execution(id)?.status).toBe("expired")
    expect(w.judgment(id)).toMatchObject({ state: "done", outcome: "cancelled", model: null, cost_nusd: null })
    expect(judge.calls).toHaveLength(51)
    expect(w.stopped().map((e) => e.dedup_key)).toEqual(["stopped:rate_limited:-:2027-01-15", "stopped:rate_limited:-:2027-01-16"])
  })

  test("retry-after が0の 429 が続くと、止めを5、10、20、30分と延ばし、続く間は1件ずつ呼ぶ。24時間の最悪は52回", async () => {
    const w = await world()
    const judge = rateLimited(w, 0)
    const ids = [w.event(), w.event("2件目")]
    await w.dispatch()
    await w.judge()
    expect(judge.calls).toHaveLength(2)
    const pauses: number[] = []
    for (let i = 0; i < 6; i++) {
      const before = judge.calls.length
      await tickUntil(w, now + DAY, () => judge.calls.length > before)
      pauses.push((w.job()?.next_at ?? 0) - w.clock.t)
      expect(judge.calls.length - before).toBe(1)
    }
    expect(pauses).toEqual([5, 10, 20, 30, 30, 30].map((m) => m * MINUTE))
    await tickUntil(w, now + DAY)
    expect(ids.map((id) => w.execution(id)?.status)).toEqual(["expired", "expired"])
    expect(judge.calls).toHaveLength(52)
    expect(w.calls()).toEqual([])
  })

  test("相手が直れば、いまの止めが明けた tick で1件、その次の tick から2件ずつ判定する", async () => {
    const w = await world()
    rateLimited(w, 0)
    const ids = [w.event(), w.event("2件目"), w.event("3件目")]
    await w.dispatch()
    await w.judge()
    await tickUntil(w, now + 120 * MINUTE)
    const resumeAt = w.job()?.next_at ?? 0
    expect(resumeAt - w.clock.t).toBeLessThanOrEqual(30 * MINUTE)
    const fixed = w.useJudge(() => yes())
    await tickUntil(w, now + DAY, () => fixed.calls.length > 0)
    expect(w.clock.t).toBe(resumeAt)
    expect(ids.map((id) => w.execution(id)?.status).sort()).toEqual(["pending", "waiting", "waiting"])
    await tickUntil(w, w.clock.t + MINUTE)
    expect(ids.map((id) => w.execution(id)?.status)).toEqual(["pending", "pending", "pending"])
    expect(w.job()).toMatchObject({ next_at: resumeAt })
    expect([await readHookCalls(w.exec, w.hookId, w.clock.t), w.calls().map((c) => c.cost_nusd)]).toEqual([3, Array(3).fill(costOf(USAGE, PRICE))])
  })

  test("時間切れは今のとおり予約した額で数え、429 だけを数えない", async () => {
    const w = await world()
    const answers: JudgeAnswer[] = [{ kind: "retry", detail: "時間切れ" }, { kind: "paused", until: now + 2 * MINUTE, detail: "429" }]
    w.useJudge((_, n) => answers[n - 1])
    const id = w.event()
    await w.dispatch()
    await w.judge()
    w.clock.t = now + MINUTE
    await w.judge()
    expect(w.judgment(id)).toMatchObject({ state: "queued", attempts: 1, error: "429" })
    expect(w.calls().map((c) => [c.state, c.cost_nusd, c.error])).toEqual([["done", costCeiling(PRICE), "時間切れ"]])
    expect([await readHookCalls(w.exec, w.hookId, w.clock.t), await readUsage(w.exec, w.clock.t)]).toMatchObject([1, { calls: 1, costNusd: costCeiling(PRICE) }])
  })

  test("rate_limited の Event の until は、下限で延ばした後の呼び直す時刻にする", async () => {
    const w = await world()
    rateLimited(w, MINUTE)
    w.db.prepare("INSERT INTO jobs (name, next_at, failures, updated_at) VALUES ('judge', ?, 3, ?)").run(now - MINUTE, now - MINUTE)
    w.event()
    await w.dispatch()
    await w.judge()
    expect(w.job()?.next_at).toBe(now + 20 * MINUTE)
    expect(JSON.parse(w.stopped()[0].after).until).toBe(new Date(now + 20 * MINUTE).toISOString())
  })

  test("数える答えと 429 が交互に来ても、429 の呼び出しは数える1回につき3回まで。数える回数は上限で止まる", async () => {
    const w = await world()
    const cycle: JudgeAnswer[] = [{ kind: "paused", until: 0, detail: "429" }, { kind: "paused", until: 0, detail: "429" }, { kind: "paused", until: 0, detail: "429" }, yes()]
    const judge = w.useJudge((_, n) => {
      const answer = cycle[(n - 1) % cycle.length]
      return answer.kind === "paused" ? { ...answer, until: w.clock.t } : answer
    })
    for (let i = 0; i < 60; i++) w.event(`題${i}`)
    await w.dispatch()
    await tickUntil(w, now + DAY)
    const counted = await readHookCalls(w.exec, w.hookId, w.clock.t)
    expect([counted, judge.calls.length - counted]).toEqual([AI_LIMITS.callsPerHookPerDay, 3 * AI_LIMITS.callsPerHookPerDay])
  })

  test("/test の judge が 429 を受けても、台帳に残さず、額を0で返し、段を止める", async () => {
    const w = await world()
    rateLimited(w, 10 * MINUTE)
    const id = w.event()
    const [tried] = await tryHook(w.exec, w.deps, { id: w.hookId, definition: definitionOf() }, id, { judge: true })
    expect(tried.judgment).toMatchObject({ state: "judged", outcome: "failed", error: "429", costUsd: 0 })
    expect(w.calls()).toEqual([])
    expect(w.job()).toMatchObject({ next_at: now + 10 * MINUTE })
  })
})

describe("判定を通らずに送られる道（3.6の表）", () => {
  test("/test は既定では AI を呼ばずに未判定を返し、要求は true のときに送る形を返す", async () => {
    const w = await world()
    const id = w.event()
    const [tried] = await tryHook(w.exec, w.deps, { id: w.hookId, definition: definitionOf() }, id)
    expect(tried).toMatchObject({ judgment: { state: "unjudged" }, request: REQUEST, error: null })
    expect(tried.evaluation.matched).toBe(false)
    expect(tried.evaluation.groups.map((g) => g.matched)).toEqual([true, false])
    expect([w.fake.calls.length, w.calls().length]).toEqual([0, 0])
  })

  test("/test の judge: true は、当たった最初の1件だけで AI を呼び、台帳に書き、判定と実行の行は書かない", async () => {
    const w = await world()
    const skipped = w.event(null)
    const first = w.event("1件目")
    const second = w.event("2件目")
    const results = await tryHook(w.exec, w.deps, { id: w.hookId, definition: definitionOf() }, null, { judge: true })
    expect(results.map((r) => [r.eventId, r.judgment?.state])).toEqual([
      [second, "judged"],
      [first, "unjudged"],
      [skipped, "unjudged"],
    ])
    expect(results[0]).toMatchObject({ evaluation: { matched: true }, judgment: { outcome: "yes", reason: "見積もりを求めている", costUsd: costOf(USAGE, PRICE)! / 1e9 } })
    expect(w.calls()).toMatchObject([{ judgment_id: null, hook_id: w.hookId, state: "done" }])
    expect(w.db.query("SELECT count(*) AS n FROM judgments").get()).toEqual({ n: 0 })
    expect(w.db.query("SELECT count(*) AS n FROM executions").get()).toEqual({ n: 0 })
  })

  test("/test の judge: true で、出さない値は呼ばずに withheld、設定が無ければ unavailable", async () => {
    const w = await world()
    const id = w.event()
    const hook = { id: w.hookId, definition: definitionOf() }
    w.deps.aiBoundaries = boundariesForAi({}, [])
    expect((await tryHook(w.exec, w.deps, hook, id, { judge: true }))[0].judgment).toMatchObject({ state: "withheld" })
    w.deps.aiBoundaries = boundariesForAi(showAll(["mail"]), [])
    w.deps.judge = null
    expect((await tryHook(w.exec, w.deps, hook, id, { judge: true }))[0].judgment).toMatchObject({ state: "unavailable" })
    expect(w.calls()).toEqual([])
  })

  test("run は、いまと同じく条件を見ずに送り、判定の行を作らない", async () => {
    const w = await world()
    w.useJudge(() => no())
    const id = w.event()
    const ran = await runHook(w.exec, w.deps, w.hookId, id)
    expect(ran).toMatchObject({ ok: true, execution: { status: "pending" } })
    expect(w.db.query("SELECT count(*) AS n FROM judgments").get()).toEqual({ n: 0 })
  })

  test("判定で false の実行も、送り直せない", async () => {
    const w = await world()
    w.useJudge(() => no())
    const id = w.event()
    await w.dispatch()
    await w.judge()
    expect(await retryExecution(w.exec, `${w.hookId}:${id}`, now, w.deps.targets)).toMatchObject({ ok: false, status: 409 })
  })

  test("Hook を止めた、消したときは、待っている判定を呼ばずに cancelled で閉じる", async () => {
    for (const stop of ["disable", "delete"] as const) {
      const w = await world()
      const id = w.event()
      await w.dispatch()
      if (stop === "disable") expect(await updateHook(w.exec, w.hookId, { version: 1, enabled: false, createdBy: null }, now)).toMatchObject({ ok: true })
      else expect(await deleteHook(w.exec, w.hookId, now)).toBe(true)
      expect(w.judgment(id)).toMatchObject({ state: "queued", finished_at: null })
      await w.judge()
      expect(w.fake.calls).toHaveLength(0)
      expect(w.execution(id)).toMatchObject({ status: "cancelled", error_code: "hook_stopped", request: null })
      expect(w.judgment(id)).toMatchObject({ state: "done", outcome: "cancelled", request: null, cost_nusd: null })
    }
  })

  test("版を変えても、待っている組は作ったときの版の問いで判定し、作ったときの版の要求を送る", async () => {
    const w = await world()
    const id = w.event()
    await w.dispatch()
    const changed = definitionOf({ conditions: [{ ...JUDGE_CONDITION, judge: { question: "新しい問い", fields: ["event.after.title"] } }], action: { ...(definitionOf().action as HttpAction), path: "/new" } })
    expect(await updateHook(w.exec, w.hookId, { version: 1, definition: changed, createdBy: null }, now)).toMatchObject({ ok: true })
    await w.judge()
    expect(w.fake.calls[0].question).toBe(JUDGE_CONDITION.judge.question)
    expect(JSON.parse(w.execution(id)?.request ?? "").path).toBe("/messages")
    expect((await readExecution(w.exec, `${w.hookId}:${id}`))?.judgment).toMatchObject({ question: JUDGE_CONDITION.judge.question })
  })

  test("承認が要る宛先は、判定で true になった後に承認を作り、期限を今から7日にする。false なら人に聞かない", async () => {
    const definition = definitionOf({ action: { ...(definitionOf().action as HttpAction), target: "gate" } })
    const w = await world({ definition })
    const asked = w.event("承認する")
    const refused = w.event("聞かない")
    await w.dispatch()
    w.clock.t = now + 3 * MINUTE
    w.useJudge((input) => (input.data["event.after.title"] === "承認する" ? yes() : no()))
    await w.judge()
    expect(w.execution(asked)).toMatchObject({ status: "waiting", approval: "pending", due_at: w.clock.t + ANSWER_WITHIN_MS, expires_at: w.clock.t + ANSWER_WITHIN_MS })
    expect(JSON.parse(w.execution(asked)?.request ?? "").target).toBe("gate")
    expect(w.execution(refused)).toMatchObject({ status: "skipped", error_code: "judged_no" })
    const interventions = w.db.query("SELECT execution_id, kind, expires_at FROM interventions").all()
    expect(interventions).toEqual([{ execution_id: `${w.hookId}:${asked}`, kind: "approval", expires_at: w.clock.t + ANSWER_WITHIN_MS }])
    expect(w.db.query("SELECT type FROM observation_events WHERE source = 'intervention'").all()).toEqual([{ type: "intervention.requested" }])
  })

  test("同じ tick で両方 true になっても、承認は要る Hook の実行だけに付き、要らない Hook の実行は承認なしで送る", async () => {
    const plain = definitionOf()
    const asking: [name: string, definition: HookDefinition, later?: HookDefinition][] = [
      ["宛先が承認を求める", definitionOf({ action: { ...(plain.action as HttpAction), target: "gate" } })],
      ["作った版が承認を求める", definitionOf({}, { approval: true })],
      ["いまの版だけが承認を求める", plain, definitionOf({}, { approval: true })],
    ]
    for (const [name, definition, later] of asking)
      for (const asksFirst of [true, false]) {
        const w = await world({ definition: asksFirst ? definition : plain })
        const other = await createHook(w.exec, { definition: asksFirst ? plain : definition, enabled: true, createdBy: null }, now)
        if (!other.ok) throw new Error(other.error)
        const [asks, sends] = asksFirst ? [w.hookId, other.hook.id] : [other.hook.id, w.hookId]
        const id = w.event()
        await w.dispatch()
        if (later) expect(await updateHook(w.exec, asks, { version: 1, definition: later, createdBy: null }, now)).toMatchObject({ ok: true })
        await w.judge()
        expect({ name, calls: w.fake.calls.length }).toEqual({ name, calls: 2 })
        expect(w.execution(id, asks)).toMatchObject({ status: "waiting", approval: "pending", due_at: now + ANSWER_WITHIN_MS })
        expect(w.execution(id, sends)).toMatchObject({ status: "pending", approval: null, due_at: now })
        expect(w.db.query("SELECT execution_id, kind, status FROM interventions").all()).toEqual([{ execution_id: `${asks}:${id}`, kind: "approval", status: "pending" }])
        expect([w.judgment(id, asks)?.outcome, w.judgment(id, sends)?.outcome]).toEqual(["yes", "yes"])
      }
  })

  test("Hook が一時止めの中なら、true の実行はその時刻まで送らない", async () => {
    const w = await world()
    w.db.prepare("UPDATE hooks SET paused_until = ?").run(now + 30 * MINUTE)
    const id = w.event()
    await w.dispatch()
    await w.judge()
    expect(w.execution(id)).toMatchObject({ status: "pending", due_at: now + 30 * MINUTE })
  })
})

describe("クールダウン（3.6）", () => {
  const cooled = () => definitionOf({}, { cooldownMinutes: 10 })

  test("判定待ちの行は数えないので、同じ Resource の2件はどちらも判定を待つ", async () => {
    const w = await world({ definition: cooled() })
    const first = w.event()
    const second = w.event("2件目")
    await w.dispatch()
    expect([w.judgment(first)?.state, w.judgment(second)?.state]).toEqual(["queued", "queued"])
  })

  test("後に作った方が先に true になり、先に作った方がやり直しの後に true になっても、送るのは1件だけ", async () => {
    const w = await world({ definition: cooled() })
    const first = w.event()
    const second = w.event("2件目")
    await w.dispatch()
    w.useJudge((input) => (input.data["event.after.title"] === "2件目" ? yes() : { kind: "retry", detail: "503" }))
    await w.judge()
    expect([w.execution(first)?.status, w.execution(second)?.status]).toEqual(["waiting", "pending"])
    w.clock.t = now + MINUTE
    w.useJudge(() => yes())
    await w.judge()
    expect(w.execution(first)).toMatchObject({ status: "skipped", error_code: "cooldown", request: null })
    expect(w.judgment(first)).toMatchObject({ state: "done", outcome: "yes", request: null })
    expect(w.execution(second)?.status).toBe("pending")
  })

  test("窓の中に送った実行があれば、判定を待たずに skipped（cooldown）にし、判定の行を作らない", async () => {
    const w = await world({ definition: cooled() })
    const sent = w.event()
    await w.dispatch()
    await w.judge()
    w.clock.t = now + 5 * MINUTE
    const later = w.event("2件目")
    await w.dispatch()
    expect(w.execution(sent)?.status).toBe("pending")
    expect(w.execution(later)).toMatchObject({ status: "skipped", error_code: "cooldown" })
    expect(w.judgment(later)).toBe(null)
  })

  test("429 で窓より長く待っても、窓は作った時刻どうしで比べる。窓の中に作られた組は1件だけ送り、窓の外の組は送る", async () => {
    const w = await world({ definition: cooled() })
    const at = async (minutes: number) => {
      w.clock.t = now + minutes * MINUTE
      const id = w.event(`${minutes}分`)
      await w.dispatch()
      return id
    }
    const first = await at(0)
    const paused = w.useJudge(() => ({ kind: "paused", until: now + 40 * MINUTE, detail: "429" }))
    await w.judge()
    expect(paused.calls).toHaveLength(1)
    const rest = [await at(1), await at(9), await at(10), await at(19)]
    w.useJudge(() => yes())
    for (let minute = 40; minute < 43; minute++) {
      w.clock.t = now + minute * MINUTE
      await w.judge()
    }
    const ends = [first, ...rest].map((id) => w.execution(id)?.error_code ?? w.execution(id)?.status)
    expect(ends).toEqual(["pending", "cooldown", "cooldown", "pending", "cooldown"])
    expect([first, ...rest].map((id) => w.judgment(id)?.outcome)).toEqual(Array(5).fill("yes"))
  })

  test("やり直しの間に、窓より後に作られた組が先に送られても、待っていた組は送る", async () => {
    const w = await world({ definition: definitionOf({}, { cooldownMinutes: 3 }) })
    const slow = w.event("やり直す")
    await w.dispatch()
    w.useJudge(() => ({ kind: "retry", detail: "503" }))
    await w.judge()
    w.clock.t = now + MINUTE
    await w.judge()
    w.clock.t = now + 4 * MINUTE
    const later = w.event("後")
    await w.dispatch()
    w.useJudge(() => yes())
    await w.judge()
    expect([w.execution(slow)?.status, w.execution(later)?.status]).toEqual(["waiting", "pending"])
    w.clock.t = now + 6 * MINUTE
    await w.judge()
    expect(w.execution(slow)?.status).toBe("pending")
  })

  test("同じ batch の2件が両方 true でも、送るのは1件", async () => {
    const w = await world({ definition: cooled() })
    const ids = [w.event(), w.event("2件目")]
    await w.dispatch()
    await w.judge()
    expect(ids.map((id) => w.execution(id)?.status).sort()).toEqual(["pending", "skipped"])
  })
})

describe("A-5 の取り直しと途中の止め", () => {
  test("持ち時間が切れて別の tick が取り直した後に、前の呼び出しの答えが届いても、何も変えない", async () => {
    const w = await world()
    const slow = w.useJudge()
    const id = w.event()
    await w.dispatch()
    const first = w.judge()
    await until(() => slow.held.length === 1)
    w.clock.t = now + JUDGE_LEASE_MS + 1
    const quick = fakeJudge(() => no())
    w.deps.judge = settingsOf(quick.judge)
    await w.judge()
    expect(w.judgment(id)).toMatchObject({ state: "done", outcome: "no", attempts: 2 })
    w.deps.judge = settingsOf(slow.judge)
    slow.held[0].resolve(yes())
    await first
    expect(w.execution(id)).toMatchObject({ status: "skipped", error_code: "judged_no", request: null })
    expect(w.judgment(id)).toMatchObject({ outcome: "no", attempts: 2 })
    expect(w.calls().map((c) => c.state)).toEqual(["done", "done"])
  })

  test("取り直した呼び出しがまだ答えていない間に、前の呼び出しの答えが届いても、何も変えない", async () => {
    const w = await world()
    const slow = w.useJudge()
    const id = w.event()
    await w.dispatch()
    const first = w.judge()
    await until(() => slow.held.length === 1)
    w.clock.t = now + JUDGE_LEASE_MS + 1
    const second = w.judge()
    await until(() => slow.held.length === 2)
    expect(w.judgment(id)).toMatchObject({ state: "calling", attempts: 2 })
    slow.held[0].resolve(yes())
    await first
    expect(w.execution(id)).toMatchObject({ status: "waiting", request: null })
    expect(w.judgment(id)).toMatchObject({ state: "calling", attempts: 2, outcome: null })
    slow.held[1].resolve(no())
    await second
    expect(w.execution(id)).toMatchObject({ status: "skipped", error_code: "judged_no" })
    expect(w.judgment(id)).toMatchObject({ state: "done", outcome: "no", attempts: 2 })
  })

  test("呼んでいる間に Hook を止めたら、true の答えでも送らず、cancelled で閉じて費用を写す", async () => {
    const w = await world()
    const slow = w.useJudge()
    const id = w.event()
    await w.dispatch()
    const running = w.judge()
    await until(() => slow.held.length === 1)
    await updateHook(w.exec, w.hookId, { version: 1, enabled: false, createdBy: null }, now)
    slow.held[0].resolve(yes())
    await running
    expect(w.execution(id)).toMatchObject({ status: "cancelled", request: null })
    expect(w.judgment(id)).toMatchObject({ state: "done", outcome: "cancelled", request: null, model: "fake-model", cost_nusd: costOf(USAGE, PRICE) })
  })

  test("呼んだ後に取り消しで閉じた判定にも、model と、やり直しを含む費用を写す", async () => {
    const w = await world()
    w.useJudge(() => ({ kind: "retry", detail: "503" }))
    const id = w.event()
    await w.dispatch()
    await w.judge()
    await updateHook(w.exec, w.hookId, { version: 1, enabled: false, createdBy: null }, now)
    w.clock.t = now + MINUTE
    await w.judge()
    expect(w.judgment(id)).toMatchObject({ state: "done", outcome: "cancelled", model: "fake-model", cost_nusd: costCeiling(PRICE) })
  })
})

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !condition(); i++) await new Promise((r) => setTimeout(r, 0))
  if (!condition()) throw new Error("待った条件にならなかった")
}

describe("重なった tick（5.3）", () => {
  test("1本目の tick の答えが届く前に2本目が予約し、結果をどちらが先に書いても、全体と Hook ごとの回数と額の上限を超えない", async () => {
    const ceiling = costCeiling(PRICE)
    const limitsList: Partial<JudgeLimits>[] = [{ callsPerDay: 3 }, { callsPerHookPerDay: 2 }, { usdPerDay: (ceiling * 3) / 1e9 }]
    for (const limits of limitsList)
      for (let order = 0; order < 24; order++) {
        const w = await world()
        const slow = w.useJudge(undefined, limits)
        for (let i = 0; i < 6; i++) w.event(`題${i}`)
        await w.dispatch()
        const ticks = [w.judge()]
        await until(() => slow.held.length === 2)
        w.clock.t += 1
        ticks.push(w.judge())
        await new Promise((r) => setTimeout(r, 0))
        const permutation = [...slow.held].sort((a, b) => ((order >> slow.held.indexOf(a)) & 1) - ((order >> slow.held.indexOf(b)) & 1))
        for (const held of permutation) held.resolve(order % 3 === 0 ? costly : yes())
        await Promise.all(ticks)
        const rows = w.calls()
        const reservedOrSpent = rows.reduce((sum, r) => sum + r.cost_nusd, 0)
        if (limits.callsPerDay) expect(rows.length).toBeLessThanOrEqual(limits.callsPerDay)
        if (limits.callsPerHookPerDay) expect(rows.length).toBeLessThanOrEqual(limits.callsPerHookPerDay)
        if (limits.usdPerDay && order % 3 !== 0) expect(reservedOrSpent).toBeLessThanOrEqual(nanoUsd(limits.usdPerDay))
        if (limits.usdPerDay) expect(rows.length).toBeLessThanOrEqual(3)
      }
  }, 15_000)
})

describe("台帳と記録の片づけ", () => {
  test("35日を過ぎた台帳の行は、予約の batch で100行ずつ消す", async () => {
    const w = await world()
    for (let i = 0; i < 120; i++) call(w.db, `old${i}`, now - 35 * DAY - 1, 1)
    call(w.db, "kept", now - 35 * DAY + 1, 1)
    w.event()
    await w.dispatch()
    await w.judge()
    expect(w.db.query("SELECT count(*) AS n FROM ai_calls WHERE id LIKE 'old%'").get()).toEqual({ n: 20 })
    expect(w.db.query("SELECT count(*) AS n FROM ai_calls WHERE id = 'kept'").get()).toEqual({ n: 1 })
  })

  test("作ってから30日を過ぎた判定の input と reason を消し、結果と費用は残す。段は30日と1時間を過ぎた行があるときだけ動く", async () => {
    const w = await world()
    const id = w.event()
    await w.dispatch()
    await w.judge()
    w.clock.t = now + JUDGMENT_INPUT_KEPT_MS + 1
    expect(await w.due()).toBe(false)
    w.clock.t = now + JUDGMENT_INPUT_KEPT_MS + 60 * MINUTE + 1
    expect(await w.due()).toBe(true)
    await w.judge()
    expect(w.judgment(id)).toMatchObject({ input: null, reason: null, outcome: "yes", cost_nusd: costOf(USAGE, PRICE) })
    expect(await w.due()).toBe(false)
  })

  test("判定を待つ組が無くても、35日と1時間を過ぎた台帳の行があれば段を動かし、35日を過ぎた行をまとめて消す", async () => {
    const w = await world()
    const oldest = now - 35 * DAY
    call(w.db, "first", oldest, 1)
    call(w.db, "second", oldest + 30 * MINUTE, 1)
    call(w.db, "kept", oldest + 90 * MINUTE, 1)
    w.clock.t = now + 60 * MINUTE
    expect(await w.due()).toBe(false)
    w.clock.t = now + 60 * MINUTE + 1
    expect(await w.due()).toBe(true)
    await w.judge()
    expect(w.calls().map((c) => (c as { id?: string }).id)).toEqual(["kept"])
    expect(await w.due()).toBe(false)
  })
})

describe("付録Aの文が、10万行の台帳と判定を全部読まない", () => {
  test("段の全部の文の計画に、judgments と ai_calls を索引なしで読む段が無い", async () => {
    const w = await world({ definition: definitionOf({ action: { ...(definitionOf().action as HttpAction), target: "gate" } }, { cooldownMinutes: 10 }) })
    const insertJudgment = w.db.prepare(
      "INSERT INTO judgments (execution_id, hook_id, hook_version, event_id, state, outcome, attempts, due_at, created_at, updated_at, finished_at) VALUES (?, ?, 1, 1, 'done', 'no', 1, ?, ?, ?, ?)",
    )
    const insertCall = w.db.prepare("INSERT INTO ai_calls (id, judgment_id, hook_id, at, cost_nusd, state) VALUES (?, ?, ?, ?, 1, 'done')")
    w.db.transaction(() => {
      for (let i = 0; i < 100_000; i++) {
        const at = now - (i % 40) * DAY
        insertJudgment.run(`old:${i}`, `h_${i % 50}`, at, at, at, at)
        insertCall.run(`c${i}`, `old:${i}`, `h_${i % 50}`, at)
      }
    })()
    const statements: Statement[] = []
    const recording: Executor = { batch: (s) => (statements.push(...s), w.exec.batch(s)) }
    const answers: JudgeAnswer[] = [yes(), no(), { kind: "retry", detail: "503" }, { kind: "paused", until: now + MINUTE, detail: "429" }, { kind: "broken", reason: "auth", detail: "401" }]
    for (const [i, answer] of answers.entries()) {
      w.event(`題${i}`, `mail:${i}`)
      await dispatch(recording, w.deps)
      w.useJudge(() => answer, { callsPerHookPerDay: 1_000, callsPerDay: 1_000_000, usdPerDay: 1_000 })
      w.db.exec("UPDATE jobs SET next_at = NULL, stopped_reason = NULL WHERE name = 'judge'")
      await runJudgments(recording, w.deps)
      w.clock.t += 2 * MINUTE
    }
    w.useJudge(() => yes(), { callsPerDay: 1 })
    w.event("上限", "mail:x")
    await dispatch(recording, w.deps)
    await runJudgments(recording, w.deps)
    w.deps.judge = null
    w.event("設定なし", "mail:y")
    await dispatch(recording, w.deps)
    await runJudgments(recording, w.deps)
    await tryHook(recording, { ...w.deps, judge: settingsOf(fakeJudge(() => yes()).judge) }, { id: w.hookId, definition: definitionOf() }, null, { judge: true })
    statements.push(judgingDue(w.clock.t))
    const sqls = [...new Set(statements.map((s) => s.sql))].filter((sql) => /judgments|ai_calls/.test(sql))
    expect(sqls.length).toBeGreaterThan(20)
    const fullScans = () =>
      sqls.flatMap((sql) => {
        const plan = (w.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(w.db.prepare(sql).paramsCount).fill(now)) as { detail: string }[]).map((r) => r.detail)
        // 台帳はどの読み方も索引で範囲を絞る。skip-scan（ANY）は統計しだいで全件を読むので許さない。判定は、終わった行を含まない部分索引をたどるのだけを許す
        const ledger = (line: string) => /^SCAN (ai_calls|c)\b/.test(line) || (/^SEARCH (ai_calls|c)\b/.test(line) && line.includes("ANY("))
        const judgments = (line: string) => /^SCAN (judgments|q|j)\b/.test(line) && !line.includes("USING INDEX judgments_open_idx")
        return plan.filter((line) => ledger(line) || judgments(line)).map((line) => `${line}: ${sql.slice(0, 80)}`)
      })
    expect(fullScans()).toEqual([])
    w.db.exec("ANALYZE")
    expect(fullScans()).toEqual([])
  }, 15_000)
})
