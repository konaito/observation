import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { LIMITED_MIN_MS } from "../../../src/core/hooks/classify"
import { runPollers } from "../../../src/core/poll"
import type { Executor } from "../../../src/core/types"
import { WATCH_MAX_BODY_BYTES, WATCH_MAX_PAYLOAD_BYTES, type WatchDeps, type WatchSpec, watchPoller, watchPollers } from "../../../src/sources/watch/adapter"
import { migratedExecutor } from "../../helpers/sqlite"

const MINUTE = 60_000
const T0 = 1_800_000_000_000
const TOKEN = "s3cr3t-token-value"
const OTHER = "other-target-secret"

type Reply = Response | (() => Response | Promise<Response>)
type Call = { url: string; init: RequestInit }

function fakeFetch(replies: Reply[]) {
  const calls: Call[] = []
  let i = 0
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    const reply = replies[Math.min(i++, replies.length - 1)]
    return typeof reply === "function" ? reply() : reply.clone()
  }
  return { calls, fetch }
}

const json = (value: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" }, ...init })

const spec = (over: Partial<WatchSpec> = {}): WatchSpec => ({ id: "status", target: "notify", path: "/status.json", everyMinutes: 15, ...over })

const deps = (fetch: WatchDeps["fetch"], over: Partial<WatchDeps> = {}): WatchDeps => ({
  targets: { notify: { origin: "https://notify.example.com" }, other: { origin: "https://other.example.com" } },
  secrets: { notify: { token: TOKEN }, other: { key: OTHER } },
  fetch,
  ...over,
})

type Job = { position: string | null; next_at: number | null; failures: number; last_error: string | null }
const job = (db: Database, id = "status") => db.query("SELECT position, next_at, failures, last_error FROM jobs WHERE name = ?").get(`poll:watch:${id}`) as Job | null
const events = (db: Database) =>
  db.query("SELECT source, type, dedup_key, resource_id, before, after, payload FROM observation_events ORDER BY id").all() as {
    source: string
    type: string
    dedup_key: string
    resource_id: string | null
    before: string | null
    after: string | null
    payload: string | null
  }[]

// 毎回 everyMinutes の後に1回ずつ動かす
async function rounds(exec: Executor, watch: WatchSpec, d: WatchDeps, n: number, start = T0): Promise<number> {
  let now = start
  for (let i = 0; i < n; i++, now += watch.everyMinutes * MINUTE) await runPollers(exec, [watchPoller(watch, d)], now)
  return now
}

async function failureOf(reply: Reply, watch = spec(), over: Partial<WatchDeps> = {}) {
  const { db, exec } = migratedExecutor()
  const { calls, fetch } = fakeFetch([json({ ok: 1 }), reply])
  await rounds(exec, watch, deps(fetch, over), 2)
  return { db, calls, job: job(db, watch.id)!, events: events(db) }
}

describe("watch", () => {
  test("初めては Event を作らず、変わらなければ作らない", async () => {
    const { db, exec } = migratedExecutor()
    const { calls, fetch } = fakeFetch([json({ incidents: [] })])
    await rounds(exec, spec(), deps(fetch), 3)
    expect(calls).toHaveLength(3)
    expect(events(db)).toEqual([])
    expect(db.query("SELECT count(*) AS n FROM resources").get()).toEqual({ n: 0 })
    expect(JSON.parse(job(db)!.position!)).toMatchObject({ changes: 0 })
  })

  test("A から B になり A に戻ったら、Event を2つ作る", async () => {
    const { db, exec } = migratedExecutor()
    const A = { incidents: [] }
    const B = { incidents: [{ name: "down" }] }
    const { fetch } = fakeFetch([json(A), json(B), json(A), json(A)])
    await rounds(exec, spec(), deps(fetch), 4)
    const rows = events(db)
    expect(rows.map((e) => [e.source, e.type, e.dedup_key, e.resource_id])).toEqual([
      ["watch", "watch.changed", "status:1", "watch:status"],
      ["watch", "watch.changed", "status:2", "watch:status"],
    ])
    expect(JSON.parse(rows[0].before!).hash).toBe(JSON.parse(rows[1].after!).hash)
    expect(JSON.parse(rows[1].after!)).toMatchObject({ changes: 2 })
    expect(JSON.parse(rows[0].payload!)).toEqual(B)
    expect(JSON.parse(rows[1].payload!)).toEqual(A)
    const resource = db.query("SELECT id, source, type, external_id, url, data FROM resources").get() as Record<string, string>
    expect(resource).toMatchObject({ id: "watch:status", source: "watch", type: "watch", external_id: "status", url: "https://notify.example.com/status.json" })
    expect(JSON.parse(resource.data)).toMatchObject({ target: "notify", path: "/status.json", select: null, changes: 2 })
  })

  test("select の外とキーの順だけが変わっても、Event を作らない", async () => {
    const { db, exec } = migratedExecutor()
    const { fetch } = fakeFetch([
      json({ at: 1, page: { status: "ok", x: 1, y: 2 } }),
      json({ at: 2, page: { status: "ok", y: 2, x: 1 } }),
      json({ at: 3, page: { status: "ok", x: 1, y: 3 } }),
    ])
    await rounds(exec, spec({ select: "page" }), deps(fetch), 3)
    expect(events(db).map((e) => e.dedup_key)).toEqual(["status:1"])
  })

  test("select は配列の番号もたどり、先が無ければ失敗にする", async () => {
    const { db, exec } = migratedExecutor()
    const { fetch } = fakeFetch([json({ list: [{ s: "a" }] }), json({ list: [{ s: "b" }] })])
    await rounds(exec, spec({ select: "list.0.s" }), deps(fetch), 2)
    expect(events(db).map((e) => e.dedup_key)).toEqual(["status:1"])

    const missing = await failureOf(json({ other: 1 }), spec({ select: "ok" }))
    expect(missing.job.last_error).toBe("watch status の select ok が応答に無い")
    const deeper = await failureOf(json({ ok: null }), spec({ select: "ok.x" }))
    expect(deeper.job.last_error).toBe("watch status の select ok.x が応答に無い")
  })

  test("select の先に null があれば、値があるとして比べる", async () => {
    const { db, exec } = migratedExecutor()
    const { fetch } = fakeFetch([json({ ok: null }), json({ ok: null, at: 2 }), json({ ok: 1 })])
    await rounds(exec, spec({ select: "ok" }), deps(fetch), 3)
    expect(events(db).map((e) => e.dedup_key)).toEqual(["status:1"])
    expect(job(db)).toMatchObject({ failures: 0, last_error: null })
  })

  test("宛先の origin と path だけを、秘密の値を差し込んだ header で、転送を追わずに読む", async () => {
    const { exec } = migratedExecutor()
    const { calls, fetch } = fakeFetch([json({})])
    await rounds(exec, spec({ path: "/v1/status.json?x=1", headers: { authorization: "Bearer {{secret.token}}" } }), deps(fetch), 1)
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe("https://notify.example.com/v1/status.json?x=1")
    expect(calls[0].init.redirect).toBe("manual")
    expect(calls[0].init.method).toBe("GET")
    expect(calls[0].init.headers).toEqual({ accept: "application/json", "user-agent": "observation", authorization: `Bearer ${TOKEN}` })
  })

  test("転送（3xx）は追わず、Event を作らずに間隔を伸ばす", async () => {
    for (const status of [301, 302, 307, 308]) {
      const f = await failureOf(() => new Response(null, { status, headers: { location: "https://elsewhere.example.net/x" } }))
      expect(f.calls.map((c) => new URL(c.url).origin)).toEqual(["https://notify.example.com", "https://notify.example.com"])
      expect(f.events).toEqual([])
      expect(f.job).toMatchObject({ failures: 1, last_error: `watch status の応答が転送（${status}）で、追わない` })
      expect(f.job.next_at).toBe(T0 + 15 * MINUTE + 30 * MINUTE)
    }
  })

  test("4xx と 5xx は Event を作らず、本文を理由に残さない", async () => {
    for (const status of [400, 401, 403, 404, 500, 503]) {
      const f = await failureOf(() => new Response(`secret body ${TOKEN}`, { status }))
      expect(f.events).toEqual([])
      expect(f.job).toMatchObject({ failures: 1, last_error: `watch status の応答が ${status}` })
      expect(JSON.parse(f.job.position!).changes).toBe(0)
    }
  })

  test("429 と Retry-After 付きの 403 は、失敗に数えずに時刻まで待つ", async () => {
    const now = T0 + 15 * MINUTE
    const cases: [Response, number][] = [
      [new Response(null, { status: 429, headers: { "retry-after": "7200" } }), now + 2 * 60 * MINUTE],
      [new Response(null, { status: 429, headers: { "retry-after": new Date(now + 3 * 60 * MINUTE).toUTCString() } }), now + 3 * 60 * MINUTE],
      [new Response(null, { status: 429, headers: { "retry-after": "1" } }), now + LIMITED_MIN_MS],
      [new Response(null, { status: 429 }), now + 60 * MINUTE],
      [new Response(null, { status: 403, headers: { "retry-after": "600" } }), now + 10 * MINUTE],
    ]
    for (const [reply, nextAt] of cases) {
      const f = await failureOf(reply)
      expect(f.events).toEqual([])
      expect(f.job).toMatchObject({ failures: 0, next_at: nextAt })
      expect(f.job.last_error).toContain(`の応答が ${reply.status} で、時刻まで待つ`)
    }
  })

  test("JSON でない応答は、本文を理由に残さず失敗にする", async () => {
    const f = await failureOf(() => new Response(`<html>${TOKEN}</html>`, { status: 200 }))
    expect(f.events).toEqual([])
    expect(f.job).toMatchObject({ failures: 1, last_error: "watch status の応答が JSON でない" })
  })

  test("1MB を超える応答は、読んだ量で数えて失敗にし、content-length を信用しない", async () => {
    const big = JSON.stringify({ x: "a".repeat(WATCH_MAX_BODY_BYTES) })
    const declared = await failureOf(() => new Response(big, { status: 200, headers: { "content-length": "10" } }))
    const streamed = await failureOf(
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              for (let i = 0; i < 20; i++) c.enqueue(new TextEncoder().encode("a".repeat(64 * 1024)))
              c.close()
            },
          }),
          { status: 200 },
        ),
    )
    for (const f of [declared, streamed]) {
      expect(f.events).toEqual([])
      expect(f.job).toMatchObject({ failures: 1, last_error: `watch status の応答が ${WATCH_MAX_BODY_BYTES} バイトを超えた` })
    }
  })

  test("64KB を超える本文は、Event を作り payload を null にする", async () => {
    const { db, exec } = migratedExecutor()
    const { fetch } = fakeFetch([json({ x: "a" }), json({ x: "b".repeat(WATCH_MAX_PAYLOAD_BYTES) })])
    await rounds(exec, spec(), deps(fetch), 2)
    expect(events(db).map((e) => [e.dedup_key, e.payload])).toEqual([["status:1", null]])
  })

  test("遅い応答は、ヘッダの前でも本文の途中でも時間切れにする", async () => {
    const never = () => new Promise<Response>(() => {})
    const stalled = () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"x":'))
          },
        }),
        { status: 200 },
      )
    for (const reply of [never, stalled]) {
      const f = await failureOf(reply as Reply, spec(), { timeoutMs: 20 })
      expect(f.events).toEqual([])
      expect(f.job).toMatchObject({ failures: 1, last_error: "watch status の応答が 0.02 秒で終わらない" })
    }
  })

  test("つながらないときは、例外の文を理由に残さない", async () => {
    const f = await failureOf(() => {
      throw new TypeError(`fetch failed: ${TOKEN}`)
    })
    expect(f.job).toMatchObject({ failures: 1, last_error: "watch status の宛先につながらない" })
  })

  test("payload の秘密の値は、どの宛先の分も *** に置き換える", async () => {
    const { db, exec } = migratedExecutor()
    const { fetch } = fakeFetch([json({ a: 1 }), json({ echo: `Bearer ${TOKEN}`, [OTHER]: `x"${OTHER}"`, n: 1 })])
    await rounds(exec, spec({ headers: { authorization: "Bearer {{secret.token}}" } }), deps(fetch), 2)
    const [row] = events(db)
    expect(row.payload).not.toContain(TOKEN)
    expect(row.payload).not.toContain(OTHER)
    expect(JSON.parse(row.payload!)).toEqual({ echo: "Bearer ***", "***": 'x"***"', n: 1 })
  })

  test("伏せた結果が JSON でなくなれば、payload を null にする", async () => {
    const { db, exec } = migratedExecutor()
    const { fetch } = fakeFetch([json({ a: 1 }), json({ n: 123456 })])
    await rounds(exec, spec(), deps(fetch, { secrets: { notify: { pin: "123456" } } }), 2)
    expect(events(db).map((e) => [e.dedup_key, e.payload])).toEqual([["status:1", null]])
  })

  test("秘密の値か宛先が無ければ、送らずに失敗にし、値を理由に残さない", async () => {
    const noSecret = await failureOf(json({}), spec({ headers: { authorization: "Bearer {{secret.missing}}" } }))
    expect(noSecret.calls).toHaveLength(0)
    expect(noSecret.job).toMatchObject({ failures: 1, position: null, last_error: "watch status の秘密の値 missing が HOOK_SECRETS の notify に無い" })

    const otherTarget = await failureOf(json({}), spec({ headers: { authorization: "Bearer {{secret.key}}" } }))
    expect(otherTarget.calls).toHaveLength(0)
    expect(otherTarget.job.last_error).not.toContain(OTHER)

    const noTarget = await failureOf(json({}), spec({ target: "gone" }))
    expect(noTarget.calls).toHaveLength(0)
    expect(noTarget.job.last_error).toBe("watch status の宛先 gone が HOOK_TARGETS に無い")
  })

  test("path が宛先の外を指せば送らない", async () => {
    for (const path of ["@elsewhere.example.net/x", ".elsewhere.example.net/x", ":8443/x"]) {
      const f = await failureOf(json({}), spec({ path }))
      expect(f.calls).toHaveLength(0)
      expect(f.job.last_error).toBe("watch status の path が宛先の外を指す")
    }
  })

  test("前回の位置が読めなければ、回数を0に戻さずに失敗にする", async () => {
    const { db, exec } = migratedExecutor()
    db.query("INSERT INTO jobs (name, position, updated_at) VALUES ('poll:watch:status', 'broken', 0)").run()
    const { calls, fetch } = fakeFetch([json({})])
    await rounds(exec, spec(), deps(fetch), 1)
    expect(calls).toHaveLength(0)
    expect(job(db)).toMatchObject({ position: "broken", failures: 1, last_error: "watch status の前回の位置が読めない" })
  })

  test("Poller の名前は watch:<id>、source は watch", () => {
    const [p] = watchPollers([spec({ everyMinutes: 5 })], deps(fakeFetch([]).fetch))
    expect(p).toMatchObject({ name: "watch:status", everyMinutes: 5, adapter: { id: "watch" } })
  })
})
