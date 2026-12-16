import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { RECENT_EVENTS, tryHook } from "../../../src/core/hooks/try"
import type { HookDefinition, HookDeps } from "../../../src/core/hooks/types"
import type { Executor, Json } from "../../../src/core/types"
import { showAll } from "../../helpers/boundaries"
import { migratedExecutor } from "../../helpers/sqlite"

const NOW = Date.parse("2026-12-17T00:00:00Z")

const definitionOf = (over: Partial<HookDefinition> = {}, action: Partial<HookDefinition["action"]> = {}): HookDefinition => ({
  name: "example",
  trigger: { event: "test.thing.updated" },
  conditions: [{ path: "event.payload.label", op: "eq", value: "bug" }],
  action: { type: "http", target: "notify", method: "POST", path: "/messages", headers: { authorization: "Bearer {{secret.token}}" }, body: "{{execution.id}} {{event.after.title}}", ...action },
  ...over,
})

function addEvent(db: Database, key: string, over: { type?: string; after?: Json; payload?: string | null } = {}): number {
  const { type = "test.thing.updated", after = { title: key }, payload = null } = over
  return Number(
    db.prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at, after, payload) VALUES ('test', ?, ?, 'test:1', 0, 0, ?, ?)").run(type, key, JSON.stringify(after), payload).lastInsertRowid,
  )
}

const depsOf = (payload: (key: string) => string | null): HookDeps => ({
  targets: { notify: { origin: "https://notify.example.com" } },
  secrets: { notify: { token: "S3CRET" } },
  boundaries: showAll(["test", "schedule"]),
  readers: {
    test: {
      payloads: async (exec, keys) => (await exec.batch([{ sql: "SELECT 1", params: [] }]), new Map(keys.map((k) => [k, payload(k)]))),
      details: async () => new Map([["1", { labels: ["bug"] }]]),
    },
  },
  fetch: () => Promise.reject(new Error("送らない")),
  now: () => NOW,
  log: () => {},
})

function reading(inner: Executor): { exec: Executor; sql: string[] } {
  const sql: string[] = []
  return { sql, exec: { batch: (statements) => (sql.push(...statements.map((s) => s.sql)), inner.batch(statements)) } }
}

const bug = () => depsOf(() => '{"label":"bug"}')

describe("tryHook", () => {
  test("1件に当て、条件ごとの結果と組み立てた要求を返す。秘密の値は名前のまま", async () => {
    const { db, exec } = migratedExecutor()
    const id = addEvent(db, "a")
    const definition = definitionOf()
    const result = await tryHook(exec, bug(), { id: "h_1", definition }, id)
    expect(result).toEqual([
      {
        eventId: id,
        evaluation: { matched: true, groups: [{ matched: true, conditions: [{ condition: definition.conditions[0] as never, matched: true }] }] },
        request: { target: "notify", method: "POST", path: "/messages", headers: { authorization: "Bearer {{secret.token}}" }, body: `h_1:${id} a`, acceptStatus: [] },
        error: null,
        needsApproval: false,
      },
    ])
    expect(JSON.stringify(result)).not.toContain("S3CRET")
  })

  test("合わなければ、どの条件で外れたかを返し、要求は組み立てない", async () => {
    const { db, exec } = migratedExecutor()
    const id = addEvent(db, "a")
    const conditions: HookDefinition["conditions"] = [
      { path: "event.actor", op: "exists" },
      { path: "event.payload.label", op: "eq", value: "bug" },
      { path: "resource.detail.labels", op: "contains", value: "bug" },
    ]
    const [result] = await tryHook(exec, bug(), { id: "h_1", definition: definitionOf({ conditions }) }, id)
    expect([result.evaluation.matched, result.evaluation.groups.map((g) => g.matched), result.request, result.error]).toEqual([false, [false, true, false], null, null])
  })

  test("合っても組み立てられなければ、理由を返す", async () => {
    const { db, exec } = migratedExecutor()
    const id = addEvent(db, "a")
    const [result] = await tryHook(exec, bug(), { id: "h_1", definition: definitionOf({}, { body: "{{event.after.number}}" }) }, id)
    expect([result.evaluation.matched, result.request, result.error]).toEqual([true, null, "event.after.number の値が無い"])
  })

  test("id を渡した Event の type が違えば、条件の結果と、当たらない理由を返す。無い id なら空", async () => {
    const { db, exec } = migratedExecutor()
    const id = addEvent(db, "a", { type: "test.thing.other" })
    const [result] = await tryHook(exec, bug(), { id: "h_1", definition: definitionOf() }, id)
    expect([result.evaluation.matched, result.request, result.error]).toEqual([true, null, "test.thing.other は trigger に当たらない"])
    expect(await tryHook(exec, bug(), { id: "h_1", definition: definitionOf() }, 999)).toEqual([])
  })

  test("id が無ければ、直近の1,000件から type の合うものを、新しい順に20件まで調べる", async () => {
    const { db, exec } = migratedExecutor()
    addEvent(db, "古すぎる")
    const ids = Array.from({ length: 25 }, (_, i) => addEvent(db, `k${i}`, { type: i % 2 ? "test.thing.updated" : "test.thing.created" }))
    for (let i = ids.length; i < RECENT_EVENTS; i++) addEvent(db, `x${i}`, { type: "test.thing.other" })
    const run = async (event: string | string[]) => (await tryHook(exec, bug(), { id: "h_1", definition: definitionOf({ trigger: { event } }) }, null)).map((r) => r.eventId)
    expect(await run(["test.thing.updated", "test.thing.created"])).toEqual(ids.slice(5).reverse())
    expect(await run("test.thing.updated")).toEqual(ids.filter((_, i) => i % 2).reverse())
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM observation_events WHERE id > (SELECT max(id) FROM observation_events) - 1000 AND type IN (?) ORDER BY id DESC LIMIT 20")
    expect((plan.all("a") as { detail: string }[]).map((r) => r.detail)).toContain("SEARCH observation_events USING INTEGER PRIMARY KEY (rowid>?)")
    plan.finalize()
  })

  test("時刻の Hook は、いまの時刻の仮の Event に当てる", async () => {
    const { exec } = migratedExecutor()
    const definition = definitionOf({ trigger: { schedule: { cron: "0 9 * * *", timezone: "UTC" } }, conditions: [{ path: "event.type", op: "eq", value: "schedule.triggered" }] }, { body: "{{event.payload.hookId}} {{event.payload.scheduledAt}} {{event.occurredAt}}" })
    const { exec: watched, sql } = reading(exec)
    const [result] = await tryHook(watched, bug(), { id: "h_1", definition }, null)
    expect([result.eventId, result.evaluation.matched, result.request?.body, result.error]).toEqual([0, true, "h_1 2026-12-17T00:00:00.000Z 2026-12-17T00:00:00.000Z", null])
    expect(sql).toEqual([])
  })

  test("delayMinutes の Hook は、全部の条件をいまの値で見る", async () => {
    const { db, exec } = migratedExecutor()
    const id = addEvent(db, "a")
    db.exec("INSERT INTO resources (id, source, type, external_id, state, data, updated_at, observed_at) VALUES ('test:1', 'test', 'thing', '1', 'open', '{}', 0, 0)")
    const definition = definitionOf({ trigger: { event: "test.thing.updated", delayMinutes: 60 }, conditions: [{ path: "resource.state", op: "eq", value: "open" }, { path: "resource.detail.labels", op: "contains", value: "bug" }] })
    const [result] = await tryHook(exec, bug(), { id: "h_1", definition }, id)
    expect([result.evaluation.matched, result.request?.body]).toEqual([true, `h_1:${id} a`])
  })

  test("流すのは SELECT だけで、何も書かない", async () => {
    const { db, exec } = migratedExecutor()
    for (let i = 0; i < 30; i++) addEvent(db, `k${i}`)
    const dump = () => db.serialize().toString("base64")
    const before = dump()
    const { exec: watched, sql } = reading(exec)
    expect((await tryHook(watched, bug(), { id: "h_1", definition: definitionOf() }, null)).length).toBe(20)
    expect(sql.length).toBeGreaterThan(0)
    expect(sql.filter((s) => !s.startsWith("SELECT"))).toEqual([])
    expect(dump()).toBe(before)
  })
})
