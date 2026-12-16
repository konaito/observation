import { describe, expect, test } from "bun:test"
import { dispatch, prepareWaiting } from "../../../src/core/hooks/dispatch"
import { sendDue } from "../../../src/core/hooks/send"
import { createHook, deleteHook, retryExecution, runHook, updateHook } from "../../../src/core/hooks/store"
import type { HookDefinition, HookDeps, Policy, PreparedRequest, Targets } from "../../../src/core/hooks/types"
import { ANSWER_WITHIN_MS, closeDue, readIntervention, readInterventions, respond, type Decision } from "../../../src/core/interventions"
import { showAll } from "../../helpers/boundaries"
import { migratedExecutor } from "../../helpers/sqlite"

const NOW = Date.parse("2026-12-17T00:00:00Z")
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const SECRET = "tok-S3CRET-0123456789"
const PERSON = "owner@example.com"

type Call = { url: string; method: string; headers: Record<string, string>; body: string | undefined }

const definitionOf = ({ target = "gate", policy, delay, body = { text: "{{event.after.title}}" }, name = "頼む" }: { target?: string; policy?: Policy; delay?: number; body?: HookDefinition["action"]["body"]; name?: string } = {}): HookDefinition => ({
  name,
  trigger: { event: "test.thing.updated", ...(delay ? { delayMinutes: delay } : {}) },
  conditions: [],
  action: { type: "http", target, method: "POST", path: "/runs", headers: { authorization: "Bearer {{secret.token}}" }, body },
  ...(policy ? { policy } : {}),
})

function world(targets: Targets = { gate: { origin: "https://gate.example.com", approval: true }, open: { origin: "https://open.example.com" } }) {
  const { db, exec } = migratedExecutor()
  const clock = { t: NOW }
  const calls: Call[] = []
  const reply = { next: () => new Response("{}", { status: 200 }) }
  const deps: HookDeps = {
    targets,
    secrets: { gate: { token: SECRET }, open: { token: SECRET } },
    readers: {},
    boundaries: showAll(["test"]),
    fetch: async (url, init) => {
      calls.push({ url, method: init.method ?? "GET", headers: Object.fromEntries(new Headers(init.headers) as unknown as Iterable<[string, string]>), body: typeof init.body === "string" ? init.body : undefined })
      return reply.next()
    },
    now: () => clock.t,
    log: () => {},
  }
  let keys = 0
  const event = (resource: string | null = "test:1", title = "ログインできない") =>
    Number(
      db
        .prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at, after) VALUES ('test', 'test.thing.updated', ?, ?, ?, ?, ?)")
        .run(`k${++keys}`, resource, clock.t, clock.t, JSON.stringify({ title })).lastInsertRowid,
    )
  const hook = async (definition = definitionOf()) => {
    const created = await createHook(exec, { definition, enabled: true, createdBy: null }, clock.t)
    if (!created.ok) throw new Error(created.error)
    return created.hook.id
  }
  const tick = async () => {
    await dispatch(exec, deps)
    await prepareWaiting(exec, deps)
    await sendDue(exec, deps)
  }
  const execution = (id: string) =>
    db.query("SELECT status, approval, due_at, expires_at, request, error_code FROM executions WHERE id = ?").get(id) as {
      status: string
      approval: string | null
      due_at: number
      expires_at: number
      request: string | null
      error_code: string | null
    }
  const answer = (id: string, decision: Decision, who: string | null = PERSON) => respond(exec, id, { decision, text: null, respondedBy: who }, clock.t)
  const count = (sql: string, ...params: (string | number)[]) => (db.query(`SELECT count(*) AS n FROM ${sql}`).get(...params) as { n: number }).n
  return { db, exec, clock, calls, reply, deps, event, hook, tick, execution, answer, count }
}

async function waitingOne(over: Parameters<typeof definitionOf>[0] = {}, targets?: Targets, status = 200) {
  const w = world(targets)
  w.reply.next = () => new Response("{}", { status })
  const hookId = await w.hook(definitionOf(over))
  const eventId = w.event()
  await w.tick()
  const id = `${hookId}:${eventId}`
  return { ...w, hookId, id, approvalId: `${id}:approval` }
}

describe("承認待ちにする道", () => {
  test("宛先の設定が承認必須なら、policy の無い Hook も承認待ちになり、承認の前は何度 tick しても送らない", async () => {
    const { execution, id, approvalId, calls, clock, tick, count, exec } = await waitingOne()
    expect(execution(id)).toMatchObject({ status: "waiting", approval: "pending", due_at: NOW + ANSWER_WITHIN_MS, expires_at: NOW + ANSWER_WITHIN_MS })
    expect((await readInterventions(exec, { status: "pending", limit: 50 }, clock.t)).map((i) => i.id)).toEqual([approvalId])
    expect(count("observation_events WHERE type = 'intervention.requested'")).toBe(1)
    for (const later of [MINUTE, HOUR, DAY, ANSWER_WITHIN_MS - 1]) {
      clock.t = NOW + later
      await tick()
    }
    expect(calls).toEqual([])
    expect(execution(id).status).toBe("waiting")
  })

  test("policy.approval の Hook は、承認の要らない宛先へ送るときも承認待ちになる", async () => {
    const { execution, id, calls } = await waitingOne({ target: "open", policy: { approval: true } })
    expect(execution(id)).toMatchObject({ status: "waiting", approval: "pending" })
    expect(calls).toEqual([])
  })

  test("要求を組み立てられないときは承認を頼まず、template の失敗で終える", async () => {
    const { execution, id, calls, count } = await waitingOne({ body: { text: "{{event.after.missing}}" } })
    expect(execution(id)).toMatchObject({ status: "failed", approval: null, error_code: "template" })
    expect([count("interventions"), calls.length]).toEqual([0, 0])
  })

  test("同じ宛先へ2つ目の Hook を作っても、Hook を消して作り直しても、承認待ちになる", async () => {
    const w = world()
    const first = await w.hook()
    const second = await w.hook(definitionOf({ name: "別の Hook" }))
    const e1 = w.event()
    await w.tick()
    for (const hookId of [first, second]) expect(w.execution(`${hookId}:${e1}`)).toMatchObject({ status: "waiting", approval: "pending" })

    await deleteHook(w.exec, first, w.clock.t)
    expect(w.execution(`${first}:${e1}`).status).toBe("cancelled")
    expect(await readIntervention(w.exec, `${first}:${e1}:approval`, w.clock.t)).toMatchObject({ status: "cancelled", hook: { currentVersion: null } })
    expect(await w.answer(`${first}:${e1}:approval`, "approve")).toMatchObject({ ok: false, status: 409 })

    const again = await w.hook()
    const e2 = w.event()
    await w.tick()
    expect(w.execution(`${again}:${e2}`)).toMatchObject({ status: "waiting", approval: "pending" })
    expect(w.calls).toEqual([])
  })

  test("run も、判定と同じ関数で承認待ちにする", async () => {
    const w = world()
    const hookId = await w.hook()
    const eventId = w.event()
    const run = await runHook(w.exec, w.deps, hookId, eventId)
    if (!run.ok) throw new Error(run.error)
    expect(run.execution).toMatchObject({ status: "waiting", approval: "pending", dueAt: NOW + ANSWER_WITHIN_MS, expiresAt: NOW + ANSWER_WITHIN_MS })
    expect(await readIntervention(w.exec, `${run.execution.id}:approval`, w.clock.t)).toMatchObject({ status: "pending", kind: "approval" })
    await sendDue(w.exec, w.deps)
    expect(w.calls).toEqual([])
  })

  test("delayMinutes の Hook は、待った後に要求を組み立ててから承認待ちにし、次の tick では拾わない。承認の後に1回だけ送る", async () => {
    const w = world()
    const hookId = await w.hook(definitionOf({ delay: 10 }))
    const id = `${hookId}:${w.event()}`
    await w.tick()
    expect(w.execution(id)).toMatchObject({ status: "waiting", approval: null, request: null })
    expect(w.count("interventions")).toBe(0)

    w.clock.t = NOW + 10 * MINUTE
    await w.tick()
    const until = w.clock.t + ANSWER_WITHIN_MS
    expect(w.execution(id)).toMatchObject({ status: "waiting", approval: "pending", due_at: until, expires_at: until })
    expect(w.execution(id).request).not.toBeNull()
    expect(w.count("interventions WHERE status = 'pending' AND expires_at = ?", until)).toBe(1)

    w.clock.t += HOUR
    await w.tick()
    expect([w.execution(id).status, w.calls.length]).toEqual(["waiting", 0])
    expect(await w.answer(`${id}:approval`, "approve")).toMatchObject({ ok: true })
    await w.tick()
    w.clock.t += MINUTE
    await w.tick()
    expect(w.calls.length).toBe(1)
  })
})

describe("待っている間に定義が変わる", () => {
  test("delayMinutes で待っている間に、いまの版へ policy.approval を足すと、待った後に承認待ちになる", async () => {
    const w = world()
    const hookId = await w.hook(definitionOf({ target: "open", delay: 10 }))
    const id = `${hookId}:${w.event()}`
    await w.tick()
    await updateHook(w.exec, hookId, { version: 1, definition: definitionOf({ target: "open", delay: 10, policy: { approval: true } }), createdBy: null }, w.clock.t)
    w.clock.t = NOW + 10 * MINUTE
    await w.tick()
    expect([w.execution(id).status, w.execution(id).approval, w.calls.length]).toEqual(["waiting", "pending", 0])
  })
})

describe("承認の後", () => {
  test("承認した要求と、送った要求が1バイトも違わない。承認した後に送れずに retry しても同じ", async () => {
    const { db, exec, execution, id, approvalId, calls, clock, tick, answer, reply, deps } = await waitingOne()
    const stored = execution(id).request as string
    const request = JSON.parse(stored) as PreparedRequest
    expect((await readIntervention(exec, approvalId, clock.t))?.request).toEqual(request)
    expect(await answer(approvalId, "approve")).toMatchObject({ ok: true })
    expect(execution(id).request).toBe(stored)

    reply.next = () => new Response("no", { status: 400 })
    await tick()
    expect(execution(id)).toMatchObject({ status: "failed", approval: "approved" })
    expect(await retryExecution(exec, id, clock.t, deps.targets)).toMatchObject({ ok: true, execution: { status: "pending", approval: "approved" } })
    reply.next = () => new Response("{}", { status: 200 })
    await tick()

    expect(calls.length).toBe(2)
    for (const call of calls) {
      expect(call.method).toBe(request.method)
      expect(call.url).toBe(`https://gate.example.com${request.path}`)
      expect(call.body).toBe(JSON.stringify(request.body))
      expect(call.headers.authorization).toBe(`Bearer ${SECRET}`)
      expect(call.headers["idempotency-key"]).toBe(id)
    }
    expect(calls[1]).toEqual(calls[0])
    expect((db.query("SELECT request FROM executions WHERE id = ?").get(id) as { request: string }).request).toBe(stored)
  })

  test("定義を変えても承認待ちは残り、作った版といまの版が分かる。承認すると作った時の要求を送る", async () => {
    const { exec, execution, id, approvalId, hookId, calls, clock, tick, answer } = await waitingOne()
    const stored = execution(id).request as string
    expect(await updateHook(exec, hookId, { version: 1, definition: definitionOf({ name: "直した", body: { text: "変えた後" } }), createdBy: null }, clock.t)).toMatchObject({ ok: true })
    expect(await readIntervention(exec, approvalId, clock.t)).toMatchObject({ status: "pending", hook: { name: "頼む", version: 1, currentVersion: 2 } })
    await answer(approvalId, "approve")
    await tick()
    expect(calls.map((c) => c.body)).toEqual([JSON.stringify(JSON.parse(stored).body)])
  })

  test("期限の1ミリ秒前の承認は次の tick で送り、期限ちょうどの承認は409で送らない", async () => {
    for (const [at, sends] of [
      [ANSWER_WITHIN_MS - 1, 1],
      [ANSWER_WITHIN_MS, 0],
    ] as const) {
      const { approvalId, calls, clock, tick, answer, exec, execution, id } = await waitingOne()
      clock.t = NOW + at
      const answered = await answer(approvalId, "approve")
      expect(answered.ok).toBe(sends === 1)
      clock.t += MINUTE
      await tick()
      await exec.batch(closeDue(clock.t))
      expect(calls.length).toBe(sends)
      if (sends === 0) expect([execution(id).status, (await readIntervention(exec, approvalId, clock.t))?.status]).toEqual(["expired", "expired"])
    }
  })

  test("429 で止まっている間も承認を待ち、承認すると paused_until まで待ってから送る", async () => {
    const { db, approvalId, calls, clock, tick, answer, execution, id } = await waitingOne()
    db.prepare("UPDATE hooks SET paused_until = ?").run(NOW + HOUR)
    clock.t = NOW + MINUTE
    await answer(approvalId, "approve")
    expect(execution(id)).toMatchObject({ status: "pending", due_at: NOW + HOUR })
    clock.t = NOW + 30 * MINUTE
    await tick()
    expect(calls.length).toBe(0)
    clock.t = NOW + HOUR
    await tick()
    expect(calls.length).toBe(1)
  })

  test("外から intervention.resolved の Event を書いても、承認は介入の行でだけ決まる", async () => {
    const { db, id, approvalId, calls, clock, tick, execution } = await waitingOne()
    db.prepare("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, after) VALUES ('intervention', 'intervention.resolved', 'x', ?, ?, ?)").run(
      clock.t,
      clock.t,
      JSON.stringify({ interventionId: approvalId, kind: "approval", decision: "approve", executionId: id }),
    )
    clock.t += MINUTE
    await tick()
    expect([execution(id).status, calls.length]).toEqual(["waiting", 0])
  })
})

describe("retry は承認を飛ばせない", () => {
  test("期限の切れた承認待ちは、承認待ちに戻り、同じ介入を頼み直す", async () => {
    const { exec, id, approvalId, clock, tick, execution, count, deps, calls } = await waitingOne()
    clock.t = NOW + ANSWER_WITHIN_MS
    await tick()
    await exec.batch(closeDue(clock.t))
    expect(execution(id).status).toBe("expired")
    clock.t += MINUTE
    expect(await retryExecution(exec, id, clock.t, deps.targets)).toMatchObject({ ok: true, execution: { status: "waiting", approval: "pending", dueAt: clock.t + ANSWER_WITHIN_MS } })
    expect(await readIntervention(exec, approvalId, clock.t)).toMatchObject({ status: "pending", createdAt: clock.t, expiresAt: clock.t + ANSWER_WITHIN_MS, decision: null })
    expect(count("observation_events WHERE type = 'intervention.requested'")).toBe(2)
    await tick()
    expect(calls).toEqual([])
  })

  test("人が断った実行は409", async () => {
    const { exec, id, approvalId, clock, answer, deps } = await waitingOne()
    await answer(approvalId, "reject")
    expect(await retryExecution(exec, id, clock.t + 1, deps.targets)).toEqual({ ok: false, status: 409, error: "人が断った実行は送り直せない" })
  })

  test("承認なしで作った実行も、宛先が承認必須に変わっていれば承認待ちに戻る", async () => {
    const targets: Targets = { gate: { origin: "https://gate.example.com" } }
    const { exec, id, clock, deps, tick, calls, execution } = await waitingOne({}, targets, 400)
    expect([calls.length, execution(id).status]).toEqual([1, "failed"])
    deps.targets = { gate: { origin: "https://gate.example.com", approval: true } }
    expect(await retryExecution(exec, id, clock.t + 1, deps.targets)).toMatchObject({ ok: true, execution: { status: "waiting", approval: "pending" } })
    await tick()
    expect(calls.length).toBe(1)
  })

  test("版を変えて承認の要らない宛先にしても、古い実行は保存した要求の宛先で決める", async () => {
    const { exec, id, hookId, clock, deps, tick } = await waitingOne()
    clock.t = NOW + ANSWER_WITHIN_MS
    await tick()
    expect(await updateHook(exec, hookId, { version: 1, definition: definitionOf({ target: "open" }), createdBy: null }, clock.t)).toMatchObject({ ok: true })
    expect(await retryExecution(exec, id, clock.t + 1, deps.targets)).toMatchObject({ ok: true, execution: { status: "waiting", approval: "pending" } })
  })

  test("いまの版に policy.approval を足すと、前の版で作った実行の retry も承認待ちになる", async () => {
    const { exec, id, hookId, clock, deps, calls, execution } = await waitingOne({ target: "open" }, undefined, 400)
    expect([calls.length, execution(id).status]).toEqual([1, "failed"])
    await updateHook(exec, hookId, { version: 1, definition: definitionOf({ target: "open", policy: { approval: true } }), createdBy: null }, clock.t)
    expect(await retryExecution(exec, id, clock.t + 1, deps.targets)).toMatchObject({ ok: true, execution: { status: "waiting", approval: "pending" } })
  })

  test("人がいまの版で policy.approval を外しても、承認を求めた版で作った実行の retry は承認待ちに戻る", async () => {
    const { exec, id, hookId, clock, deps, tick } = await waitingOne({ target: "open", policy: { approval: true } })
    clock.t = NOW + ANSWER_WITHIN_MS
    await tick()
    expect(await updateHook(exec, hookId, { version: 1, definition: definitionOf({ target: "open" }), createdBy: null }, clock.t)).toMatchObject({ ok: true })
    expect(await retryExecution(exec, id, clock.t + 1, deps.targets)).toMatchObject({ ok: true, execution: { status: "waiting", approval: "pending" } })
  })

  test("1時間の上限で止まった後に有効に戻すと、承認前の実行は承認待ちに戻り、承認した実行は承認済みのまま送る", async () => {
    const w = world()
    const hookId = await w.hook(definitionOf({ policy: { maxPerHour: 1 } }))
    const [e1, e2, e3] = [w.event(), w.event(), w.event()]
    await w.tick()
    await w.answer(`${hookId}:${e1}:approval`, "approve")
    await w.tick()
    await w.answer(`${hookId}:${e2}:approval`, "approve")
    await w.tick()
    expect(w.calls.length).toBe(1)
    expect(w.db.query("SELECT enabled, stopped_reason FROM hooks").get()).toEqual({ enabled: 0, stopped_reason: "hourly_limit" })
    for (const e of [e2, e3]) expect(w.execution(`${hookId}:${e}`).status).toBe("cancelled")

    w.clock.t += HOUR
    expect(await updateHook(w.exec, hookId, { version: 1, enabled: true, createdBy: null }, w.clock.t)).toMatchObject({ ok: true })
    expect(await retryExecution(w.exec, `${hookId}:${e3}`, w.clock.t, w.deps.targets)).toMatchObject({ ok: true, execution: { status: "waiting", approval: "pending" } })
    expect(await retryExecution(w.exec, `${hookId}:${e2}`, w.clock.t, w.deps.targets)).toMatchObject({ ok: true, execution: { status: "pending", approval: "approved" } })
    await w.tick()
    expect(w.calls.map((c) => c.headers["idempotency-key"])).toEqual([`${hookId}:${e1}`, `${hookId}:${e2}`])
  })
})

describe("トークンが PATCH で policy.approval を外す", () => {
  test("トークンは403で版が進まない。人は外せる。トークンでも、残したままの変更と、足す変更はできる", async () => {
    const w = world()
    const hookId = await w.hook(definitionOf({ target: "open", policy: { approval: true } }))
    const patch = (version: number, policy: Policy | undefined, lockedApproval: boolean, name = "頼む") =>
      updateHook(w.exec, hookId, { version, definition: definitionOf({ target: "open", policy, name }), createdBy: null, lockedApproval }, w.clock.t)
    for (const policy of [undefined, {}, { approval: false }, { maxPerHour: 5 }]) expect(await patch(1, policy, true)).toEqual({ ok: false, status: 403, error: "policy.approval を外せるのは人だけ" })
    expect(w.count("hook_versions")).toBe(1)
    expect(await patch(1, { approval: true }, true, "名前だけ変える")).toMatchObject({ ok: true, hook: { version: 2 } })
    const dropped = await patch(2, undefined, false)
    expect(dropped.ok && [dropped.hook.version, dropped.hook.definition.policy]).toEqual([3, undefined])
    expect(await patch(3, { approval: true }, true)).toMatchObject({ ok: true, hook: { version: 4 } })
    expect(await updateHook(w.exec, hookId, { version: 4, enabled: false, createdBy: null, lockedApproval: true }, w.clock.t)).toMatchObject({ ok: true })
  })
})

describe("送る直前の確認", () => {
  test("承認必須の宛先へ、承認されていない pending の行を直接入れても送らず、approval_required で終える", async () => {
    for (const [target, approval, sends] of [
      ["gate", null, 0],
      ["gate", "pending", 0],
      ["gate", "rejected", 0],
      ["gate", "approved", 1],
      ["open", null, 1],
    ] as const) {
      const w = world()
      const hookId = await w.hook(definitionOf({ target }))
      const eventId = w.event()
      const request = JSON.stringify({ target, method: "POST", path: "/runs", headers: {}, body: { text: "x" }, acceptStatus: [] })
      w.db
        .prepare("INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, request, approval, created_at, updated_at) VALUES (?, ?, 1, ?, 0, 'pending', 0, 3, ?, ?, ?, ?, ?, ?)")
        .run(`${hookId}:x`, hookId, eventId, NOW, NOW + DAY, request, approval, NOW, NOW)
      await sendDue(w.exec, w.deps)
      expect({ target, approval, sent: w.calls.length }).toEqual({ target, approval, sent: sends })
      if (sends === 0) expect(w.execution(`${hookId}:x`)).toMatchObject({ status: "failed", error_code: "approval_required" })
    }
  })

  test("approval_required は連続の失敗に数えず、Hook を止めない。ほかの失敗は前と同じに数え、retry すれば承認待ちに戻る", async () => {
    const w = world()
    const hookId = await w.hook(definitionOf({ target: "gate" }))
    const request = JSON.stringify({ target: "gate", method: "POST", path: "/runs", headers: {}, body: { text: "x" }, acceptStatus: [] })
    const put = (key: string, target = "gate") =>
      w.db
        .prepare("INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, request, created_at, updated_at) VALUES (?, ?, 1, ?, 0, 'pending', 0, 1, ?, ?, ?, ?, ?)")
        .run(`${hookId}:${key}`, hookId, w.event(), w.clock.t, w.clock.t + DAY, target === "gate" ? request : request.replace('"gate"', '"open"'), w.clock.t, w.clock.t)
    const hookRow = () => w.db.query("SELECT enabled, consecutive_failures AS failures, stopped_reason AS reason FROM hooks WHERE id = ?").get(hookId)
    w.db.prepare("UPDATE hooks SET consecutive_failures = 2 WHERE id = ?").run(hookId)
    for (const key of ["a", "b", "c", "d"]) {
      put(key)
      w.clock.t += MINUTE
      await sendDue(w.exec, w.deps)
      expect([key, w.execution(`${hookId}:${key}`).error_code]).toEqual([key, "approval_required"])
    }
    expect(hookRow()).toEqual({ enabled: 1, failures: 2, reason: null })
    expect(w.calls).toEqual([])
    expect(w.count("observation_events WHERE type = 'hook.stopped'")).toBe(0)

    expect(await retryExecution(w.exec, `${hookId}:a`, w.clock.t, w.deps.targets)).toMatchObject({ ok: true, execution: { status: "waiting", approval: "pending" } })

    w.reply.next = () => new Response("no", { status: 400 })
    put("e", "open")
    w.clock.t += MINUTE
    await sendDue(w.exec, w.deps)
    expect(w.execution(`${hookId}:e`).error_code).toBe("rejected")
    expect(hookRow()).toEqual({ enabled: 0, failures: 3, reason: "consecutive_failures" })
  })

  test("重なった tick の prepareWaiting は、承認待ちの行を pending に書き換えない。設定から承認を外した古い tick でも同じ", async () => {
    for (const targets of [undefined, { gate: { origin: "https://gate.example.com" } }]) {
      const { db, id, deps, exec, execution, clock } = await waitingOne()
      db.prepare("UPDATE executions SET due_at = ? WHERE id = ?").run(clock.t, id)
      if (targets) deps.targets = targets
      clock.t += MINUTE
      await prepareWaiting(exec, deps)
      expect(execution(id)).toMatchObject({ status: "waiting", approval: "pending", expires_at: NOW + ANSWER_WITHIN_MS })
    }
  })
})
