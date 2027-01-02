import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { check, type Deps, type Outage, type Watched } from "../monitor/check"
import { d1Executor } from "../src/core/d1"
import { createHook } from "../src/core/hooks/store"
import { listHooks } from "../src/server/hook-api"
import type { HookEnv } from "../src/server/hook-env"
import { tick } from "../src/server/tick"
import { migratedDatabase, sqliteD1 } from "./helpers/sqlite"

const MINUTE = 60_000
const START = Date.parse("2026-01-01T00:00:00.000Z")

const WATCHED: Watched = {
  OBSERVATION_URL: "https://observation.example.com",
  CF_ACCESS_CLIENT_ID: "monitor.access",
  CF_ACCESS_CLIENT_SECRET: "access-secret",
  DISCORD_WEBHOOK_URL: "https://discord.example.com/api/webhooks/1/token",
}

const TARGETS = '{"notify":{"origin":"https://notify.example.com"}}'

const spies: { mockRestore: () => void }[] = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

/** 本物の tick と GET /api/hooks の中身を、見張りに読ませる */
function world() {
  const db = migratedDatabase()
  const { binding } = sqliteD1(db)
  const clock = { now: START }
  const told: string[] = []
  let outage: Outage | null = null
  const api = { respond: null as null | (() => Response | Promise<Response>), discord: 204, watched: WATCHED as Partial<Watched>, kvReads: true, kvWrites: true }
  let fetched = 0
  const refuse = (allowed: boolean) => {
    if (!allowed) throw new Error("KV failed")
  }
  spies.push(spyOn(console, "error").mockImplementation(() => {}), spyOn(Date, "now").mockImplementation(() => clock.now))
  const deps: Deps = {
    async fetch(url, init) {
      fetched++
      if (url === WATCHED.DISCORD_WEBHOOK_URL) {
        if (api.discord < 300) told.push((JSON.parse(String(init.body)) as { content: string }).content)
        return new Response(null, { status: api.discord })
      }
      expect(url).toBe("https://observation.example.com/api/hooks")
      expect(init.redirect).toBe("manual")
      expect(new Headers(init.headers).get("cf-access-client-id")).toBe("monitor.access")
      return api.respond ? api.respond() : Response.json((await listHooks(d1Executor(binding))).body)
    },
    outage: {
      read: async () => (refuse(api.kvReads), outage),
      probe: async () => refuse(api.kvWrites),
      write: async (next) => (refuse(api.kvWrites), void (outage = next)),
      clear: async () => (refuse(api.kvWrites), void (outage = null)),
    },
  }
  const env = (secrets = "{}"): HookEnv => ({ DB: binding, HOOK_TARGETS: TARGETS, HOOK_SECRETS: secrets })
  /** 1分ずつ進めながら、毎分の処理（渡したとき）と見張りを呼ぶ */
  async function minutes(count: number, ticking: HookEnv | null = null) {
    for (let i = 0; i < count; i++) {
      clock.now += MINUTE
      if (ticking) await tick(ticking, clock.now).catch(() => {})
      await check(api.watched, deps, clock.now)
    }
  }
  const row = () => db.query("SELECT updated_at AS ran, last_success_at AS completed FROM jobs WHERE name = 'tick'").get() as { ran: number; completed: number | null }
  return { db, clock, told, api, deps, env, minutes, row, outage: () => outage, fetched: () => fetched }
}

describe("毎分の処理の見張り", () => {
  test("Cron が呼ばれなくなると、約10分で1回知らせ、戻ったら1回知らせる", async () => {
    const w = world()
    await w.minutes(30, w.env())
    expect(w.told).toEqual([])
    await w.minutes(9)
    expect(w.told).toEqual([])
    await w.minutes(1)
    expect(w.told).toHaveLength(1)
    expect(w.told[0]).toContain("呼ばれていない")
    await w.minutes(120)
    expect(w.told).toHaveLength(1)
    await w.minutes(30, w.env())
    expect(w.told).toHaveLength(2)
    expect(w.told[1]).toContain("戻った")
  })

  test("HOOK_SECRETS が壊れて毎回落ちると、lastRunAt は進んでも知らせる", async () => {
    const w = world()
    await w.minutes(5, w.env())
    const completed = w.clock.now
    await w.minutes(9, w.env("{broken"))
    expect(w.told).toEqual([])
    await w.minutes(60, w.env("{broken"))
    expect(w.row()).toEqual({ ran: w.clock.now, completed })
    expect(w.told).toHaveLength(1)
    expect(w.told[0]).toContain("呼ばれているが、最後まで通らない")
    expect(w.told[0]).toContain("HOOK_SECRETS")
    await w.minutes(30, w.env())
    expect(w.told).toHaveLength(2)
    expect(w.told[1]).toContain("戻った")
  })

  test("段が毎回失敗する tick は、最後まで走っても通ったと数えない", async () => {
    const w = world()
    await w.minutes(5, w.env())
    const completed = w.clock.now
    w.db.exec("INSERT INTO jobs (name, next_at, updated_at) VALUES ('poll:watch:w0', 0, 0)")
    const broken: HookEnv = { ...w.env(), WATCHES: "{broken" }
    await w.minutes(15, broken)
    expect(w.row().completed).toBe(completed)
    expect(w.told).toHaveLength(1)
  })

  test("宛先が 500 を返し続けても、毎分の処理は通っているので知らせない", async () => {
    const w = world()
    let refused = 0
    spies.push(spyOn(globalThis, "fetch").mockImplementation((async () => (refused++, new Response("no", { status: 500 }))) as unknown as typeof fetch))
    const definition = { name: "example", trigger: { event: "github.issue.created" }, conditions: [], action: { type: "http" as const, target: "notify", method: "POST" as const, path: "/m", headers: {}, body: null } }
    const created = await createHook(d1Executor(w.env().DB), { definition, enabled: true, createdBy: null }, START)
    expect(created.ok).toBe(true)
    w.db.prepare("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, after) VALUES ('github', 'github.issue.created', 'd1', ?, ?, '{}')").run(START, START)
    await w.minutes(30, w.env())
    expect(refused).toBeGreaterThan(1)
    expect(w.row().completed).toBe(w.clock.now)
    expect(w.told).toEqual([])
  })

  test("一度も通っていなければ、見張り始めて10分で知らせる", async () => {
    const w = world()
    await w.minutes(10)
    expect(w.told).toEqual([])
    await w.minutes(1)
    expect(w.told).toHaveLength(1)
    expect(w.told[0]).toContain("分からない")
  })

  for (const [name, respond, problem] of [
    ["403", () => new Response("forbidden", { status: 403 }), "HTTP 403"],
    ["ログインの画面への 302", () => new Response(null, { status: 302 }), "HTTP 302"],
    ["HTML の 200", () => new Response("<html>"), "JSON でない"],
    ["tick の無い JSON", () => Response.json({}), "記録が無い"],
    ["届かない", () => Promise.reject(new Error("refused")), "届かない"],
  ] as const) {
    test(`読めない応答（${name}）が約10分続くと知らせる`, async () => {
      const w = world()
      await w.minutes(3, w.env())
      w.api.respond = respond
      await w.minutes(10, w.env())
      expect(w.told).toEqual([])
      await w.minutes(30, w.env())
      expect(w.told).toHaveLength(1)
      expect(w.told[0]).toContain(problem)
      w.api.respond = null
      await w.minutes(3, w.env())
      expect(w.told).toHaveLength(2)
    })
  }

  test("1回だけ読めなくても知らせない", async () => {
    const w = world()
    await w.minutes(3, w.env())
    w.api.respond = () => new Response("", { status: 500 })
    await w.minutes(1, w.env())
    w.api.respond = null
    await w.minutes(3, w.env())
    expect(w.told).toEqual([])
    expect(w.outage()).toBeNull()
  })

  test("Discord に送れなければ、送れるまで次の回に送り直す", async () => {
    const w = world()
    await w.minutes(3, w.env())
    w.api.discord = 500
    await w.minutes(9)
    await expect(w.minutes(1)).rejects.toThrow("Discord が HTTP 500")
    w.api.discord = 204
    await w.minutes(3)
    expect(w.told).toHaveLength(1)
    w.api.discord = 500
    await expect(w.minutes(1, w.env())).rejects.toThrow("Discord")
    w.api.discord = 204
    await w.minutes(3, w.env())
    expect(w.told).toHaveLength(2)
  })

  for (const [name, watched, missing] of [
    ["1つも無い", {}, Object.keys(WATCHED)],
    ["Access のサービストークンが無い", { OBSERVATION_URL: WATCHED.OBSERVATION_URL, DISCORD_WEBHOOK_URL: WATCHED.DISCORD_WEBHOOK_URL }, ["CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET"]],
    ["空の文字列がある", { ...WATCHED, CF_ACCESS_CLIENT_SECRET: "" }, ["CF_ACCESS_CLIENT_SECRET"]],
  ] as const) {
    test(`secret が${name}間は、何も読まず何も送らず、無い名前だけを log に出す`, async () => {
      const w = world()
      const logged: string[] = []
      spies.push(spyOn(console, "log").mockImplementation((line: string) => void logged.push(line)))
      w.api.watched = watched
      w.api.kvReads = false
      await w.minutes(60)
      expect(w.fetched()).toBe(0)
      expect(w.told).toEqual([])
      expect(logged[0]).toBe(`monitor: secret が足りないので何もしない（${missing.join(", ")}）`)
    })
  }

  test("KV に書けない間は知らせず、書けるようになってから1回だけ知らせる", async () => {
    const w = world()
    await w.minutes(3, w.env())
    w.api.kvWrites = false
    for (let i = 0; i < 30; i++) await w.minutes(1).catch(() => {})
    expect(w.told).toEqual([])
    w.api.kvWrites = true
    await w.minutes(30)
    expect(w.told).toHaveLength(1)
    w.api.kvWrites = false
    for (let i = 0; i < 30; i++) await w.minutes(1, w.env()).catch(() => {})
    expect(w.told).toHaveLength(1)
    w.api.kvWrites = true
    await w.minutes(30, w.env())
    expect(w.told).toHaveLength(2)
    expect(w.told[1]).toContain("戻った")
  })

  test("KV を読めない間は知らせない", async () => {
    const w = world()
    await w.minutes(3, w.env())
    w.api.kvReads = false
    for (let i = 0; i < 30; i++) await expect(w.minutes(1)).rejects.toThrow("KV failed")
    expect(w.told).toEqual([])
  })

  test("届かない webhook の URL を、例外の文に出さない", async () => {
    const w = world()
    const deps: Deps = { ...w.deps, fetch: async (url) => Promise.reject(new Error(`failed: ${url}`)) }
    await w.deps.outage.write({ since: 0, notified: false })
    await expect(check(WATCHED, deps, START)).rejects.toThrow(/^Discord に届かない$/)
  })
})
