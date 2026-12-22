import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { dispatch } from "../../../src/core/hooks/dispatch"
import { LIMITED_DEFAULT_MS, LIMITED_MAX_MS, LIMITED_MIN_MS } from "../../../src/core/hooks/classify"
import { PARALLEL_SENDS, SENDS_PER_TICK, sendDue } from "../../../src/core/hooks/send"
import { createHook, deleteHook, retryExecution } from "../../../src/core/hooks/store"
import {
  acceptedRun,
  CHECKS_PER_TICK,
  JSON_DEPTH_MAX,
  nextCheckAt,
  PARALLEL_CHECKS,
  QUESTION_CHARS,
  readRun,
  RECHECK_AFTER_MS,
  RUN_ID_CHARS,
  TRACK_WITHIN_MS,
  trackingDue,
  trackRuns,
} from "../../../src/core/hooks/track"
import type { HookDefinition, HookDeps, HttpAction, Policy, Targets, Track } from "../../../src/core/hooks/types"
import { ANSWER_WITHIN_MS } from "../../../src/core/interventions"
import { planRecord } from "../../../src/core/store"
import type { Executor, Json, Statement } from "../../../src/core/types"
import { showAll } from "../../helpers/boundaries"
import { migratedExecutor } from "../../helpers/sqlite"

const NOW = Date.parse("2026-12-17T00:00:00Z")
const SECOND = 1000
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const SECRET = 'tok"S3CRET/é-0123456789'
const ORIGIN = "https://jobs.example.com"

// 設計の3.2の例
const TRACK: Track = {
  id: "run.id",
  path: "/api/runs/{{run.id}}",
  state: ["run.error.kind", "run.state"],
  states: { queued: ["queued"], running: ["starting", "running"], needs_input: ["needs-input", "needs-env"], succeeded: ["done"], failed: ["failed"], cancelled: ["cancelled"] },
  url: "run.threadUrl",
  artifactUrls: ["run.prUrl"],
  question: "run.error.message",
  error: "run.error.message",
}

type Call = { method: string; url: string; headers: Headers; body: string | null; redirect: string | undefined }
type Respond = (call: Call) => Response | Promise<Response>

const runOf = (over: { [key: string]: Json } = {}) => ({ run: { id: "r1", state: "queued", ...over } })
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers })

const definitionOf = (over: { name?: string; event?: string; track?: Track | null; policy?: Policy; acceptStatus?: number[]; path?: string } = {}): HookDefinition => ({
  name: over.name ?? "頼む",
  trigger: { event: over.event ?? "test.asked" },
  conditions: [],
  action: {
    type: "http",
    target: "jobs",
    method: "POST",
    path: over.path ?? "/api/runs",
    headers: { authorization: "Bearer {{secret.token}}", "x-team": "a" },
    body: { text: "頼む" },
    acceptStatus: over.acceptStatus ?? [],
    ...(over.track === null ? {} : { track: over.track ?? TRACK }),
  },
  ...(over.policy ? { policy: over.policy } : {}),
})

const retry: (exec: Executor, id: string, now: number, targets: Targets) => ReturnType<typeof retryExecution> = retryExecution

type Row = Record<string, unknown>

function world({ accept = () => json(runOf(), 202), read = () => json(runOf()) }: { accept?: Respond; read?: Respond } = {}) {
  const { db, exec } = migratedExecutor()
  const clock = { t: NOW }
  const calls: Call[] = []
  const answers = { accept, read }
  const deps: HookDeps = {
    targets: { jobs: { origin: ORIGIN }, gone: { origin: "https://gone.example.com" } },
    secrets: { jobs: { token: SECRET } },
    readers: {},
    boundaries: showAll(["test", "execution", "intervention", "hook"]),
    fetch: async (url, init) => {
      const call: Call = { method: init.method ?? "GET", url, headers: new Headers(init.headers), body: (init.body ?? null) as string | null, redirect: init.redirect }
      calls.push(call)
      return (call.method === "GET" ? answers.read : answers.accept)(call)
    },
    now: () => clock.t,
    log: () => {},
  }
  const all = (sql: string, ...params: (string | number)[]) => db.query(sql).all(...params) as Row[]
  const hook = async (definition = definitionOf()) => {
    const created = await createHook(exec, { definition, enabled: true, createdBy: null }, clock.t)
    if (!created.ok) throw new Error(created.error)
    return created.hook.id
  }
  let keys = 0
  const event = (type = "test.asked", resource: string | null = "test:1") =>
    db.prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at) VALUES ('test', ?, ?, ?, ?, ?)").run(type, `k${++keys}`, resource, clock.t, clock.t).lastInsertRowid
  const send = async () => {
    await dispatch(exec, deps)
    await sendDue(exec, deps)
  }
  return {
    db,
    exec,
    deps,
    clock,
    calls,
    answers,
    hook,
    event,
    send,
    all,
    track: (over: Executor = exec) => trackRuns(over, deps),
    gets: () => calls.filter((c) => c.method === "GET").map((c) => c.url.slice(ORIGIN.length)),
    executions: () => all("SELECT * FROM executions ORDER BY rowid"),
    run: () => all("SELECT * FROM executions ORDER BY rowid")[0],
    results: () => all("SELECT type, dedup_key, resource_id, cause_execution_id, depth, after, payload FROM observation_events WHERE source = 'execution' ORDER BY id").map((e): Row => ({ ...e, after: JSON.parse(e.after as string) })),
    interventions: () => all("SELECT id, execution_id, kind, status, question, created_at, expires_at FROM interventions ORDER BY id"),
  }
}
type World = ReturnType<typeof world>

/** 送り終わり、次の分に読む所まで進める */
async function asked(o: Parameters<typeof world>[0] & { definition?: HookDefinition; count?: number } = {}) {
  const w = world(o)
  const hookId = await w.hook(o.definition)
  for (let i = 0; i < (o.count ?? 1); i++) w.event()
  await w.send()
  w.clock.t += MINUTE
  return { ...w, hookId }
}

const resultOf = (row: Row) => JSON.parse(row.result as string) as Row
const typesOf = (w: Pick<World, "results">) => w.results().map((e) => e.type)

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}
// 1つの Hook の実行は1件ずつ送る。ほかの送り手が空振りした取る文も、1回の tick の数に入る
const SENT_PER_TICK_FOR_ONE_HOOK = SENDS_PER_TICK - (PARALLEL_SENDS - 1)
async function sendAll(w: { send: () => Promise<void> }, count: number): Promise<void> {
  for (let i = 0; i < Math.ceil(count / SENT_PER_TICK_FOR_ONE_HOOK); i++) await w.send()
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !condition(); i++) await new Promise((r) => setTimeout(r, 0))
  if (!condition()) throw new Error("待った条件にならなかった")
}

describe("readRun", () => {
  test("state を前から見て、値が states にある最初のものに決める", () => {
    const state = (run: Json) => readRun(TRACK, { run }).state
    expect(state({ state: "failed", error: { kind: "needs-input" } })).toBe("needs_input")
    expect(state({ state: "failed", error: { kind: "crashed" } })).toBe("failed")
    expect(state({ state: "starting", error: null })).toBe("running")
    expect(state({ state: "paused" })).toBe(null)
    expect(state({})).toBe(null)
    expect(state("done")).toBe(null)
  })

  test("相手の値は文字列にして比べる。継承した名前、null、値の組には当たらない", () => {
    const track: Track = { ...TRACK, state: "s", states: { succeeded: ["true", "0"], failed: ["1.5", "null", "[object Object]", "a"] } }
    const states = ([true, 0, 1.5, "true", null, {}, ["a"], "constructor", "__proto__"] as Json[]).map((s) => readRun(track, { s }).state)
    expect(states).toEqual(["succeeded", "succeeded", "failed", "succeeded", null, null, null, null, null])
    expect(readRun({ ...track, state: "constructor" }, {}).state).toBe(null)
  })

  test("URL は http と https だけを残す", () => {
    const track: Track = { ...TRACK, url: "0", artifactUrls: Array.from({ length: 10 }, (_, i) => String(i)) }
    const urls = ["javascript:alert(1)", "JavaScript:alert(1)", "\njava\tscript:alert(1)", "data:text/html,x", "//example.com", "/path", "", 7, `https://example.com/${"a".repeat(2000)}`, "https://example.com/pr/7"]
    expect(readRun(track, urls)).toMatchObject({ url: null, artifactUrls: ["https://example.com/pr/7"] })
    expect(readRun(track, ["HTTP://example.com/a"])).toMatchObject({ url: "HTTP://example.com/a", artifactUrls: ["HTTP://example.com/a"] })
  })

  test("質問と失敗の文は、書いた場所が無ければ null、値の組なら JSON の文字にし、長さに上限がある", () => {
    expect(readRun(TRACK, { run: {} })).toEqual({ state: null, url: null, artifactUrls: [], question: null, error: null })
    expect(readRun({ ...TRACK, error: undefined, question: undefined }, { run: { error: { message: "x" } } })).toMatchObject({ question: null, error: null })
    expect(readRun({ ...TRACK, error: "run.error" }, { run: { error: { code: 7 } } }).error).toBe('{"code":7}')
    const long = readRun(TRACK, { run: { error: { message: "😀".repeat(20_000) } } })
    expect([Array.from(long.question ?? "").length, Array.from(long.error ?? "").length]).toEqual([QUESTION_CHARS, 2000])
  })
})

describe("失敗の符号とやり直せる時刻（#157）", () => {
  const track: Track = { ...TRACK, errorCode: "run.error.code", retryAt: "run.error.resetAt" }
  const at = (error: Json) => {
    const { errorCode, retryAt } = readRun(track, { run: { error } })
    return [errorCode, retryAt]
  }

  test("符号は、200文字までの文字列か数。時刻は、ミリ秒の整数だけを読む", () => {
    expect(at({ code: "claude_limit", resetAt: 1_798_000_000_000 })).toEqual(["claude_limit", 1_798_000_000_000])
    expect(at({ code: 7, resetAt: null })).toEqual(["7", null])
    for (const code of [null, "", true, {}, ["a"], "a".repeat(201)] as Json[]) expect(at({ code })).toEqual([null, null])
    for (const resetAt of ["2026-12-23T03:00:00Z", "1798000000000", 1_798_000_000, 1_798_000_000_000.5, 0, -1, 1e13, 1e300, true, {}] as Json[]) expect(at({ resetAt })).toEqual([null, null])
    expect(at(null)).toEqual([null, null])
  })

  test("場所を書いた Hook だけが、結果の JSON に残す。次の読み取りで無くなれば null に戻る", async () => {
    const answers: { [key: string]: Json }[] = [{ state: "running", error: { code: "claude_limit", resetAt: 1_798_000_000_000 } }, { state: "failed", error: { code: "run_without_pr" } }]
    const w = await asked({ definition: definitionOf({ track }), read: () => json(runOf(answers.shift())) })
    await w.track()
    expect(resultOf(w.run())).toMatchObject({ errorCode: "claude_limit", retryAt: 1_798_000_000_000 })
    w.clock.t += MINUTE
    await w.track()
    expect(resultOf(w.run())).toMatchObject({ errorCode: "run_without_pr", retryAt: null })
    const plain = await asked({ read: () => json(runOf({ state: "failed", error: { code: "x", resetAt: 1_798_000_000_000 } })) })
    await plain.track()
    expect(Object.keys(resultOf(plain.run()) as object)).toEqual(["url", "artifactUrls", "error", "checkError"])
  })

  test("受け付けの応答で断られたときも、符号を残す", () => {
    expect(acceptedRun(track, 409, JSON.stringify({ run: { error: { code: "closed" } } }), (t) => t)).toMatchObject({ runState: "failed", result: { errorCode: "closed", retryAt: null } })
  })
})

describe("送った直後（3.3）", () => {
  const accepted = async (accept: Respond, acceptStatus = [409]) => {
    const w = world({ accept })
    const hookId = await w.hook(definitionOf({ acceptStatus }))
    w.db.prepare("UPDATE hooks SET consecutive_failures = 1").run()
    w.event()
    await w.send()
    const { failures } = w.db.query("SELECT consecutive_failures AS failures FROM hooks WHERE id = ?").get(hookId) as { failures: number }
    const { status, run_id, run_state, check_at, finished_at } = w.run()
    return { w, row: { status, run_id, run_state, failures }, checkAfter: (check_at as number) - NOW, finished_at }
  }

  test.each([
    ["2xx で id がある", () => json(runOf(), 202), { status: "sent", run_id: "r1", run_state: "queued", failures: 0 }, MINUTE],
    ["acceptStatus で id がある", () => json(runOf(), 409), { status: "sent", run_id: "r1", run_state: "queued", failures: 0 }, MINUTE],
    ["2xx で id が無い", () => json({ ok: true }), { status: "sent", run_id: null, run_state: "unknown", failures: 0 }, 0],
    ["2xx で JSON でない", () => new Response("ok"), { status: "sent", run_id: null, run_state: "unknown", failures: 0 }, 0],
    ["acceptStatus で id が無い", () => json({ error: "閉じている" }, 409), { status: "sent", run_id: null, run_state: "failed", failures: 0 }, 0],
    ["それ以外の 4xx", () => json(runOf(), 400), { status: "failed", run_id: null, run_state: null, failures: 2 }, 0],
    ["一時的な失敗", () => json(runOf(), 503), { status: "pending", run_id: null, run_state: null, failures: 1 }, 0],
    ["429", () => json(runOf(), 429), { status: "pending", run_id: null, run_state: null, failures: 1 }, 0],
  ] as [string, Respond, Row, number][])("%s", async (_, accept, row, checkAfter) => {
    expect(await accepted(accept)).toMatchObject({ row, checkAfter })
  })

  test("終わった4つの行は、どれも次の tick で結果の Event になる。GET は送らず、応答の JSON を payload に残す", async () => {
    for (const [accept, type, error, payload] of [
      [() => json({ ok: true }), "execution.unknown", null, { ok: true }],
      [() => new Response("ok"), "execution.unknown", null, null],
      [() => json({ error: "閉じている", run: { error: { message: "閉じている" } } }, 409), "execution.failed", "閉じている", { error: "閉じている", run: { error: { message: "閉じている" } } }],
      [() => json({ error: "no" }, 400), "execution.failed", null, { error: "no" }],
    ] as [Respond, string, string | null, Json][]) {
      const { w, finished_at } = await accepted(accept)
      const before = w.run()
      w.clock.t += MINUTE
      await w.track()
      expect(w.gets()).toEqual([])
      expect(w.results()).toMatchObject([{ type, dedup_key: `${before.id}:${finished_at}`, depth: 1, payload: payload && JSON.stringify(payload), after: { status: before.status, runState: before.run_state, runId: null, error } }])
      expect(w.run()).toMatchObject({ status: before.status, run_state: before.run_state, check_at: null, run_finished_at: before.run_state === null ? null : w.clock.t })
    }
  })

  const idOf = (id: Json) => acceptedRun(TRACK, 200, JSON.stringify({ run: { id } }), (t) => t)

  test("id は、空でない文字列か数で、200文字まで。別の path になる id は受けない", () => {
    const long = "a".repeat(RUN_ID_CHARS)
    for (const [id, runId] of [["r1", "r1"], [7, "7"], [0, "0"], [1.5, "1.5"], [long, long], ["a/../b", "a/../b"], ["a?b#c", "a?b#c"], ["日本", "日本"]]) expect(idOf(id)).toMatchObject({ runId, runState: "queued" })
    for (const id of ["", null, true, {}, ["r1"], `${long}a`, "..", ".", 2 ** 53]) expect(idOf(id)).toMatchObject({ runId: null, runState: "unknown", result: { checkError: expect.stringContaining("run.id") } })
  })

  test("応答が大きくて切れても、深くても、例外にせず、id の無い応答として扱う", () => {
    const deep = (n: number) => `{"run":{"id":"r1"},"x":${"[".repeat(n)}${"]".repeat(n)}}`
    expect(acceptedRun(TRACK, 202, deep(JSON_DEPTH_MAX - 1), (t) => t).runId).toBe("r1")
    for (const text of [deep(JSON_DEPTH_MAX), deep(30_000), '{"run":{"id":"r1"},"x":"', "", "null", "[]"]) expect(acceptedRun(TRACK, 202, text, (t) => t)).toMatchObject({ runId: null, runState: "unknown" })
  })

  test("受け付けられた応答にある URL は、最初の読み取りの前から残す", async () => {
    const w = world({ accept: () => json(runOf({ threadUrl: "https://jobs.example.com/t/1" }), 202) })
    await w.hook()
    w.event()
    await w.send()
    expect(resultOf(w.run())).toEqual({ url: "https://jobs.example.com/t/1", artifactUrls: [], error: null, checkError: null })
  })
})

describe("次に読む時刻（4.2）", () => {
  test.each([
    ["ずれない", NOW, () => 0, [10, 9, 6, 18, 21]],
    ["数秒ずれる", NOW + 3 * SECOND, (minute: number) => ((minute * 7) % 11) * SECOND, [10, 8, 6, 18, 21]],
  ])("毎分の tick が%sとき、経過の1割おきに、1分から60分の間隔で、見切る最後の1回を入れて64回まで読む", (_, acceptedAt, late, expected) => {
    const reads: number[] = []
    let checkAt: number | null = nextCheckAt(acceptedAt, acceptedAt)
    for (let minute = 1; checkAt !== null && minute <= 26 * 60; minute++) {
      const now: number = NOW + minute * MINUTE + late(minute)
      if (checkAt > now) continue
      reads.push(minute)
      checkAt = nextCheckAt(acceptedAt, now)
    }
    const within = (from: number, to: number) => reads.filter((m) => m > from && m <= to)
    const counts = [[0, 10], [10, 30], [30, 60], [60, 360], [360, Infinity]].map(([from, to]) => within(from, to).length)
    const gaps = reads.map((m, i) => ({ m, gap: m - (reads[i - 1] ?? 0) }))
    const widest = (from: number, to: number) => Math.max(...gaps.filter(({ m }) => m > from && m <= to).map(({ gap }) => gap))
    expect(checkAt).toBe(null)
    expect({ counts, widest: [widest(0, 10), widest(10, 30), widest(30, 60), widest(60, 360), widest(360, 1440)] }).toEqual({ counts: expected, widest: [1, 3, 6, 31, 60] })
  })

  test("24時間ちょうどで null になり、その1ミリ秒前は次の分を返す", () => {
    expect(nextCheckAt(NOW, NOW + TRACK_WITHIN_MS)).toBe(null)
    expect(nextCheckAt(NOW, NOW + TRACK_WITHIN_MS - 1)).toBe(NOW + TRACK_WITHIN_MS - MINUTE + HOUR)
    expect(nextCheckAt(NOW, NOW)).toBe(NOW + MINUTE)
  })
})

describe("読んだ結果（4.1の表）", () => {
  const readOnce = async (read: Respond, o: { elapsed?: number; definition?: HookDefinition } = {}) => {
    const w = await asked({ read, definition: o.definition })
    if (o.elapsed !== undefined) w.clock.t = NOW + o.elapsed
    await w.track()
    return w
  }

  test("GET は、送った要求と同じ宛先と header で、id を入れた path に1回送る。転送は追わない", async () => {
    const w = await readOnce(() => json(runOf({ state: "running" })))
    const [post, get, ...rest] = w.calls
    expect(rest).toEqual([])
    expect({ ...get, headers: Object.fromEntries(get.headers as unknown as Iterable<[string, string]>) }).toEqual({
      method: "GET",
      url: `${ORIGIN}/api/runs/r1`,
      headers: Object.fromEntries(post.headers as unknown as Iterable<[string, string]>),
      body: null,
      redirect: "manual",
    })
    expect(get.headers.get("authorization")).toBe(`Bearer ${SECRET}`)
  })

  test("終わっていなければ、その状態を書き、次の分に読む。Event は作らない", async () => {
    const w = await readOnce(() => json(runOf({ state: "running", threadUrl: "https://jobs.example.com/t/1" })))
    expect(w.run()).toMatchObject({ status: "sent", run_state: "running", check_at: w.clock.t + MINUTE, run_finished_at: null })
    expect(resultOf(w.run())).toEqual({ url: "https://jobs.example.com/t/1", artifactUrls: [], error: null, checkError: null })
    expect(w.results()).toEqual([])
  })

  test.each([
    ["succeeded", { state: "done", prUrl: "https://github.com/example/app/pull/7", threadUrl: "https://jobs.example.com/t/1" }, { url: "https://jobs.example.com/t/1", artifactUrls: ["https://github.com/example/app/pull/7"], error: null }],
    ["failed", { state: "failed", error: { kind: "crashed", message: "落ちた" } }, { url: null, artifactUrls: [], error: "落ちた" }],
    ["cancelled", { state: "cancelled" }, { url: null, artifactUrls: [], error: null }],
    ["needs_input", { state: "failed", error: { kind: "needs-input", message: "どちらにするか" } }, { url: null, artifactUrls: [], error: "どちらにするか" }],
  ])("%s になれば、読むのをやめ、5.1の形の Event を1つ書く", async (state, run, values) => {
    const body = runOf(run)
    const w = await readOnce(() => json(body))
    const { id } = w.run()
    expect(w.run()).toMatchObject({ status: "sent", run_state: state, check_at: null, run_finished_at: w.clock.t, updated_at: w.clock.t })
    expect(resultOf(w.run())).toEqual({ ...values, checkError: null })
    expect(w.results()).toEqual([
      {
        type: `execution.${state}`,
        dedup_key: `jobs:/api/runs/r1:${state}`,
        resource_id: "test:1",
        cause_execution_id: id,
        depth: 1,
        payload: JSON.stringify(body),
        after: { executionId: id, hookId: w.hookId, hookName: "頼む", status: "sent", runState: state, runId: "r1", ...values, responseStatus: 202 },
      },
    ])
    expect(w.interventions()).toEqual(state === "needs_input" ? [{ id: `${id}:question`, execution_id: id, kind: "question", status: "pending", question: "どちらにするか", created_at: w.clock.t, expires_at: w.clock.t + ANSWER_WITHIN_MS }] : [])
    w.clock.t += HOUR
    await w.track()
    expect([w.gets().length, w.results().length]).toEqual([1, 1])
  })

  test.each([
    ["状態の値が states に無い", () => json(runOf({ state: "paused" })), "run.state は paused"],
    ["状態の場所に値が無い", () => json({ ok: true }), "run.state は 無し"],
    ["JSON でない", () => new Response("<html>"), "JSON でない"],
    ["302", () => new Response(null, { status: 302, headers: { location: "https://login.example.com" } }), "HTTP 302"],
    ["401", () => json({}, 401), "HTTP 401"],
    ["Retry-After の無い 403", () => json({}, 403), "HTTP 403"],
    ["500", () => json({}, 500), "HTTP 500"],
    ["つながらない", () => Promise.reject(new TypeError("Connection refused")), "TypeError: Connection refused"],
  ] as [string, Respond, string][])("%s なら、状態と前の結果を変えず、理由を残して次の分にまた読む", async (_, read, reason) => {
    const w = await asked({ read: () => json(runOf({ state: "running", threadUrl: "https://jobs.example.com/t/1" })) })
    await w.track()
    w.answers.read = read
    w.clock.t += MINUTE
    await w.track()
    expect(w.run()).toMatchObject({ status: "sent", run_state: "running", check_at: w.clock.t + MINUTE, run_finished_at: null })
    expect(resultOf(w.run())).toEqual({ url: "https://jobs.example.com/t/1", artifactUrls: [], error: null, checkError: expect.stringContaining(reason) })
    expect(w.db.query("SELECT enabled, consecutive_failures FROM hooks").get()).toEqual({ enabled: 1, consecutive_failures: 0 })
    w.answers.read = () => json(runOf({ state: "done" }))
    w.clock.t += MINUTE
    await w.track()
    expect([w.run().run_state, resultOf(w.run()), typesOf(w)]).toEqual(["succeeded", { url: "https://jobs.example.com/t/1", artifactUrls: [], error: null, checkError: null }, ["execution.succeeded"]])
  })

  test("宛先が設定から消えたら GET を送らず、戻れば読む", async () => {
    const w = await asked({ read: () => json(runOf({ state: "done" })) })
    const { targets } = w.deps
    w.deps.targets = { gone: targets.gone }
    await w.track()
    expect([w.gets(), w.run().run_state, resultOf(w.run()).checkError]).toEqual([[], "queued", "宛先 jobs が設定に無い"])
    w.deps.targets = targets
    w.clock.t += MINUTE
    await w.track()
    expect(typesOf(w)).toEqual(["execution.succeeded"])
  })

  test.each([404, 410])("%d なら unknown で終える", async (status) => {
    const w = await readOnce(() => json({ error: "no such run" }, status))
    expect(w.run()).toMatchObject({ status: "sent", run_state: "unknown", check_at: null, run_finished_at: w.clock.t })
    expect(resultOf(w.run()).checkError).toBe(`HTTP ${status}`)
    expect(w.results()).toMatchObject([{ type: "execution.unknown", dedup_key: "jobs:/api/runs/r1:unknown", payload: '{"error":"no such run"}', after: { runState: "unknown", error: null } }])
  })

  test.each([
    ["429 で Retry-After が無い", 429, undefined, LIMITED_DEFAULT_MS],
    ["429 で短い", 429, "1", LIMITED_MIN_MS],
    ["429 で長い", 429, "99999999", LIMITED_MAX_MS],
    ["403 で30分", 403, "1800", 30 * MINUTE],
  ] as [string, number, string | undefined, number][])("%s なら、4.2の間隔と Retry-After の遅いほうまで待つ", async (_, status, retryAfter, wait) => {
    const w = await readOnce(() => json({}, status, retryAfter ? { "retry-after": retryAfter } : {}))
    expect(w.run()).toMatchObject({ run_state: "queued", check_at: w.clock.t + wait })
    expect(resultOf(w.run()).checkError).toBe(`HTTP ${status}`)
  })

  test("Retry-After より4.2の間隔が遅ければ、間隔に従う", async () => {
    const w = await readOnce(() => json({}, 429, { "retry-after": "300" }), { elapsed: 10 * HOUR })
    expect(w.run().check_at).toBe(w.clock.t + HOUR)
  })

  test("送ってから24時間たっても終わらなければ unknown。1ミリ秒前なら読み続け、24時間後でも終わっていれば、その結果にする", async () => {
    const running = () => json(runOf({ state: "running" }))
    const before = await readOnce(running, { elapsed: TRACK_WITHIN_MS - 1 })
    expect([before.run().run_state, typesOf(before)]).toEqual(["running", []])
    const late = await readOnce(running, { elapsed: TRACK_WITHIN_MS })
    expect(late.run()).toMatchObject({ run_state: "unknown", check_at: null, run_finished_at: late.clock.t })
    expect(late.results()).toMatchObject([{ type: "execution.unknown", dedup_key: "jobs:/api/runs/r1:unknown" }])
    const unreadable = await readOnce(() => json({}, 500), { elapsed: TRACK_WITHIN_MS })
    expect([typesOf(unreadable), resultOf(unreadable.run()).checkError]).toEqual([["execution.unknown"], "24時間たっても終わらない: HTTP 500"])
    const limited = await readOnce(() => json({}, 429), { elapsed: TRACK_WITHIN_MS })
    expect([typesOf(limited), limited.run().check_at]).toEqual([["execution.unknown"], null])
    const done = await readOnce(() => json(runOf({ state: "done" })), { elapsed: 3 * TRACK_WITHIN_MS })
    expect(typesOf(done)).toEqual(["execution.succeeded"])
  })

  test("期限が切れて送れなかった実行も、GET を送らずに execution.failed にする。retry の後の2回目の失敗は、別の Event になる", async () => {
    const w = world({ accept: () => json({ error: "no" }, 400) })
    await w.hook()
    w.event()
    await dispatch(w.exec, w.deps)
    w.db.exec("UPDATE executions SET expires_at = due_at")
    await w.send()
    w.clock.t += MINUTE
    await w.track()
    const { id, status } = w.run()
    expect([status, w.results()]).toMatchObject(["expired", [{ type: "execution.failed", after: { status: "expired", runState: null, runId: null, responseStatus: null } }]])
    for (let i = 0; i < 2; i++) {
      expect(await retry(w.exec, id as string, w.clock.t, w.deps.targets)).toMatchObject({ ok: true })
      await w.send()
      w.clock.t += MINUTE
      await w.track()
    }
    expect([typesOf(w), new Set(w.results().map((e) => e.dedup_key)).size, w.gets()]).toEqual([["execution.failed", "execution.failed", "execution.failed"], 3, []])
  })

  test("前の版の Worker が送って run_state の無い行は、unknown で終える", async () => {
    const w = await asked()
    w.db.exec("UPDATE executions SET run_id = NULL, run_state = NULL, result = NULL")
    await w.track()
    expect([w.run().run_state, typesOf(w), w.gets()]).toEqual(["unknown", ["execution.unknown"], []])
  })

  test("取り消した実行と飛ばした実行は拾わない", async () => {
    const w = await asked()
    for (const status of ["cancelled", "skipped", "waiting", "pending", "sending"]) {
      w.db.prepare("UPDATE executions SET status = ?, check_at = 0").run(status)
      await w.track()
    }
    expect([w.gets(), w.results()]).toEqual([[], []])
  })

  test("Hook を消した後も、作った時の版の読み方で読む", async () => {
    const w = await asked({ read: () => json(runOf({ state: "done" })) })
    await deleteHook(w.exec, w.hookId, w.clock.t)
    await w.track()
    expect(w.results()).toMatchObject([{ type: "execution.succeeded", after: { hookName: "頼む" } }])
  })

  test("きっかけの Event が保持期間を過ぎて消えていても、結果の Event を書く", async () => {
    const w = await asked({ read: () => json(runOf({ state: "done" })) })
    w.db.exec("DELETE FROM observation_events WHERE source = 'test'")
    await w.track()
    expect(w.results()).toMatchObject([{ type: "execution.succeeded", resource_id: null }])

    const next = definitionOf({ name: "次", event: "execution.succeeded", track: null, path: "/send" })
    const withRun = { ...(next.action as HttpAction), body: { run: "{{event.after.runId}}" } }
    await w.hook({ ...next, conditions: [{ path: "resource.url", op: "exists" }], action: withRun })
    await w.hook({ ...next, conditions: [{ path: "resource.url", op: "exists", not: true }, { path: "event.payload.run.state", op: "eq", value: "done" }], action: withRun })
    w.db.exec("UPDATE hooks SET after_event_id = 0, active_since = 0")
    w.db.exec("UPDATE jobs SET position = '0' WHERE name = 'dispatch'")
    await w.send()
    expect(w.calls.slice(-1).map((c) => [c.url, c.body])).toEqual([[`${ORIGIN}/send`, '{"run":"r1"}']])
    expect(w.executions().map((e) => [e.depth, e.status])).toEqual([[0, "sent"], [1, "sent"]])
  })

  test("policy.review が true なら、succeeded のときだけ確認を作る", async () => {
    for (const [policy, state, kinds] of [[{ review: true }, "done", ["review"]], [{ review: false }, "done", []], [{ review: true }, "failed", []], [{}, "done", []]] as [Policy, string, string[]][]) {
      const w = await readOnce(() => json(runOf({ state })), { definition: definitionOf({ policy }) })
      expect(w.interventions().map((i) => i.kind)).toEqual(kinds)
    }
  })
})

describe("同じ結果で2回動かない（5.3の表）", () => {
  /** 何回目かの batch で落ちる tick */
  const crashingAt = (exec: Executor, at: number): Executor => {
    let n = 0
    return { batch: async (statements) => (++n === at ? Promise.reject(new Error("落ちた")) : exec.batch(statements)) }
  }
  const done = () => json(runOf({ state: "done" }))

  test("2つの tick が同時に読む: 1つだけが取り、GET も Event も1つ", async () => {
    const w = await asked({ read: done })
    await Promise.all([w.track(), w.track()])
    expect([w.gets().length, typesOf(w)]).toEqual([1, ["execution.succeeded"]])
  })

  test("取った後に落ちる: 2分たつまでは誰も読まず、2分後の tick が取り直して1つだけ書く。送るのは GET だけ", async () => {
    const w = await asked({ read: done })
    await expect(w.track(crashingAt(w.exec, 2))).rejects.toThrow("落ちた")
    expect([w.run().run_state, w.run().check_at, typesOf(w)]).toEqual(["queued", w.clock.t + RECHECK_AFTER_MS, []])
    w.clock.t += RECHECK_AFTER_MS - 1
    await w.track()
    expect(w.gets().length).toBe(1)
    w.clock.t += 1
    await w.track()
    expect([w.gets().length, w.calls.filter((c) => c.method === "POST").length, typesOf(w), w.run().run_state]).toEqual([2, 1, ["execution.succeeded"], "succeeded"])
  })

  test("遅れて戻った tick: 取り直した側が書いた後でも、書く前でも、古い結果は0行になる", async () => {
    for (const writesFirst of [true, false]) {
      const gates = [deferred<Response>(), deferred<Response>()]
      let reads = 0
      const w = await asked({ read: () => gates[reads++].promise })
      const late = w.track()
      await until(() => reads === 1)
      w.clock.t += RECHECK_AFTER_MS
      const again = w.track()
      await until(() => reads === 2)
      const settle = [
        async () => (gates[1].resolve(json(runOf({ state: "failed" }))), again),
        async () => (gates[0].resolve(done()), late),
      ]
      for (const step of writesFirst ? settle : settle.reverse()) await step()
      expect([w.run().run_state, typesOf(w)]).toEqual(["failed", ["execution.failed"]])
    }
  })

  test("失敗した実行を取った後、書く前の同じ時刻に retry が入ったら、送り直している実行を execution.failed にしない", async () => {
    const w = world({ accept: () => json({ error: "no" }, 400) })
    await w.hook()
    w.event()
    await w.send()
    w.clock.t += MINUTE
    let batches = 0
    await w.track({
      batch: async (statements) => {
        if (++batches === 2) expect(await retry(w.exec, w.run().id as string, w.clock.t, w.deps.targets)).toMatchObject({ ok: true })
        return w.exec.batch(statements)
      },
    })
    expect([batches, w.run().status, w.results()]).toEqual([2, "pending", []])
    await w.send()
    await w.track()
    expect([w.run().status, typesOf(w)]).toEqual(["failed", ["execution.failed"]])
  })

  test("遅れて戻った結果が同じ状態でも、Event と質問は1つで、先に書いた行を変えない", async () => {
    const gates = [deferred<Response>(), deferred<Response>()]
    let reads = 0
    const w = await asked({ read: () => gates[reads++].promise })
    const question = (message: string) => json(runOf({ state: "failed", error: { kind: "needs-input", message } }))
    const late = w.track()
    await until(() => reads === 1)
    w.clock.t += RECHECK_AFTER_MS
    const again = w.track()
    await until(() => reads === 2)
    gates[1].resolve(question("新しい"))
    await again
    const written = [w.run(), w.results(), w.interventions()]
    gates[0].resolve(question("古い"))
    await late
    expect([w.run(), w.results(), w.interventions()]).toEqual(written)
    expect(w.interventions()).toMatchObject([{ question: "新しい" }])
  })

  test("状態を書いた後、Event や質問を書く前に落ちる: 状態も戻り、次の tick が全部を1回だけ書く", async () => {
    for (const table of ["observation_events", "interventions"]) {
      const w = await asked({ read: () => json(runOf({ state: "failed", error: { kind: "needs-input", message: "どちら" } })) })
      w.db.exec(`CREATE TRIGGER crash BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, '落ちた'); END`)
      await expect(w.track()).rejects.toThrow("落ちた")
      expect([w.run().run_state, w.run().check_at, w.results(), w.interventions()]).toEqual(["queued", w.clock.t + RECHECK_AFTER_MS, [], []])
      w.db.exec("DROP TRIGGER crash")
      w.clock.t += RECHECK_AFTER_MS
      await w.track()
      expect([w.run().run_state, typesOf(w), w.interventions().length]).toEqual(["needs_input", ["execution.needs_input"], 1])
    }
  })

  test("2つの実行が同じ仕事を指す: どちらも終わるが、Event と介入は先に書いた実行の1つだけ。別の tick で読んでも同じ", async () => {
    for (const together of [true, false]) {
      const w = await asked({ count: 2, read: () => json(runOf({ state: "failed", error: { kind: "needs-input", message: "どちら" } })) })
      const [first, second] = w.executions()
      if (!together) w.db.prepare("UPDATE executions SET check_at = ? WHERE id = ?").run(w.clock.t + MINUTE, second.id as string)
      await w.track()
      w.clock.t += MINUTE
      await w.track()
      expect(w.executions().map((e) => [e.run_state, e.check_at])).toEqual([["needs_input", null], ["needs_input", null]])
      expect(w.results()).toMatchObject([{ type: "execution.needs_input", cause_execution_id: first.id }])
      expect(w.interventions().map((i) => i.execution_id)).toEqual([first.id])
      expect(w.all("SELECT type FROM observation_events WHERE source = 'intervention'")).toEqual([{ type: "intervention.requested" }])
    }
  })

  test("同じ id でも、読む path か宛先が違えば別の仕事で、Event は2つ", async () => {
    const w = world({ accept: () => json(runOf({ id: 7 })), read: done })
    for (const kind of ["jobs", "builds"]) await w.hook(definitionOf({ path: `/${kind}`, track: { ...TRACK, path: `/${kind}/{{run.id}}` } }))
    w.event()
    await w.send()
    w.clock.t += MINUTE
    await w.track()
    expect(w.results().map((e) => e.dedup_key)).toEqual(["jobs:/jobs/7:succeeded", "jobs:/builds/7:succeeded"])
  })

  test("読んでいる間に相手の知らせが来たら、その読み取りの結果は捨て、次の tick が読み直す", async () => {
    const gate = deferred<Response>()
    const w = await asked({ read: () => gate.promise })
    const reading = w.track()
    await until(() => w.gets().length === 1)
    w.clock.t += SECOND
    const told = { type: "test.told", dedupKey: "told", resourceExternalId: null, actor: null, occurredAt: w.clock.t, before: null, after: null, payload: null, causedBy: w.run().id as string }
    await w.exec.batch(planRecord({ id: "test" }, { events: [told], resources: [] }, w.clock.t))
    gate.resolve(json(runOf({ state: "running" })))
    await reading
    expect([w.run().run_state, w.run().check_at]).toEqual(["queued", w.clock.t])
    w.answers.read = done
    await w.track()
    expect(typesOf(w)).toEqual(["execution.succeeded"])
  })
})

describe("因果と連鎖（5.2）", () => {
  test("結果の Event で次の Hook が深さ1で1回だけ動き、元の Resource と結果の値を読める", async () => {
    const w = world({ read: () => json(runOf({ state: "done", prUrl: "https://github.com/example/app/pull/7" })) })
    await w.hook()
    const next = definitionOf({ name: "知らせる", event: "execution.succeeded", track: null, path: "/send" })
    await w.hook({ ...next, action: { ...(next.action as HttpAction), body: { run: "{{event.after.runId}}", urls: "{{event.after.artifactUrls}}", state: "{{event.payload.run.state}}", resource: "{{event.resourceId}}" } } })
    w.event()
    for (let i = 0; i < 4; i++) {
      await w.track()
      await w.send()
      w.clock.t += MINUTE
    }
    expect(w.calls.map((c) => [c.method, c.url.slice(ORIGIN.length)])).toEqual([["POST", "/api/runs"], ["GET", "/api/runs/r1"], ["POST", "/send"]])
    expect(JSON.parse(w.calls[2].body ?? "")).toEqual({ run: "r1", urls: ["https://github.com/example/app/pull/7"], state: "done", resource: "test:1" })
    expect(w.calls[2].headers.get("x-observation-untrusted")).toBe(null)
    expect(w.executions().map((e) => [e.depth, e.status, e.run_state])).toEqual([[0, "sent", "succeeded"], [1, "sent", null]])
  })
})

describe("仕事の失敗で Hook を止める（policy.stopOnRunFailures）", () => {
  const stopping = definitionOf({ policy: { stopOnRunFailures: true } })
  const hookRow = (w: Pick<World, "db">) => w.db.query("SELECT enabled, consecutive_failures AS failures, stopped_reason AS reason, stopped_at AS stoppedAt FROM hooks").get() as Row
  const stoppedEvents = (w: Pick<World, "all">) => w.all("SELECT dedup_key, after FROM observation_events WHERE type = 'hook.stopped'").map((e): Row => ({ ...e, after: JSON.parse(e.after as string) }))
  const readAs = (state: string | Respond): Respond => (typeof state === "string" ? () => json(runOf({ state })) : state)

  /** 頼むたびに別の仕事の id を返す。once は、Event を1つ作って送り、次の分に読む */
  async function runner(definition = stopping) {
    let n = 0
    const w = world({ accept: () => json(runOf({ id: `r${++n}` }), 202) })
    const hookId = await w.hook(definition)
    const lines: string[] = []
    w.deps.log = (line) => void lines.push(line)
    const once = async (state: string | Respond) => {
      w.answers.read = readAs(state)
      w.event()
      await w.send()
      w.clock.t += MINUTE
      await w.track()
      w.clock.t += MINUTE
    }
    return { ...w, hookId, lines, once }
  }

  test("送る、読むを交互に3回くり返し、3回目の failed で止め、待っている実行を取り消す", async () => {
    const w = await runner()
    await w.once("failed")
    expect(hookRow(w)).toMatchObject({ enabled: 1, failures: 1 })
    await w.once("failed")
    expect(hookRow(w)).toMatchObject({ enabled: 1, failures: 2 })
    w.answers.read = readAs("failed")
    w.event()
    await w.send()
    w.event()
    await dispatch(w.exec, w.deps)
    w.clock.t += MINUTE
    await w.track()
    const [, , third, waiting] = w.executions()
    expect(hookRow(w)).toEqual({ enabled: 0, failures: 3, reason: "consecutive_run_failures", stoppedAt: w.clock.t })
    expect([waiting.status, waiting.error_code]).toEqual(["cancelled", "hook_stopped"])
    expect(stoppedEvents(w)).toEqual([
      {
        dedup_key: `${w.hookId}:${w.clock.t}`,
        after: { hookId: w.hookId, name: "頼む", version: 1, reason: "consecutive_run_failures", consecutiveFailures: 3, executionId: third.id, errorCode: null },
      },
    ])
    expect([typesOf(w), w.lines]).toEqual([["execution.failed", "execution.failed", "execution.failed"], [`hook ${w.hookId} を止めた: consecutive_run_failures`]])
  })

  test("succeeded で0に戻す。unknown は足し、cancelled と needs_input では変えない", async () => {
    const w = await runner()
    const counts: number[] = []
    for (const state of ["failed", "failed", "done", () => json({}, 404), "cancelled", "needs-input", "failed"] as (string | Respond)[]) {
      await w.once(state)
      counts.push(hookRow(w).failures as number)
    }
    expect([counts, hookRow(w).enabled]).toEqual([[1, 2, 0, 1, 1, 1, 2], 1])
    expect(typesOf(w)).toEqual(["execution.failed", "execution.failed", "execution.succeeded", "execution.unknown", "execution.cancelled", "execution.needs_input", "execution.failed"])
  })

  test("送る段の失敗はこれまでどおり1回だけ数え、期限切れは数えない。受け付けただけでは0に戻さない", async () => {
    const w = await runner()
    const accept = w.answers.accept
    w.answers.accept = () => json({ error: "no" }, 400)
    w.event()
    await w.send()
    expect(hookRow(w).failures).toBe(1)
    w.clock.t += MINUTE
    await w.track()
    expect(hookRow(w).failures).toBe(1)
    w.answers.accept = accept
    w.event()
    await dispatch(w.exec, w.deps)
    w.db.exec("UPDATE executions SET expires_at = due_at WHERE status = 'pending'")
    await w.send()
    w.clock.t += MINUTE
    await w.track()
    expect(hookRow(w).failures).toBe(1)
    w.answers.read = readAs("failed")
    w.event()
    await w.send()
    expect(hookRow(w).failures).toBe(1)
    w.clock.t += MINUTE
    await w.track()
    expect(w.executions().map((e) => e.status)).toEqual(["failed", "expired", "sent"])
    expect([hookRow(w).failures, typesOf(w)]).toEqual([2, ["execution.failed", "execution.failed", "execution.failed"]])
  })

  test("stopOnRunFailures の無い Hook は、仕事が続けて失敗しても止めず、受け付けで0に戻す", async () => {
    for (const definition of [definitionOf(), definitionOf({ policy: { stopOnRunFailures: false } })]) {
      const w = await runner(definition)
      for (let i = 0; i < 4; i++) await w.once("failed")
      expect([hookRow(w), stoppedEvents(w)]).toEqual([{ enabled: 1, failures: 0, reason: null, stoppedAt: null }, []])
    }
  })

  test("409 で2つの実行が同じ仕事を追うとき、1回の失敗は1回だけ数える。別の tick で読んでも同じ", async () => {
    for (const together of [true, false]) {
      let n = 0
      const w = world({
        accept: () => (++n === 1 ? json(runOf({ id: "r1" }), 202) : json({ error: "動いている", code: "run_exists", ...runOf({ id: "r1", state: "running" }) }, 409)),
        read: () => json(runOf({ state: "failed" })),
      })
      await w.hook(definitionOf({ acceptStatus: [409], policy: { stopOnRunFailures: true } }))
      w.event()
      w.event()
      await w.send()
      const [, second] = w.executions()
      if (!together) w.db.prepare("UPDATE executions SET check_at = ? WHERE id = ?").run(w.clock.t + 2 * MINUTE, second.id as string)
      w.clock.t += MINUTE
      await w.track()
      w.clock.t += MINUTE
      await w.track()
      expect(w.executions().map((e) => [e.status, e.run_id, e.run_state])).toEqual([["sent", "r1", "failed"], ["sent", "r1", "failed"]])
      expect([typesOf(w), hookRow(w).failures]).toEqual([["execution.failed"], 1])
    }
  })

  test("遅れて戻った tick は数えない。取り直した側の1回だけを数える", async () => {
    for (const writesFirst of [true, false]) {
      const gates = [deferred<Response>(), deferred<Response>()]
      let reads = 0
      const w = await asked({ definition: stopping, read: () => gates[reads++].promise })
      const late = w.track()
      await until(() => reads === 1)
      w.clock.t += RECHECK_AFTER_MS
      const again = w.track()
      await until(() => reads === 2)
      const settle = [async () => (gates[1].resolve(json(runOf({ state: "failed" }))), again), async () => (gates[0].resolve(json(runOf({ state: "failed" }))), late)]
      for (const step of writesFirst ? settle : settle.reverse()) await step()
      expect([typesOf(w), hookRow(w).failures]).toEqual([["execution.failed"], 1])
    }
  })
})

describe("期限切れの Event", () => {
  test("track の無い Hook の実行が、Retry-After の無い 429 のまま24時間たつと、execution.expired を1つ書く。知らせの Hook が1回だけ送る", async () => {
    const w = world({ accept: (call) => (call.url.endsWith("/notify") ? json({}, 200) : json({}, 429)) })
    const hookId = await w.hook(definitionOf({ track: null }))
    await w.hook(definitionOf({ name: "期限切れを知らせる", event: "execution.expired", track: null, path: "/notify" }))
    w.event()
    await w.send()
    const { id } = w.run()
    expect([w.run().status, w.run().error_code]).toEqual(["pending", "limited"])
    w.clock.t += 25 * HOUR
    await w.send()
    expect(w.run().status).toBe("expired")
    expect(w.results()).toEqual([
      {
        type: "execution.expired",
        dedup_key: `${id}:expired:${w.clock.t}`,
        resource_id: "test:1",
        cause_execution_id: id,
        depth: 1,
        after: { executionId: id, hookId, hookName: "頼む", status: "expired", runState: null, runId: null, url: null, artifactUrls: [], error: null, responseStatus: 429, count: 1 },
        payload: null,
      },
    ])
    for (let i = 0; i < 3; i++) {
      w.clock.t += MINUTE
      await w.send()
    }
    expect(w.calls.filter((c) => c.url.endsWith("/notify")).length).toBe(1)
  })

  test("既定の通知先へ知らせる短い形（type notify）が、execution.expired と、仕事の失敗で止まった hook.stopped を1回ずつ送る", async () => {
    const DISCORD = "https://discord.com"
    let n = 0
    const w = world({
      accept: (call) => (call.url.startsWith(DISCORD) ? json({ id: "m1" }) : call.url.endsWith("/api/runs") ? json(runOf({ id: `r${++n}` }), 202) : json({}, 429)),
      read: () => json(runOf({ state: "failed" })),
    })
    w.deps.targets.discord = { origin: DISCORD }
    w.deps.secrets.discord = { webhookId: "hook-id-123", webhookToken: "hook-token-abc" }
    w.deps.notify = { kind: "discord", target: "discord" }
    await w.hook({ name: "知らせる", trigger: { event: ["execution.expired", "hook.stopped"] }, conditions: [], action: { type: "notify" } })
    const slow = await w.hook(definitionOf({ name: "待つ", event: "test.slow", track: null, path: "/slow" }))
    const failing = await w.hook(definitionOf({ name: "頼む", policy: { stopOnRunFailures: true } }))
    w.event("test.slow")
    await w.send()
    w.clock.t += 25 * HOUR
    await w.send()
    for (let i = 0; i < 3; i++) {
      w.event()
      await w.send()
      w.clock.t += MINUTE
      await w.track()
    }
    for (let i = 0; i < 3; i++) {
      w.clock.t += MINUTE
      await w.send()
    }
    const sent = w.calls.filter((c) => c.url.startsWith(DISCORD)).map((c) => JSON.parse(c.body as string).content)
    expect(sent).toEqual(["知らせる: execution.expired", "知らせる: hook.stopped"])
    expect(w.all("SELECT status, error_code FROM executions WHERE hook_id NOT IN (?, ?) ORDER BY rowid", slow, failing)).toEqual([
      { status: "sent", error_code: null },
      { status: "sent", error_code: null },
    ])
    expect(w.all("SELECT json_extract(after, '$.reason') AS reason FROM observation_events WHERE type = 'hook.stopped'")).toEqual([{ reason: "consecutive_run_failures" }])
  })

  test("retry の後にまた期限が切れれば、別の Event になる", async () => {
    const w = world({ accept: () => json({}, 429) })
    await w.hook(definitionOf({ track: null }))
    w.event()
    await w.send()
    w.clock.t += 25 * HOUR
    await w.send()
    expect(await retry(w.exec, w.run().id as string, w.clock.t, w.deps.targets)).toMatchObject({ ok: true })
    w.clock.t += 25 * HOUR
    await w.send()
    await w.send()
    expect([w.run().status, typesOf(w), new Set(w.results().map((e) => e.dedup_key)).size]).toEqual(["expired", ["execution.expired", "execution.expired"], 2])
  })

  test("track のある Hook の期限切れは、これまでどおり execution.failed だけになる", async () => {
    const w = world({ accept: () => json({}, 429) })
    await w.hook()
    w.event()
    await w.send()
    w.clock.t += 25 * HOUR
    await w.send()
    w.clock.t += MINUTE
    await w.track()
    await w.send()
    expect([w.run().status, w.results()]).toMatchObject(["expired", [{ type: "execution.failed", after: { status: "expired" } }]])
  })
})

describe("相手の応答がおかしいとき", () => {
  const big = JSON.stringify({ run: { id: "x", state: "done", pad: "a".repeat(70_000) } })
  const deep = (n: number) => `{"run":{"id":"x","state":"done"},"x":${"[".repeat(n)}${"]".repeat(n)}}`
  const ODD: [name: string, read: () => Response | Promise<Response>][] = [
    ["big", () => new Response(big)],
    ["not-json", () => new Response("<html>done</html>")],
    ["deep", () => new Response(deep(2_000))],
    ["deeper", () => new Response(deep(30_000))],
    ["no-state", () => json({ run: { state: "constructor" } })],
    ["throws", () => Promise.reject("文字列")],
    ["bytes", () => new Response(new Uint8Array([0xff, 0xfe, 0x00, 0x7b]))],
    ["null", () => new Response("null")],
  ]

  test("大きい、JSON でない、深い、states に無い値のどれでも、同じ tick のほかの実行は読み終える", async () => {
    const reads = new Map(ODD)
    let n = 0
    const w = world({
      accept: () => json(runOf({ id: [...ODD.map(([name]) => name), "good"][n++] })),
      read: (call) => reads.get(call.url.split("/").at(-1) ?? "")?.() ?? json(runOf({ state: "done" })),
    })
    await w.hook()
    for (let i = 0; i <= ODD.length; i++) w.event()
    await sendAll(w, ODD.length + 1)
    expect(w.executions().map((e) => e.run_id)).toEqual([...ODD.map(([name]) => name), "good"])
    w.clock.t += MINUTE
    await w.track()
    expect(w.gets().sort()).toEqual([...ODD.map(([name]) => name), "good"].map((id) => `/api/runs/${id}`).sort())
    expect(w.results()).toMatchObject([{ type: "execution.succeeded", dedup_key: "jobs:/api/runs/good:succeeded" }])
    for (const e of w.executions().slice(0, -1)) expect([e.run_id, e.run_state, e.check_at, typeof resultOf(e).checkError]).toEqual([e.run_id, "queued", w.clock.t + MINUTE, "string"])
  })

  test("読み方を引けない行が例外になっても、同じ tick のほかの実行は読み終え、24時間で読むのをやめる", async () => {
    const w = await asked({ count: 2, read: () => json(runOf({ state: "done", threadUrl: "https://jobs.example.com/t/1" })) })
    const [broken] = w.executions()
    w.db.prepare("UPDATE executions SET hook_version = 9 WHERE id = ?").run(broken.id as string)
    await w.track()
    expect(w.executions().map((e) => [e.run_state, e.check_at])).toEqual([["queued", w.clock.t + MINUTE], ["succeeded", null]])
    expect(resultOf(w.run()).checkError).toBe("読み取りの途中で例外が起きた: TypeError")
    w.clock.t = NOW + TRACK_WITHIN_MS
    await w.track()
    expect(w.run()).toMatchObject({ run_state: "unknown", check_at: null })
  })

  test("id に / や .. や ? が入っても、読む path は track の形のままで、ほかの path を叩かない", async () => {
    const ids = ["../../admin", "a/../../b", "..", ".", "%2e%2e", "x?y=1#z", "//evil.example.com", "\\..\\x", "a b\n"]
    let n = 0
    const w = world({ accept: () => json(runOf({ id: ids[n++] })), read: () => json(runOf({ state: "done" })) })
    await w.hook()
    for (const _ of ids) w.event()
    await sendAll(w, ids.length)
    w.clock.t += MINUTE
    await w.track()
    const pathnames = w.calls.filter((c) => c.method === "GET").map((c) => new URL(c.url))
    expect(pathnames.map((u) => u.pathname).sort()).toEqual(ids.filter((id) => id !== ".." && id !== ".").map((id) => `/api/runs/${encodeURIComponent(id)}`).sort())
    for (const url of pathnames) expect([url.origin, url.search, url.hash, url.pathname.split("/").length]).toEqual([ORIGIN, "", "", 4])
    expect(w.executions().filter((e) => e.run_id === null).map((e) => e.run_state)).toEqual(["unknown", "unknown"])
  })

  test("javascript: の URL は、実行にも Event にも残さない", async () => {
    const w = await asked({ read: () => json(runOf({ state: "done", threadUrl: "javascript:alert(1)", prUrl: "javascript:alert(2)" })) })
    await w.track()
    expect([resultOf(w.run()), w.results()]).toMatchObject([{ url: null, artifactUrls: [] }, [{ after: { url: null, artifactUrls: [] } }]])
  })

  test("10件が5件ずつ並び、1件が詰まっても、ほかの行の GET は進む", async () => {
    const gate = deferred<Response>()
    let n = 0
    let open = 0
    let widest = 0
    const w = world({
      accept: () => json(runOf({ id: `r${n++}` })),
      read: async (call) => {
        widest = Math.max(widest, ++open)
        await new Promise((r) => setTimeout(r, 0))
        const response = call.url.endsWith("/r0") ? await gate.promise : json(runOf({ state: "done" }))
        open -= 1
        return response
      },
    })
    await w.hook()
    for (let i = 0; i < CHECKS_PER_TICK + 1; i++) w.event()
    await sendAll(w, CHECKS_PER_TICK + 1)
    w.clock.t += MINUTE
    const reading = w.track()
    await until(() => w.gets().length === CHECKS_PER_TICK)
    gate.resolve(json(runOf({ state: "done" })))
    await reading
    expect([widest, w.gets().length, typesOf(w).length]).toEqual([PARALLEL_CHECKS, CHECKS_PER_TICK, CHECKS_PER_TICK])
    await w.track()
    expect([w.gets().length, typesOf(w).length]).toEqual([CHECKS_PER_TICK + 1, CHECKS_PER_TICK + 1])
  })
})

describe("秘密の値", () => {
  const ESCAPED = `\\u0074ok${JSON.stringify(SECRET).slice(1, -1).slice(3)}`

  test("応答のどこにあっても、JSON の \\u の形でも、executions、Event、介入に残らない。先に伏せてから切る", async () => {
    const around = (chars: number) => `${"a".repeat(chars - 5)}${SECRET}`
    const bodies = [
      JSON.stringify(runOf({ state: "failed", threadUrl: `https://jobs.example.com/${encodeURIComponent(SECRET)}`, prUrl: `https://jobs.example.com/${SECRET}`, [SECRET]: [SECRET], error: { kind: "needs-input", message: around(2000) } })),
      `{"run":{"state":"failed","error":{"kind":"needs-input","message":"${ESCAPED}"},"echo":{"${ESCAPED}":"Bearer ${ESCAPED}"}}}`,
      JSON.stringify(runOf({ state: around(100) })),
      JSON.stringify(runOf({ state: "failed", error: { kind: "needs-input", message: around(QUESTION_CHARS) } })),
    ]
    for (const [i, body] of bodies.entries()) {
      expect(JSON.stringify(JSON.parse(body))).toContain(JSON.stringify(SECRET).slice(1, -1))
      const w = await asked({ accept: () => (i === 1 ? json(runOf(), 202) : new Response(body.replace('"run":{', '"run":{"id":"r1",'), { status: 202 })), read: () => new Response(body) })
      await w.track()
      const kept = JSON.stringify(["executions", "observation_events", "interventions"].flatMap((t) => w.all(`SELECT * FROM ${t}`)))
      expect(kept).not.toContain("S3CRET")
      expect(w.gets()).toEqual(["/api/runs/r1"])
    }
  })

  test("例外の文にある値も伏せる", async () => {
    const w = await asked({ read: () => Promise.reject(new Error(`bad header ${SECRET}`)) })
    await w.track()
    expect(resultOf(w.run()).checkError).toBe("Error: bad header ***")
  })

  test("数で返っても伏せ、JSON は読めるまま残る", async () => {
    const w = await asked({ read: () => new Response('{"run":{"state":"done","pin":90210,"size":5}}') })
    w.deps.secrets = { jobs: { token: SECRET, pin: "90210" } }
    await w.track()
    expect(w.results()).toMatchObject([{ type: "execution.succeeded", payload: '{"run":{"state":"done","pin":"***","size":5}}' }])
  })
})

describe("介入の期限と、読むものの有無", () => {
  const dueIn = (w: Pick<World, "exec" | "clock">) => w.exec.batch([trackingDue(w.clock.t)]).then(([r]) => r.rows[0].due)

  test("読む実行が1件も無くても、期限の来た介入を閉じる。無ければ D1 は1回だけ", async () => {
    const w = await asked({ read: () => json(runOf({ state: "failed", error: { kind: "needs-input", message: "どちら" } })) })
    expect(await dueIn(w)).toBe(1)
    await w.track()
    expect(await dueIn(w)).toBe(0)
    w.clock.t += ANSWER_WITHIN_MS - 1
    expect(await dueIn(w)).toBe(0)
    w.clock.t += 1
    expect(await dueIn(w)).toBe(1)
    let batches = 0
    await w.track({ batch: (statements) => (batches++, w.exec.batch(statements)) })
    expect([batches, w.interventions()[0].status, await dueIn(w)]).toEqual([1, "expired", 0])
    expect(w.all("SELECT type FROM observation_events WHERE source = 'intervention' ORDER BY id")).toEqual([{ type: "intervention.requested" }, { type: "intervention.expired" }])
  })
})

// 計画の試験。動かした送信の段と読み取りの段が流した文をそのまま使う
const ROWS = 100_000

function filled(analyze: boolean): World & { seen: Statement[] } {
  const w = world({ read: (call) => json(runOf({ state: call.url.endsWith("/99003") ? "failed" : call.url.endsWith("/98003") ? "done" : "needs-input" })) })
  const numbers = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS})`
  w.db.prepare("INSERT INTO hooks (id, version, enabled, after_event_id, active_since, created_at, updated_at) VALUES ('h', 1, 1, 0, 0, 0, 0)").run()
  w.db.prepare("INSERT INTO hook_versions (hook_id, version, definition, created_at) VALUES ('h', 1, ?, 0)").run(JSON.stringify(definitionOf({ policy: { review: true, stopOnRunFailures: true } })))
  w.db.exec(`${numbers} INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at) SELECT 'test', 't', i, 'test:' || (i % 100), i, i FROM n`)
  const request = JSON.stringify({ target: "jobs", method: "POST", path: "/api/runs", headers: {}, body: null, acceptStatus: [] })
  w.db
    .prepare(
      `${numbers} INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, request, created_at, updated_at, finished_at, check_at, run_id, run_state, approval)
      SELECT 'h:' || i, 'h', 1, i, 0, CASE i % 4 WHEN 0 THEN 'waiting' WHEN 1 THEN 'failed' ELSE 'sent' END, 1, 3, ?1 + ${HOUR}, ?1 + ${HOUR}, ?2, i, i, ?1,
        CASE WHEN i % 4 = 3 AND i % 1000 < 4 THEN ?1 - i WHEN i % 4 = 2 THEN ?1 + ${HOUR} END, i, 'running', CASE i % 4 WHEN 0 THEN 'pending' END FROM n`,
    )
    .run(NOW, request)
  w.db.exec("UPDATE executions SET status = 'pending', due_at = 0, run_id = NULL, run_state = NULL WHERE id IN ('h:4', 'h:8')")
  w.db.exec(`INSERT INTO interventions (id, execution_id, kind, status, created_at, expires_at) SELECT id || ':approval', id, 'approval', 'pending', created_at, CASE WHEN rowid % 1000 = 0 THEN 1 ELSE ${NOW + HOUR} END FROM executions WHERE approval = 'pending'`)
  if (analyze) w.db.exec("ANALYZE")
  return { ...w, seen: [] }
}

describe.each([
  ["ANALYZE なし", false],
  ["ANALYZE あり", true],
])("実行と Event が10万行、承認待ちが2万5千行あるとき（%s）", (_, analyze) => {
  test("読み取りと、track を読む送信の段の文は、executions も observation_events も interventions も SCAN しない", async () => {
    const w = filled(analyze)
    const counted: Executor = { batch: (statements) => (w.seen.push(...statements), w.exec.batch(statements)) }
    const told = { type: "test.told", dedupKey: "told", resourceExternalId: null, actor: null, occurredAt: NOW, before: null, after: null, payload: null, causedBy: "h:2" }
    await counted.batch([trackingDue(NOW)])
    await trackRuns(counted, w.deps)
    await sendDue(counted, w.deps)
    await counted.batch(planRecord({ id: "test" }, { events: [told], resources: [] }, NOW))
    const kinds = [
      "SELECT EXISTS",
      "UPDATE executions SET check_at = ?2",
      "UPDATE executions SET run_state",
      "INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth)\nSELECT 'execution'",
      "INSERT INTO interventions",
      "UPDATE hooks SET\n  consecutive_failures = CASE WHEN ?1 = 1",
      "UPDATE interventions SET status = CASE",
      "UPDATE executions SET status = 'sending'",
      "UPDATE executions SET status = ?1",
      "UPDATE executions SET check_at = ?1",
    ]
    for (const kind of kinds) expect([kind, w.seen.some((s) => s.sql.startsWith(kind))]).toEqual([kind, true])
    for (const s of w.seen) {
      const statement = w.db.prepare(`EXPLAIN QUERY PLAN ${s.sql}`)
      const plan = (statement.all(...s.params) as { detail: string }[]).map((r) => r.detail)
      statement.finalize()
      expect([s.sql.slice(0, 80), plan.filter((d) => /^SCAN (executions|observation_events|interventions|e|o|b|i)\b/.test(d))]).toEqual([s.sql.slice(0, 80), []])
    }
    const [claim] = w.seen.filter((s) => s.sql.startsWith("UPDATE executions SET check_at = ?2"))
    const plan = (w.db.prepare(`EXPLAIN QUERY PLAN ${claim.sql}`).all(...claim.params) as { detail: string }[]).map((r) => r.detail)
    expect(plan.filter((d) => d.includes("executions_check_idx"))).toEqual([expect.stringMatching(/^SEARCH executions USING (COVERING )?INDEX executions_check_idx \(.*check_at<\?\)$/)])
    expect(w.gets().length).toBe(CHECKS_PER_TICK)
    expect(SENDS_PER_TICK).toBeGreaterThanOrEqual(2)
  }, 20_000)
})
