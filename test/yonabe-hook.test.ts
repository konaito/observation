import type { Database } from "bun:sqlite"
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { Hono, type Handler } from "hono"
import { d1Executor } from "../src/core/d1"
import { dispatch } from "../src/core/hooks/dispatch"
import { sendDue } from "../src/core/hooks/send"
import { createHook } from "../src/core/hooks/store"
import { hookDeps } from "../src/server/hook-env"
import { hookResultOf, lookupSql, withHookResults, type HookFound, type HookNote } from "../src/server/yonabe-hook"
import { readers } from "../src/sources/registry"
import { migratedDatabase, sqliteD1, sqliteExecutor } from "./helpers/sqlite"

// void/db の db は Worker の中でしか作れない。同じ表を持つ bun:sqlite の drizzle に差し替える
let sqlite: Database = migratedDatabase()
const real = await import("void/db")
const current = new Proxy({} as ReturnType<typeof drizzle>, {
  get(_, key) {
    const d = drizzle(sqlite)
    const value = Reflect.get(d, key)
    return typeof value === "function" ? value.bind(d) : value
  },
})
mock.module("void/db", () => ({ ...real, db: current }))
const { linkYonabePr, startYonabe, yonabeRowsFor } = await import("../src/server/yonabe-db")
const item = await import("../routes/item")

const HOOK = "h_0123456789ab"
const SECRETS = { YONABE_ACCESS_CLIENT_ID: "cid.access", YONABE_ACCESS_CLIENT_SECRET: "csec", YONABE_API_TOKEN: "yon_x" }
const BASE_ENV = { YONABE_URL: "https://yonabe.example.com", YONABE_SENDERS: "example" }
const REPO = "example/sandbox"
const NOW = Date.parse("2026-12-17T03:00:00Z")

type FetchCall = { url: string; init?: RequestInit }
let calls: FetchCall[] = []
let answer: (url: string) => Response = () => new Response("{}", { status: 500 })
const realFetch = globalThis.fetch

beforeEach(() => {
  sqlite = migratedDatabase()
  calls = []
  answer = () => new Response("{}", { status: 500 })
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    return answer(url)
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
})

function labeled(over: { sender?: string; state?: string; label?: string } = {}) {
  return {
    action: "labeled",
    label: { name: over.label ?? "yonabe" },
    repository: { full_name: REPO, owner: { login: "example" } },
    sender: { login: over.sender ?? "example" },
    issue: { number: 7, title: "t", state: over.state ?? "open" },
  }
}

const changes = () => (sqlite.query("SELECT total_changes() AS n").get() as { n: number }).n
const rowsOf = () => sqlite.query("SELECT * FROM yonabe_requests ORDER BY delivery_id").all() as Record<string, unknown>[]

function addEvent(delivery: string, receivedAt = NOW - 60_000): number {
  const r = sqlite
    .query("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at) VALUES ('github', 'github.issue.labeled', ?, ?, ?) RETURNING id")
    .get(delivery, receivedAt, receivedAt) as { id: number }
  return r.id
}

function addHook(over: { enabled?: number; stoppedReason?: string | null; pausedUntil?: number | null; afterEventId?: number; activeSince?: number } = {}) {
  sqlite
    .query(
      "INSERT INTO hooks (id, version, enabled, after_event_id, active_since, paused_until, stopped_reason, stopped_at, created_at, updated_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?, 0, 0)",
    )
    .run(HOOK, over.enabled ?? 1, over.afterEventId ?? 0, over.activeSince ?? 0, over.pausedUntil ?? null, over.stoppedReason ?? null, over.stoppedReason ? NOW - 1 : null)
}

function dispatchedTo(id: number) {
  sqlite.query("INSERT INTO jobs (name, position, updated_at) VALUES ('dispatch', ?, 0) ON CONFLICT(name) DO UPDATE SET position = excluded.position").run(String(id))
}

type Exec = { status: string; approval?: string; attempts?: number; dueAt?: number; responseStatus?: number; excerpt?: string; errorCode?: string; error?: string; runId?: string; runState?: string; result?: string }
function addExecution(eventId: number, e: Exec) {
  sqlite
    .query(
      "INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, approval, attempts, max_attempts, due_at, expires_at, response_status, response_excerpt, error_code, error, run_id, run_state, result, created_at, updated_at) " +
        "VALUES (?, ?, 1, ?, 0, ?, ?, ?, 3, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)",
    )
    .run(
      `${HOOK}:${eventId}`,
      HOOK,
      eventId,
      e.status,
      e.approval ?? null,
      e.attempts ?? 1,
      e.dueAt ?? NOW,
      NOW + 86_400_000,
      e.responseStatus ?? null,
      e.excerpt ?? null,
      e.errorCode ?? null,
      e.error ?? null,
      e.runId ?? null,
      e.runState ?? null,
      e.result ?? null,
    )
}

async function label(delivery: string, env: Record<string, string>, payload = labeled()) {
  return startYonabe({ ...BASE_ENV, ...env }, "issues", payload, delivery, REPO, NOW - 60_000)
}

function open(env: Record<string, string>) {
  const { binding, batches } = sqliteD1(sqlite)
  return { batches, rows: () => yonabeRowsFor({ ...BASE_ENV, ...env, DB: binding }, REPO, 7) }
}

describe("受け口", () => {
  test("yonabe.hook があれば、秘密の値があっても Yonabe を呼ばず、pending を書いて終える", async () => {
    expect(await label("d-run", { ...SECRETS, YONABE_HOOK: HOOK })).toBeNull()
    expect(await label("d-nosecret", { YONABE_HOOK: HOOK })).toBeNull()
    expect(calls).toEqual([])
    expect(rowsOf().map((r) => [r.delivery_id, r.outcome, r.attempts, r.reason])).toEqual([
      ["d-nosecret", "pending", 0, null],
      ["d-run", "pending", 0, null],
    ])
  })

  test("頼まない理由（他人のラベル、閉じた issue）は、yonabe.hook があってもなくても同じ行を書く", async () => {
    const write = async (env: Record<string, string>) => {
      sqlite = migratedDatabase()
      await label("d-sender", env, labeled({ sender: "someone" }))
      await label("d-closed", env, labeled({ state: "closed" }))
      return rowsOf()
    }
    const without = await write(SECRETS)
    const withHook = await write({ ...SECRETS, YONABE_HOOK: HOOK })
    expect(withHook).toEqual(without)
    expect(withHook.map((r) => [r.outcome, r.reason])).toEqual([
      ["skipped", "issue が closed"],
      ["skipped", "ラベルを付けた someone は YONABE_SENDERS にいない"],
    ])
    expect(calls).toEqual([])
  })

  test("yonabe.hook が無ければ、いままでどおり（秘密の値が無ければ unconfigured、あれば呼ぶ）", async () => {
    expect(await label("d-unconf", {})).toBeNull()
    answer = () => new Response(JSON.stringify({ run: { id: "r_1", state: "queued", branch: "yonabe/issue-7-abc123" } }), { status: 202 })
    const work = await label("d-call", SECRETS)
    expect(work).not.toBeNull()
    await work!()
    expect(calls.map((c) => [c.url, (c.init?.headers as Record<string, string>)["idempotency-key"]])).toEqual([["https://yonabe.example.com/api/runs", "d-call"]])
    expect(rowsOf().map((r) => [r.delivery_id, r.outcome, r.run_id, r.branch])).toEqual([
      ["d-call", "accepted", "r_1", "yonabe/issue-7-abc123"],
      ["d-unconf", "unconfigured", null, null],
    ])
  })
})

describe("設定したラベル名（yonabe.label）", () => {
  const CUSTOM = { YONABE_LABEL: "acme-bot" }
  const accepted = () => new Response(JSON.stringify({ run: { id: "r_1", state: "queued", branch: "yonabe/issue-7-abc123" } }), { status: 202 })

  test("その名前のラベルで Yonabe を呼んで行を書き、yonabe ラベルでは呼ばず、行も書かない。大文字と小文字は区別しない", async () => {
    answer = accepted
    const work = await label("d-custom", { ...SECRETS, ...CUSTOM }, labeled({ label: "Acme-Bot" }))
    expect(await label("d-yonabe", { ...SECRETS, ...CUSTOM })).toBeNull()
    await work?.()
    expect(rowsOf().map((r) => [r.delivery_id, r.outcome, r.run_id])).toEqual([["d-custom", "accepted", "r_1"]])
    expect(calls.map((c) => c.url)).toEqual(["https://yonabe.example.com/api/runs"])
  })

  test("頼まない理由（他人のラベル）も、その名前のラベルで残す", async () => {
    await label("d-sender", { ...SECRETS, ...CUSTOM }, labeled({ label: "acme-bot", sender: "someone" }))
    await label("d-yonabe-sender", { ...SECRETS, ...CUSTOM }, labeled({ sender: "someone" }))
    expect(rowsOf().map((r) => [r.delivery_id, r.outcome])).toEqual([["d-sender", "skipped"]])
  })

  test("yonabe.hook があれば、その名前のラベルを pending で残し、yonabe ラベルでは行を書かない", async () => {
    expect(await label("d-custom", { ...CUSTOM, YONABE_HOOK: HOOK }, labeled({ label: "acme-bot" }))).toBeNull()
    expect(await label("d-yonabe", { ...CUSTOM, YONABE_HOOK: HOOK })).toBeNull()
    expect(calls).toEqual([])
    expect(rowsOf().map((r) => [r.delivery_id, r.outcome])).toEqual([["d-custom", "pending"]])
  })

  test("YONABE_LABEL が空か無ければ、今までどおり yonabe ラベルで行を書き、別の名前のラベルでは書かない", async () => {
    await label("d-empty", { YONABE_LABEL: "", YONABE_HOOK: HOOK })
    await label("d-absent", { YONABE_HOOK: HOOK })
    await label("d-other", { YONABE_LABEL: "", YONABE_HOOK: HOOK }, labeled({ label: "acme-bot" }))
    expect(rowsOf().map((r) => [r.delivery_id, r.outcome])).toEqual([
      ["d-absent", "pending"],
      ["d-empty", "pending"],
    ])
  })
})

describe("/item に Hook の実行を写す（7.3の表）", () => {
  const env = { YONABE_HOOK: HOOK }
  async function shown(exec: Exec | null, prepare: (eventId: number) => void = () => dispatchedTo(1_000)) {
    addHook()
    await label("d-1", env)
    const eventId = addEvent("d-1")
    if (exec) addExecution(eventId, exec)
    prepare(eventId)
    const [row] = await open(env).rows()
    return row
  }

  test("sent で run の id がある: 409 なら active、ほかは accepted。理由は無い", async () => {
    expect(await shown({ status: "sent", responseStatus: 202, runId: "r_1", runState: "queued", attempts: 2 })).toMatchObject({ outcome: "accepted", httpStatus: 202, runId: "r_1", attempts: 2, reason: null })
    sqlite = migratedDatabase()
    expect(await shown({ status: "sent", responseStatus: 409, runId: "r_1", runState: "running" })).toMatchObject({ outcome: "active", httpStatus: 409, runId: "r_1" })
    sqlite = migratedDatabase()
    expect(await shown({ status: "sent", responseStatus: 200, runId: "r_1", runState: "queued" })).toMatchObject({ outcome: "accepted", httpStatus: 200 })
  })

  test("sent で run の id が無い: rejected。理由は result.error、無ければ応答の先頭をいまの経路と同じ形で", async () => {
    expect(await shown({ status: "sent", responseStatus: 422, runState: "failed", result: JSON.stringify({ url: null, artifactUrls: [], error: "トークンが無い", checkError: null }) })).toMatchObject({
      outcome: "rejected",
      httpStatus: 422,
      runId: null,
      reason: "トークンが無い",
    })
    sqlite = migratedDatabase()
    const excerpt = JSON.stringify({ error: "「example」に使う GitHub のトークンがありません", code: "github_token_missing" })
    expect(await shown({ status: "sent", responseStatus: 422, runState: "failed", excerpt, result: JSON.stringify({ url: null, artifactUrls: [], error: null, checkError: null }) })).toMatchObject({
      outcome: "rejected",
      reason: "「example」に使う GitHub のトークンがありません（github_token_missing）",
    })
    sqlite = migratedDatabase()
    expect(await shown({ status: "sent", responseStatus: 202, runState: "unknown", excerpt: "{}" })).toMatchObject({ outcome: "rejected", reason: "HTTP 202 の本文に run が無い: {}" })
  })

  test("failed（rejected）: rejected。理由は応答の先頭", async () => {
    expect(await shown({ status: "failed", errorCode: "rejected", responseStatus: 401, excerpt: JSON.stringify({ error: "API トークンの形が違います", code: "api_token_malformed" }) })).toMatchObject({
      outcome: "rejected",
      httpStatus: 401,
      reason: "API トークンの形が違います（api_token_malformed）",
    })
    sqlite = migratedDatabase()
    expect((await shown({ status: "failed", errorCode: "rejected", responseStatus: 302, excerpt: "" }))?.reason).toContain("Access を通れない（HTTP 302）")
  })

  test("ほかの failed、expired、cancelled、skipped: failed。理由は error_code（あれば error を続ける）", async () => {
    const cases: [Exec, string][] = [
      [{ status: "failed", errorCode: "transient", error: "TimeoutError: 10000 ミリ秒で応答が終わらなかった", attempts: 3 }, "transient: TimeoutError: 10000 ミリ秒で応答が終わらなかった"],
      [{ status: "failed", errorCode: "lost" }, "lost"],
      [{ status: "expired" }, "expired"],
      [{ status: "cancelled", errorCode: "hook_stopped" }, "hook_stopped"],
      [{ status: "skipped", errorCode: "depth_limit" }, "depth_limit"],
    ]
    for (const [exec, reason] of cases) {
      sqlite = migratedDatabase()
      expect(await shown(exec)).toMatchObject({ outcome: "failed", reason, runId: null })
    }
  })

  test("終わっていない実行と、実行の無い行は写さず、画面にだけ状態を出す", async () => {
    const later = NOW + 30 * 60_000
    const cases: [Exec | null, (eventId: number) => void, string, string | RegExp][] = [
      [{ status: "waiting", approval: "pending" }, () => {}, "approval", "承認待ち"],
      // core が書く承認待ちは、判定待ちと同じく due_at が expires_at と同じ（src/core/hooks/dispatch.ts の AWAIT_APPROVAL）
      [{ status: "waiting", approval: "pending", dueAt: NOW + 86_400_000 }, () => {}, "approval", "承認待ち"],
      [{ status: "waiting", dueAt: later }, () => {}, "delayed", /に送る$/],
      [{ status: "pending", errorCode: "limited", dueAt: later }, () => {}, "limited", /^429 で .+ に送り直す$/],
      [{ status: "pending", errorCode: "transient", dueAt: later }, () => {}, "retrying", /^一時的な失敗。.+ に送り直す$/],
      [{ status: "pending" }, () => {}, "queued", "次の tick で送る"],
      [{ status: "sending" }, () => {}, "sending", "送っている"],
      [{ status: "sent", responseStatus: 202 }, () => {}, "untracked", "Hook に track が無いので、run を読めない"],
      [null, (id) => dispatchedTo(id - 1), "undecided", "Hook の判定を待っている"],
      [null, () => {}, "unmatched", "Hook の条件に合わなかった"],
    ]
    for (const [exec, prepare, state, text] of cases) {
      sqlite = migratedDatabase()
      const row = await shown(exec, (id) => {
        dispatchedTo(1_000)
        prepare(id)
      })
      expect(row).toMatchObject({ outcome: "pending", hook: { state }, runId: null, httpStatus: null })
      expect(row.hook!.text).toMatch(text)
      expect(rowsOf()[0]).toMatchObject({ outcome: "pending", reason: null })
    }
  })

  test("Hook が止まっている、無い、有効にする前のラベル、Core に Event が無い", async () => {
    const at = async (setup: () => void, withEvent = true) => {
      sqlite = migratedDatabase()
      setup()
      await label("d-1", env)
      const eventId = withEvent ? addEvent("d-1") : 0
      dispatchedTo(eventId + 10)
      return (await open(env).rows())[0].hook
    }
    expect(await at(() => addHook({ enabled: 0, stoppedReason: "consecutive_failures" }))).toEqual({ state: "stopped", text: "Hook が止まっている（3件続けて失敗）" })
    expect(await at(() => addHook({ enabled: 0, stoppedReason: "hourly_limit" }))).toEqual({ state: "stopped", text: "Hook が止まっている（1時間の上限）" })
    expect(await at(() => addHook({ enabled: 0, stoppedReason: "consecutive_run_failures" }))).toEqual({ state: "stopped", text: "Hook が止まっている（頼んだ仕事が3件続けて失敗）" })
    expect(await at(() => addHook({ enabled: 0 }))).toEqual({ state: "stopped", text: "Hook が止まっている" })
    expect(await at(() => {})).toEqual({ state: "no-hook", text: `Hook ${HOOK} が無い` })
    expect(await at(() => addHook({ afterEventId: 5 }))).toEqual({ state: "before-hook", text: "Hook を有効にする前のラベル" })
    expect(await at(() => addHook({ activeSince: NOW }))).toEqual({ state: "before-hook", text: "Hook を有効にする前のラベル" })
    expect((await at(() => addHook(), false))?.state).toBe("no-event")
  })

  test("429 で Hook を止めている間は、その時刻を出す", async () => {
    sqlite = migratedDatabase()
    const row = await shown({ status: "pending" }, () => {
      dispatchedTo(1_000)
      sqlite.query("UPDATE hooks SET paused_until = ?").run(Date.now() + 3_600_000)
    })
    expect(row.hook?.state).toBe("paused")
  })

  const HELD: HookNote = { state: "held", text: "429 で止め置いている。429 を受けた1件が送れたら、順に戻して送る" }

  test("429 で止め置いた行（due_at が expires_at と同じ pending）は、止めた時刻の前も後も、error_code があっても、止め置いていると出す", async () => {
    const heldAt = NOW + 86_400_000
    const cases: [string, Exec, number][] = [
      ["止めた時刻の後", { status: "pending", dueAt: heldAt }, Date.now() - 60_000],
      ["止めている間", { status: "pending", dueAt: heldAt }, Date.now() + 3_600_000],
      ["一時的な失敗の後に止め置いた", { status: "pending", errorCode: "transient", dueAt: heldAt }, Date.now() - 60_000],
      ["前に 429 を受けた行を止め置いた", { status: "pending", errorCode: "limited", dueAt: heldAt }, Date.now() - 60_000],
    ]
    for (const [name, exec, pausedUntil] of cases) {
      sqlite = migratedDatabase()
      const row = await shown(exec, () => {
        dispatchedTo(1_000)
        sqlite.query("UPDATE hooks SET paused_until = ?").run(pausedUntil)
      })
      expect([name, row.hook]).toEqual([name, HELD])
      expect(rowsOf()[0]).toMatchObject({ outcome: "pending", reason: null })
    }
  })

  test("src/core/hooks/send.ts が 429 で止め置いた行も、止めた時刻の前と後で、止め置いていると出す", async () => {
    addHook()
    dispatchedTo(1_000)
    await label("d-1", env)
    const now = Date.now()
    const first = addEvent("d-0")
    const mine = addEvent("d-1")
    const request = JSON.stringify({ target: "yonabe", method: "POST", path: "/api/runs", headers: {}, body: {} })
    for (const eventId of [first, mine])
      sqlite
        .query("INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, request, created_at, updated_at) VALUES (?, ?, 1, ?, 0, 'pending', 0, 3, ?, ?, ?, ?, ?)")
        .run(`${HOOK}:${eventId}`, HOOK, eventId, now, now + 86_400_000, request, now, now)
    const deps = {
      ...hookDeps({ HOOK_TARGETS: JSON.stringify({ yonabe: { origin: "https://yonabe.example.com" } }), DB: undefined as never }, readers),
      now: () => now,
      log: () => {},
      fetch: async () => new Response("", { status: 429, headers: { "retry-after": "600" } }),
    }
    await sendDue(sqliteExecutor(sqlite), deps)
    const states = sqlite.query("SELECT event_id, error_code, due_at = expires_at AS held FROM executions ORDER BY event_id").all()
    expect(states).toEqual([
      { event_id: first, error_code: "limited", held: 0 },
      { event_id: mine, error_code: null, held: 1 },
    ])
    expect((await open(env).rows())[0].hook).toEqual(HELD)
    sqlite.query("UPDATE hooks SET paused_until = ?").run(now - 1)
    expect((await open(env).rows())[0].hook).toEqual(HELD)
  })

  test("AI の判定待ち（approval が無く、due_at が expires_at と同じ waiting）は、期限の時刻に送るとは出さない", async () => {
    const row = await shown({ status: "waiting", dueAt: NOW + 86_400_000 })
    expect(row.hook).toEqual({ state: "judging", text: "AI の判定待ち。当てはまると答えるまで送らない" })
    expect(rowsOf()[0]).toMatchObject({ outcome: "pending", reason: null })
  })

  test("止め置いた間に組み立てられなかった行は、戻して送るとは出さず、戻した後に失敗にすると出す。src/core/hooks/send.ts はそのとおりに動く", async () => {
    addHook()
    // 止め置いた行を戻す文は、hook_versions と結んだ Hook だけを見る
    sqlite.query("INSERT INTO hook_versions (hook_id, version, definition, created_at) VALUES (?, 1, '{}', 0)").run(HOOK)
    dispatchedTo(1_000)
    await label("d-1", env)
    let now = Date.now()
    const first = addEvent("d-0")
    const mine = addEvent("d-1")
    const request = JSON.stringify({ target: "yonabe", method: "POST", path: "/api/runs", headers: {}, body: {} })
    const insert = "INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, request, error_code, error, created_at, updated_at) VALUES (?, ?, 1, ?, 0, 'pending', 0, 3, ?, ?, ?, ?, ?, ?, ?)"
    sqlite.query(insert).run(`${HOOK}:${first}`, HOOK, first, now, now + 86_400_000, request, null, null, now, now)
    sqlite.query(insert).run(`${HOOK}:${mine}`, HOOK, mine, now, now + 86_400_000, null, "template", "event.issue が無い", now, now)
    const answers = [429]
    const deps = {
      ...hookDeps({ HOOK_TARGETS: JSON.stringify({ yonabe: { origin: "https://yonabe.example.com" } }), DB: undefined as never }, readers),
      now: () => now,
      log: () => {},
      fetch: async () => new Response("", { status: answers.shift() ?? 202, headers: { "retry-after": "600" } }),
    }
    await sendDue(sqliteExecutor(sqlite), deps)
    expect(sqlite.query("SELECT status, error_code, due_at = expires_at AS held FROM executions WHERE event_id = ?").get(mine)).toEqual({ status: "pending", error_code: "template", held: 1 })
    const held: HookNote = { state: "held", text: "429 で止め置いている。429 を受けた1件が送れたら、戻して失敗にする" }
    expect((await open(env).rows())[0].hook).toEqual(held)
    now += 600_000
    await sendDue(sqliteExecutor(sqlite), deps)
    expect(sqlite.query("SELECT status FROM executions WHERE event_id = ?").get(first)).toEqual({ status: "sent" })
    expect((await open(env).rows())[0].hook).toEqual(held)
    await sendDue(sqliteExecutor(sqlite), deps)
    expect(answers).toEqual([])
    const [row] = await open(env).rows()
    expect(row).toMatchObject({ outcome: "failed", reason: "template: event.issue が無い" })
    expect(row.hook).toBeUndefined()
  })

  test("組み立てられなかった行も、Hook を 429 で止めている間は、止めている時刻を出す。次の tick では取り出されないため", async () => {
    const row = await shown({ status: "pending", errorCode: "template" }, () => {
      dispatchedTo(1_000)
      sqlite.query("UPDATE hooks SET paused_until = ?").run(Date.now() + 3_600_000)
    })
    expect(row.hook?.state).toBe("paused")
  })

  test("写すのは1回だけ。2回目に開いたときは D1 を書かず、実行も引かない", async () => {
    addHook()
    await label("d-1", env)
    addExecution(addEvent("d-1"), { status: "sent", responseStatus: 202, runId: "r_1", runState: "queued" })
    const first = open(env)
    await first.rows()
    expect(first.batches.length).toBe(2)
    const before = changes()
    const second = open(env)
    const rows = await second.rows()
    expect(changes()).toBe(before)
    expect(second.batches).toEqual([])
    expect(rows[0]).toMatchObject({ outcome: "accepted", runId: "r_1" })
    expect(rows[0].hook).toBeUndefined()
  })

  test("まだ写せない行は、開くたびに読むだけで書かない", async () => {
    addHook()
    await label("d-1", env)
    addExecution(addEvent("d-1"), { status: "waiting", approval: "pending" })
    await open(env).rows()
    const before = changes()
    const again = open(env)
    await again.rows()
    expect(changes()).toBe(before)
    expect(again.batches.length).toBe(1)
    expect(again.batches[0].length).toBe(1)
  })

  test("受け口の経路が書き終えた行は、写して上書きしない", async () => {
    addHook()
    sqlite
      .query("INSERT INTO yonabe_requests (delivery_id, repo, number, target_repo, sender, outcome, http_status, attempts, run_id, requested_at, updated_at) VALUES ('d-1', ?, 7, ?, 'example', 'accepted', 202, 1, 'r_old', 0, 0)")
      .run(REPO, REPO)
    addExecution(addEvent("d-1"), { status: "failed", errorCode: "rejected", responseStatus: 422 })
    const o = open(env)
    const [row] = await o.rows()
    expect(row).toMatchObject({ outcome: "accepted", runId: "r_old" })
    expect(o.batches).toEqual([])
  })

  test("読んだ後に受け口の経路が書き終えても、写す文はその行を上書きしない", async () => {
    addHook()
    await label("d-1", env)
    addExecution(addEvent("d-1"), { status: "failed", errorCode: "rejected", responseStatus: 422 })
    const stale = rowsOf().map((r) => ({ deliveryId: String(r.delivery_id), outcome: "pending", httpStatus: null, attempts: 0, reason: null, runId: null, updatedAt: 0 }))
    sqlite.query("UPDATE yonabe_requests SET outcome = 'accepted', run_id = 'r_old'").run()
    const { binding } = sqliteD1(sqlite)
    await withHookResults(d1Executor(binding), HOOK, stale, NOW)
    expect(rowsOf()[0]).toMatchObject({ outcome: "accepted", run_id: "r_old" })
    expect(stale[0]).toMatchObject({ outcome: "pending", runId: null })
  })

  test("YONABE_* の秘密の値が無くても、写した結果と run の id が出る。あれば run を読み直して PR とブランチを埋める", async () => {
    addHook()
    await label("d-1", env)
    addExecution(addEvent("d-1"), { status: "sent", responseStatus: 202, runId: "r_1", runState: "queued" })
    const [bare] = await open(env).rows()
    expect(bare).toMatchObject({ outcome: "accepted", runId: "r_1", runState: null })
    expect(calls).toEqual([])

    // PR の webhook が /item を開くより先に届く。写した行には branch がまだ無いので結べない
    await linkYonabePr("pull_request", { pull_request: { number: 9, html_url: `https://github.com/${REPO}/pull/9`, head: { ref: "yonabe/issue-7-abc123" } } }, REPO, NOW)
    expect(rowsOf()[0].pr_url).toBeNull()

    answer = () =>
      new Response(JSON.stringify({ run: { id: "r_1", state: "done", branch: "yonabe/issue-7-abc123", threadUrl: "https://yonabe.example.com/t/1", prNumber: 9, prUrl: `https://github.com/${REPO}/pull/9` } }), {
        status: 200,
      })
    const [filled] = await open({ ...env, ...SECRETS }).rows()
    expect(calls.map((c) => c.url)).toEqual(["https://yonabe.example.com/api/runs/r_1"])
    expect(filled).toMatchObject({ outcome: "accepted", runId: "r_1", runState: "done", branch: "yonabe/issue-7-abc123", prNumber: 9, prUrl: `https://github.com/${REPO}/pull/9` })
    expect(rowsOf()[0]).toMatchObject({ run_state: "done", branch: "yonabe/issue-7-abc123", pr_number: 9 })
  })
})

describe("yonabe.hook が無いとき（重ねて動かす期間を含む）", () => {
  test("同じ delivery の Hook の実行があっても、/item は実行を引かず、行も書かない", async () => {
    addHook()
    sqlite
      .query("INSERT INTO yonabe_requests (delivery_id, repo, number, target_repo, sender, outcome, attempts, requested_at, updated_at) VALUES ('d-1', ?, 7, ?, 'example', 'pending', 0, 0, 0)")
      .run(REPO, REPO)
    addExecution(addEvent("d-1"), { status: "sent", responseStatus: 200, runId: "r_1", runState: "queued" })
    const before = changes()
    const first = open({})
    const a = await first.rows()
    const b = await open({}).rows()
    expect(first.batches).toEqual([])
    expect(changes()).toBe(before)
    expect(a).toEqual(b)
    expect(a[0]).toMatchObject({ outcome: "pending", runId: null })
    expect(a[0].hook).toBeUndefined()
  })

  test("読み直しは、応答に branch が無ければ POST で入れた値を消さない", async () => {
    sqlite
      .query("INSERT INTO yonabe_requests (delivery_id, repo, number, target_repo, sender, outcome, attempts, run_id, run_state, branch, requested_at, updated_at) VALUES ('d-1', ?, 7, ?, 'example', 'accepted', 1, 'r_1', 'queued', 'yonabe/issue-7-abc123', 0, 0)")
      .run(REPO, REPO)
    answer = () => new Response(JSON.stringify({ run: { id: "r_1", state: "running" } }), { status: 200 })
    const [row] = await open(SECRETS).rows()
    expect(row).toMatchObject({ runState: "running", branch: "yonabe/issue-7-abc123" })
    expect(rowsOf()[0].branch).toBe("yonabe/issue-7-abc123")
  })
})

describe("引き方", () => {
  test("Event、実行、Hook、dispatch の位置を、索引と主キーで引く（SCAN が無い）", () => {
    for (let i = 0; i < 200; i++) addEvent(`other-${i}`)
    const plan = (sqlite.query(`EXPLAIN QUERY PLAN ${lookupSql(3)}`).all(HOOK, "github", "a", "b", "c") as { detail: string }[]).map((p) => p.detail)
    expect(plan.filter((d) => d.startsWith("SCAN"))).toEqual([])
    expect(plan.join("\n")).toContain("observation_events_dedup_idx")
  })

  test("表に無い status は failed として写す", () => {
    const found: HookFound = {
      delivery_id: "d", event_id: 1, received_at: 0, status: "something", approval: null, attempts: 1, due_at: 0, expires_at: 0, response_status: null, response_excerpt: null, error_code: null, error: null,
      run_id: null, run_state: null, result: null, hook_id: HOOK, enabled: 1, paused_until: null, stopped_reason: null, after_event_id: 0, active_since: 0, dispatched: 1,
    }
    expect(hookResultOf(found, HOOK, NOW)).toEqual({ copy: { outcome: "failed", httpStatus: null, attempts: 1, reason: "something", runId: null } })
  })
})

describe("/item の表", () => {
  async function page(env: Record<string, string>) {
    sqlite.query("INSERT INTO events (delivery_id, event, action, repo, number, received_at, payload_bytes) VALUES ('e-1', 'issues', 'labeled', ?, 7, 0, 0)").run(REPO)
    const app = new Hono()
    app.get("/item", item.GET as unknown as Handler)
    const { binding } = sqliteD1(sqlite)
    const res = await app.request(`/item?repo=${REPO}&number=7`, {}, { ...BASE_ENV, ...env, DB: binding })
    expect(res.status).toBe(200)
    const html = await res.text()
    return [...html.matchAll(/<tr data-delivery="([^"]+)"([^>]*)>([\s\S]*?)<\/tr>/g)].map((m) => ({ delivery: m[1], attrs: m[2], cells: m[3].replace(/<[^>]+>/g, "|") }))
  }

  test("yonabe.hook があれば、写していない行に data-hook と文言を出し、写した行には出さない", async () => {
    addHook()
    dispatchedTo(1_000)
    await label("d-copied", { YONABE_HOOK: HOOK })
    await label("d-waiting", { YONABE_HOOK: HOOK })
    addExecution(addEvent("d-copied"), { status: "sent", responseStatus: 202, runId: "r_1", runState: "queued" })
    addExecution(addEvent("d-waiting"), { status: "waiting", approval: "pending" })
    const rows = await page({ YONABE_HOOK: HOOK })
    const waiting = rows.find((r) => r.delivery === "d-waiting")!
    expect(waiting.attrs).toContain('data-outcome="pending"')
    expect(waiting.attrs).toContain('data-hook="approval"')
    expect(waiting.cells).toContain("Hook に任せた")
    expect(waiting.cells).toContain("承認待ち")
    expect(waiting.cells).not.toContain("送信中")
    const copied = rows.find((r) => r.delivery === "d-copied")!
    expect(copied.attrs).toContain('data-outcome="accepted"')
    expect(copied.attrs).not.toContain("data-hook")
    expect(copied.cells).toContain("受け付けた")
    expect(copied.cells).toContain("r_1")
  })

  test("AI の判定待ちの行は data-hook が judging で、期限の時刻に送るとは出さない。時刻を待つ行は今までどおり", async () => {
    addHook()
    dispatchedTo(1_000)
    await label("d-judging", { YONABE_HOOK: HOOK })
    await label("d-delayed", { YONABE_HOOK: HOOK })
    addExecution(addEvent("d-judging"), { status: "waiting", dueAt: NOW + 86_400_000 })
    addExecution(addEvent("d-delayed"), { status: "waiting", dueAt: NOW + 30 * 60_000 })
    const rows = await page({ YONABE_HOOK: HOOK })
    const judging = rows.find((r) => r.delivery === "d-judging")!
    expect(judging.attrs).toContain('data-hook="judging"')
    expect(judging.cells).toContain("AI の判定待ち。当てはまると答えるまで送らない")
    expect(judging.cells).not.toContain("に送る")
    const delayed = rows.find((r) => r.delivery === "d-delayed")!
    expect(delayed.attrs).toContain('data-hook="delayed"')
    expect(delayed.cells).toContain("に送る")
  })

  test("dispatch が組み立てられなかった行は data-hook が unbuilt で、次の tick で送るとは出さない。core はそのとおり、送らずに失敗にする", async () => {
    const env = { YONABE_URL: "https://yonabe.example.com", HOOK_TARGETS: JSON.stringify({ yonabe: { origin: "https://yonabe.example.com" } }) }
    let sent = 0
    const deps = { ...hookDeps({ ...env, DB: undefined as never }, readers), now: () => NOW, log: () => {}, fetch: async () => new Response("{}", { status: (sent += 1) && 202 }) }
    const definition = { name: "頼む", trigger: { event: "github.issue.labeled" }, conditions: [], action: { type: "http" as const, target: "yonabe", method: "POST" as const, path: "/api/runs", body: { text: "{{event.after.title}}" } } }
    const made = await createHook(sqliteExecutor(sqlite), { definition, enabled: true, createdBy: null }, NOW - 120_000)
    if (!made.ok) throw new Error(made.error)
    const hookEnv = { YONABE_HOOK: made.hook.id }
    await label("d-broken", hookEnv)
    await label("d-queued", hookEnv)
    addEvent("d-broken")
    sqlite.query("UPDATE observation_events SET after = ? WHERE id = ?").run(JSON.stringify({ title: "題" }), addEvent("d-queued"))
    await dispatch(sqliteExecutor(sqlite), deps)
    const before = await page(hookEnv)
    const broken = before.find((r) => r.delivery === "d-broken")!
    expect(broken.attrs).toContain('data-hook="unbuilt"')
    expect(broken.cells).toContain("要求を組み立てられなかった（template）。次の tick で失敗にする")
    expect(broken.cells).not.toContain("送る")
    const queued = before.find((r) => r.delivery === "d-queued")!
    expect(queued.attrs).toContain('data-hook="queued"')
    expect(queued.cells).toContain("次の tick で送る")

    await sendDue(sqliteExecutor(sqlite), deps)
    expect(sent).toBe(1)
    const after = (await open(hookEnv).rows()).find((r) => r.deliveryId === "d-broken")!
    expect(after).toMatchObject({ outcome: "failed", reason: expect.stringMatching(/^template: /) })
    expect(after.hook).toBeUndefined()
  })

  test("設定したラベル名を条件にした Hook が頼んだ結果が、/item の表に写る。yonabe ラベルは Hook も受け口も動かさない", async () => {
    const env = { YONABE_URL: "https://yonabe.example.com", HOOK_TARGETS: JSON.stringify({ yonabe: { origin: "https://yonabe.example.com" } }) }
    const posted: string[] = []
    const deps = {
      ...hookDeps({ ...env, DB: undefined as never }, readers),
      now: () => NOW,
      log: () => {},
      fetch: async (_url: string, init?: RequestInit) => {
        posted.push(String(init?.body))
        return new Response(JSON.stringify({ run: { id: "r_1", state: "queued" } }), { status: 202 })
      },
    }
    const definition = {
      name: "頼む",
      trigger: { event: "github.issue.labeled" },
      conditions: [{ path: "event.payload.label.name", op: "eq" as const, value: "acme-bot", ignoreCase: true }],
      action: {
        type: "http" as const,
        target: "yonabe",
        method: "POST" as const,
        path: "/api/runs",
        body: { repo: "{{event.payload.repository.full_name}}", issue: "{{event.payload.issue.number}}" },
        track: { id: "run.id", path: "/api/runs/{{run.id}}", state: ["run.state"], states: { queued: ["queued"], running: ["running"], succeeded: ["done"], failed: ["failed"] } },
      },
    }
    const made = await createHook(sqliteExecutor(sqlite), { definition, enabled: true, createdBy: null }, NOW - 120_000)
    if (!made.ok) throw new Error(made.error)
    const hookEnv = { YONABE_HOOK: made.hook.id, YONABE_LABEL: "acme-bot" }
    for (const [delivery, name] of [["d-custom", "Acme-Bot"], ["d-yonabe", "yonabe"]]) {
      const payload = labeled({ label: name })
      await label(delivery, hookEnv, payload)
      sqlite.query("UPDATE observation_events SET payload = ? WHERE id = ?").run(JSON.stringify(payload), addEvent(delivery))
    }
    await dispatch(sqliteExecutor(sqlite), deps)
    await sendDue(sqliteExecutor(sqlite), deps)
    expect(posted).toEqual([JSON.stringify({ repo: REPO, issue: 7 })])
    const rows = await page(hookEnv)
    expect(rows.map((r) => r.delivery)).toEqual(["d-custom"])
    expect(rows[0].attrs).toContain('data-outcome="accepted"')
    expect(rows[0].attrs).not.toContain("data-hook")
    expect(rows[0].cells).toContain("r_1")
  })

  test("yonabe.hook が無ければ、pending の行は今までどおり「送信中」で、data-hook を付けない", async () => {
    addHook()
    sqlite
      .query("INSERT INTO yonabe_requests (delivery_id, repo, number, target_repo, sender, outcome, attempts, requested_at, updated_at) VALUES ('d-1', ?, 7, ?, 'example', 'pending', 0, 0, 0)")
      .run(REPO, REPO)
    addExecution(addEvent("d-1"), { status: "waiting", approval: "pending" })
    const [row] = await page({})
    expect(row.attrs).toBe(' data-outcome="pending" data-run-state=""')
    expect(row.cells).toContain("送信中")
    expect(row.cells).not.toContain("Hook")
  })
})
