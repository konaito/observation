import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { assertD1Limits, D1_MAX_PARAMS, D1_MAX_SQL_BYTES, executionExists, lastReceived, lastReceivedStatements, planRecord, READ_LIMIT_MAX, readEvents, readRelations, readResource, readResources, record, RELATIONS_PER_INSERT } from "../../src/core/store"
import type { EventDraft, Executor, Observation, RelationSet, ResourceDraft, Statement } from "../../src/core/types"
import { TEST_ORIGIN, testAdapter } from "../fixtures/test-adapter"
import { migratedExecutor } from "../helpers/sqlite"

const plain = testAdapter()
const keeping = testAdapter({ statesKeptOnTie: ["archived"] })

const resource = (over: Partial<ResourceDraft> = {}): ResourceDraft => ({
  type: "thing",
  externalId: "thing-1",
  title: "first",
  url: "https://example.com/thing-1",
  state: "open",
  data: { b: 1, a: [true, null] },
  createdAt: 1_000,
  updatedAt: 2_000,
  ...over,
})

const event = (over: Partial<EventDraft> = {}): EventDraft => ({
  type: "test.thing.updated",
  dedupKey: "d-1",
  resourceExternalId: "thing-1",
  actor: "example",
  occurredAt: 2_000,
  before: null,
  after: { title: "first", state: "open" },
  payload: null,
  ...over,
})

const refs = (origin: string, ...toIds: string[]): RelationSet => ({ origin, relations: toIds.map((toId) => ({ toId, type: "refs" })) })

const delivery = (dedupKey: string, over: Partial<ResourceDraft> = {}): Observation => ({
  events: [event({ dedupKey, occurredAt: over.updatedAt ?? 2_000 })],
  resources: [resource(over)],
})

const count = (db: Database, table: string) => (db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n

const toIds = async (exec: Executor, id: string) => (await readRelations(exec, id, READ_LIMIT_MAX)).outgoing.map((r) => `${r.origin} ${r.toId}`)

function recording(inner: Executor): { seen: Statement[]; exec: Executor } {
  const seen: Statement[] = []
  return {
    seen,
    exec: {
      batch(statements) {
        seen.push(...statements)
        return inner.batch(statements)
      },
    },
  }
}

const queryPlan = (db: Database, s: Statement) => (db.query(`EXPLAIN QUERY PLAN ${s.sql}`).all(...s.params) as { detail: string }[]).map((r) => r.detail)

describe("planRecord", () => {
  test("Event、Resource、関連の順に並べ、Resource の id は Adapter の id から作る", () => {
    const statements = planRecord(plain, { events: [event()], resources: [resource({ relationSets: [refs(TEST_ORIGIN, "other:1", "other:2")] })] }, 9_000)
    expect(statements.map((s) => s.sql.split(" (")[0])).toEqual([
      "INSERT INTO observation_events",
      "INSERT INTO resources",
      "DELETE FROM resource_relations WHERE from_id = ? AND origin = ? AND",
      "INSERT INTO resource_relations",
    ])
    expect(statements[0].params[3]).toBe("test:thing-1")
    expect(statements[1].params[0]).toBe("test:thing-1")
    expect(statements[3].params.slice(0, 4)).toEqual(["test:thing-1", TEST_ORIGIN, "other:1", "refs"])
  })

  test("before、after、data は渡されたキーの順の JSON にし、null は NULL のまま渡す", () => {
    const [ev, res] = planRecord(plain, { events: [event({ before: null, after: { z: 1, a: "x" } })], resources: [resource()] }, 9_000)
    expect(ev.params.slice(7)).toEqual([null, '{"z":1,"a":"x"}', null])
    expect(res.params[7]).toBe('{"b":1,"a":[true,null]}')
    expect(res.params[10]).toBe(9_000)
  })

  test("statesKeptOnTie が無ければ state の CASE を作らず、あれば値を束縛で渡す", () => {
    const [withoutKept] = planRecord(plain, { events: [], resources: [resource()] }, 9_000)
    expect(withoutKept.sql).not.toContain("CASE")
    expect(withoutKept.params.length).toBe(11)
    const [withKept] = planRecord(keeping, { events: [], resources: [resource()] }, 9_000)
    expect(withKept.sql).toContain("resources.state IN (?)")
    expect(withKept.params.length).toBe(12)
    expect(withKept.params.at(-1)).toBe("archived")
  })

  test("関連は24件ずつの文に分かれ、どの文も D1 の上限に収まる", () => {
    expect(RELATIONS_PER_INSERT).toBe(24)
    for (const [n, inserts] of [
      [24, 1],
      [25, 2],
      [49, 3],
    ]) {
      const set = refs(TEST_ORIGIN, ...Array.from({ length: n }, (_, i) => `other:${i}`))
      const statements = planRecord(plain, { events: [], resources: [resource({ relationSets: [set] })] }, 9_000).slice(1)
      expect(statements.length).toBe(1 + inserts)
      for (const s of statements) expect(() => assertD1Limits(s)).not.toThrow()
      expect(statements.slice(1).reduce((sum, s) => sum + (s.params.length - 2) / 4, 0)).toBe(n)
    }
  })

  test("causedBy の無い Event と Resource と関連の文は、Phase 2 の前と1文字も変わらない", () => {
    const statements = planRecord({ id: "test" }, { events: [event()], resources: [resource({ relationSets: [refs(TEST_ORIGIN, "other:1")] })] }, 9_000)
    expect(statements.map((s) => s.sql)).toEqual([
      "INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(source, dedup_key) DO NOTHING RETURNING id",
      "INSERT INTO resources (id, source, type, external_id, title, url, state, data, created_at, updated_at, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET type = excluded.type, title = excluded.title, url = excluded.url, state = excluded.state, data = excluded.data, created_at = coalesce(excluded.created_at, resources.created_at), updated_at = excluded.updated_at, observed_at = excluded.observed_at WHERE excluded.updated_at >= resources.updated_at RETURNING id",
      "DELETE FROM resource_relations WHERE from_id = ? AND origin = ? AND (SELECT updated_at FROM resources WHERE id = ?) = ?",
      "INSERT INTO resource_relations (from_id, origin, to_id, type) SELECT column1, column2, column3, column4 FROM (VALUES (?, ?, ?, ?)) WHERE (SELECT updated_at FROM resources WHERE id = ?) = ? ON CONFLICT DO NOTHING",
    ])
  })
})

describe("record", () => {
  test("新しい Event は id を返し、同じ dedupKey の再送は null を返す", async () => {
    const { db, exec } = migratedExecutor()
    const first = await record(exec, plain, delivery("d-1"), 9_000)
    expect(first).toEqual({ events: [{ dedupKey: "d-1", id: 1 }], resources: [{ id: "test:thing-1", written: true }] })
    const again = await record(exec, plain, delivery("d-1"), 9_500)
    expect(again.events).toEqual([{ dedupKey: "d-1", id: null }])
    expect(count(db, "observation_events")).toBe(1)
  })

  test("Resource を共通の形で読め、時刻は ISO 8601 で返る", async () => {
    const { exec } = migratedExecutor()
    await record(exec, plain, delivery("d-1"), 9_000)
    expect(await readResource(exec, "test:thing-1")).toEqual({
      id: "test:thing-1",
      sourceId: "test",
      type: "thing",
      externalId: "thing-1",
      title: "first",
      url: "https://example.com/thing-1",
      state: "open",
      data: { b: 1, a: [true, null] },
      createdAt: new Date(1_000).toISOString(),
      updatedAt: new Date(2_000).toISOString(),
      observedAt: new Date(9_000).toISOString(),
    })
    expect(await readResource(exec, "test:missing")).toBeNull()
  })

  test("古い delivery は Event だけ積み、Resource も関連も上書きしない", async () => {
    const { db, exec } = migratedExecutor()
    await record(exec, plain, delivery("new", { title: "new", updatedAt: 2_000, relationSets: [refs(TEST_ORIGIN, "other:1", "other:2")] }), 9_000)
    const late = await record(exec, plain, delivery("old", { title: "old", state: "closed", updatedAt: 1_000, relationSets: [refs(TEST_ORIGIN, "other:9")] }), 9_100)
    const lateEmpty = await record(exec, plain, delivery("old-empty", { title: "old", updatedAt: 1_500, relationSets: [refs(TEST_ORIGIN)] }), 9_200)
    expect(late.resources).toEqual([{ id: "test:thing-1", written: false }])
    expect(lateEmpty.resources).toEqual([{ id: "test:thing-1", written: false }])
    expect(late.events[0].id).not.toBeNull()
    expect(count(db, "observation_events")).toBe(3)
    const stored = await readResource(exec, "test:thing-1")
    expect([stored?.title, stored?.state, stored?.updatedAt, stored?.observedAt]).toEqual(["new", "open", new Date(2_000).toISOString(), new Date(9_000).toISOString()])
    expect(await toIds(exec, "test:thing-1")).toEqual([`${TEST_ORIGIN} other:1`, `${TEST_ORIGIN} other:2`])
  })

  test("新しい delivery は Resource を上書きし、関連を入れ直す", async () => {
    const { exec } = migratedExecutor()
    await record(exec, plain, delivery("a", { updatedAt: 1_000, relationSets: [refs(TEST_ORIGIN, "other:1", "other:2")] }), 9_000)
    const newer = await record(exec, plain, delivery("b", { title: "second", state: "closed", updatedAt: 2_000, relationSets: [refs(TEST_ORIGIN, "other:3")] }), 9_100)
    expect(newer.resources).toEqual([{ id: "test:thing-1", written: true }])
    const stored = await readResource(exec, "test:thing-1")
    expect([stored?.title, stored?.state]).toEqual(["second", "closed"])
    expect(await toIds(exec, "test:thing-1")).toEqual([`${TEST_ORIGIN} other:3`])
  })

  test("同じ updatedAt では statesKeptOnTie の state を残し、ほかの列は上書きする", async () => {
    const { exec } = migratedExecutor()
    await record(exec, keeping, delivery("a", { title: "moved", state: "archived", updatedAt: 2_000 }), 9_000)
    const tie = await record(exec, keeping, delivery("b", { title: "renamed", state: "open", updatedAt: 2_000 }), 9_100)
    expect(tie.resources[0].written).toBe(true)
    const stored = await readResource(exec, "test:thing-1")
    expect([stored?.title, stored?.state, stored?.observedAt]).toEqual(["renamed", "archived", new Date(9_100).toISOString()])
    await record(exec, keeping, delivery("c", { state: "open", updatedAt: 3_000 }), 9_200)
    expect((await readResource(exec, "test:thing-1"))?.state).toBe("open")
  })

  test("statesKeptOnTie の無い Adapter では、同じ updatedAt の state も上書きする", async () => {
    const { exec } = migratedExecutor()
    await record(exec, plain, delivery("a", { state: "archived", updatedAt: 2_000 }), 9_000)
    await record(exec, plain, delivery("b", { state: "open", updatedAt: 2_000 }), 9_100)
    expect((await readResource(exec, "test:thing-1"))?.state).toBe("open")
  })

  test("created_at は後の下書きの null で消さない", async () => {
    const { exec } = migratedExecutor()
    await record(exec, plain, delivery("a", { createdAt: 1_000, updatedAt: 2_000 }), 9_000)
    await record(exec, plain, delivery("b", { createdAt: null, updatedAt: 3_000 }), 9_100)
    expect((await readResource(exec, "test:thing-1"))?.createdAt).toBe(new Date(1_000).toISOString())
  })

  test("渡した origin の関連だけを入れ直し、渡さなければ触らず、空なら外す", async () => {
    const { exec } = migratedExecutor()
    await record(exec, plain, delivery("a", { updatedAt: 1_000, relationSets: [refs(TEST_ORIGIN, "other:1"), refs("manual.link", "other:2")] }), 9_000)
    await record(exec, plain, delivery("b", { updatedAt: 2_000 }), 9_100)
    expect(await toIds(exec, "test:thing-1")).toEqual([`manual.link other:2`, `${TEST_ORIGIN} other:1`])
    await record(exec, plain, delivery("c", { updatedAt: 3_000, relationSets: [refs(TEST_ORIGIN)] }), 9_200)
    expect(await toIds(exec, "test:thing-1")).toEqual([`manual.link other:2`])
  })

  test("関連が多くて文が分かれても全部入り、同じ組の重複は1行になる", async () => {
    const { exec } = migratedExecutor()
    const many = Array.from({ length: 60 }, (_, i) => `other:${String(i).padStart(2, "0")}`)
    await record(exec, plain, delivery("a", { relationSets: [refs(TEST_ORIGIN, ...many, "other:00")] }), 9_000)
    expect(await toIds(exec, "test:thing-1")).toEqual(many.map((t) => `${TEST_ORIGIN} ${t}`))
  })

  test("同じ種類の別の実体の関連は、入れ直しで消えない", async () => {
    const { exec } = migratedExecutor()
    await record(exec, testAdapter({ id: "test-2" }), delivery("a", { relationSets: [refs(TEST_ORIGIN, "other:1")] }), 9_000)
    await record(exec, plain, delivery("a", { relationSets: [refs(TEST_ORIGIN)] }), 9_100)
    expect(await toIds(exec, "test-2:thing-1")).toEqual([`${TEST_ORIGIN} other:1`])
  })

  test("D1 の上限を超える文があれば、どの文も流さずに投げる", async () => {
    const { db, exec } = migratedExecutor()
    const tooMany = testAdapter({ statesKeptOnTie: Array.from({ length: D1_MAX_PARAMS - 10 }, (_, i) => `s${i}`) })
    await expect(record(exec, tooMany, delivery("a"), 9_000)).rejects.toThrow(RangeError)
    expect(count(db, "observation_events") + count(db, "resources")).toBe(0)
  })

  test("Event も Resource も無い Observation では何も書かない", async () => {
    const { exec } = migratedExecutor()
    expect(await record(exec, plain, { events: [], resources: [] }, 9_000)).toEqual({ events: [], resources: [] })
  })
})

describe("assertD1Limits", () => {
  const params = (n: number) => Array.from({ length: n }, () => null)
  test("束縛は100個まで", () => {
    expect(() => assertD1Limits({ sql: "SELECT 1", params: params(D1_MAX_PARAMS) })).not.toThrow()
    expect(() => assertD1Limits({ sql: "SELECT 1", params: params(D1_MAX_PARAMS + 1) })).toThrow(RangeError)
  })
  test("文は100,000バイトまでで、文字数でなくバイト数で数える", () => {
    expect(() => assertD1Limits({ sql: "x".repeat(D1_MAX_SQL_BYTES), params: [] })).not.toThrow()
    expect(() => assertD1Limits({ sql: "x".repeat(D1_MAX_SQL_BYTES + 1), params: [] })).toThrow(RangeError)
    expect(() => assertD1Limits({ sql: "あ".repeat(D1_MAX_SQL_BYTES / 3 + 1), params: [] })).toThrow(RangeError)
  })
})

describe("読み取り", () => {
  test("readEvents は Resource の Event を新しい順に上限まで返し、payload を返さない", async () => {
    const { exec } = migratedExecutor()
    const at = (dedupKey: string, occurredAt: number, resourceExternalId = "thing-1") => event({ dedupKey, occurredAt, resourceExternalId, payload: "{}" })
    await record(exec, plain, { events: [at("a", 3_000), at("b", 1_000), at("c", 2_000), at("d", 2_000), at("x", 5_000, "thing-2")], resources: [] }, 9_000)
    const events = await readEvents(exec, "test:thing-1", 3)
    expect(events.map((e) => e.deduplicationKey)).toEqual(["a", "d", "c"])
    expect(events[0]).toEqual({
      id: 1,
      sourceId: "test",
      type: "test.thing.updated",
      resourceId: "test:thing-1",
      actor: "example",
      occurredAt: new Date(3_000).toISOString(),
      receivedAt: new Date(9_000).toISOString(),
      deduplicationKey: "a",
      before: null,
      after: { title: "first", state: "open" },
    })
  })

  test("readRelations は from の側と to の側を、それぞれ上限まで返す", async () => {
    const { exec } = migratedExecutor()
    await record(exec, plain, delivery("a", { externalId: "thing-1", relationSets: [refs(TEST_ORIGIN, "test:hub", "other:2")] }), 9_000)
    await record(exec, plain, delivery("b", { externalId: "thing-2", relationSets: [refs(TEST_ORIGIN, "test:hub")] }), 9_000)
    await record(exec, plain, delivery("c", { externalId: "hub", relationSets: [refs("manual.link", "test:thing-1")] }), 9_000)
    expect(await readRelations(exec, "test:hub", 10)).toEqual({
      outgoing: [{ fromId: "test:hub", origin: "manual.link", toId: "test:thing-1", type: "refs" }],
      incoming: [
        { fromId: "test:thing-1", origin: TEST_ORIGIN, toId: "test:hub", type: "refs" },
        { fromId: "test:thing-2", origin: TEST_ORIGIN, toId: "test:hub", type: "refs" },
      ],
    })
    const one = await readRelations(exec, "test:thing-1", 1)
    expect([one.outgoing.length, one.incoming.length]).toEqual([1, 1])
  })

  test("上限は1から1000までの整数", async () => {
    const { exec } = migratedExecutor()
    for (const limit of [0, READ_LIMIT_MAX + 1, 1.5, Number.NaN]) {
      await expect(readEvents(exec, "test:thing-1", limit)).rejects.toThrow(RangeError)
      await expect(readRelations(exec, "test:thing-1", limit)).rejects.toThrow(RangeError)
    }
    expect(await readEvents(exec, "test:thing-1", READ_LIMIT_MAX)).toEqual([])
  })

  test("読み取りと関連の入れ直しは索引で引き、表を全部読まず、並べ替えの一時表も作らない", async () => {
    const { db, exec: inner } = migratedExecutor()
    const { seen, exec } = recording(inner)
    await record(exec, plain, delivery("a", { relationSets: [refs(TEST_ORIGIN, "other:1")] }), 9_000)
    await readResource(exec, "test:thing-1")
    await readEvents(exec, "test:thing-1", 10)
    await readRelations(exec, "test:thing-1", 10)
    const reads = seen.filter((s) => /^(SELECT|DELETE)/.test(s.sql))
    expect(reads.length).toBe(5)
    const plans = reads.map((s) => queryPlan(db, s))
    for (const plan of plans) {
      expect(plan.join("\n")).not.toMatch(/\bSCAN\b|TEMP B-TREE/)
      expect(plan.join("\n")).toMatch(/^SEARCH /m)
    }
    expect(plans.slice(1).map((p) => p[0])).toEqual([
      "SEARCH resources USING INDEX sqlite_autoindex_resources_1 (id=?)",
      "SEARCH observation_events USING INDEX observation_events_resource_idx (resource_id=?)",
      "SEARCH resource_relations USING COVERING INDEX sqlite_autoindex_resource_relations_1 (from_id=?)",
      "SEARCH resource_relations USING INDEX resource_relations_to_idx (to_id=?)",
    ])
  })
})

const execution = (db: Database, id: string, depth: number, status = "pending") =>
  db
    .query(
      "INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, created_at, updated_at) VALUES (?, 'h_000000000001', 1, 1, ?, ?, 0, 3, 0, 0, 0, 0)",
    )
    .run(id, depth, status)

const caused = (db: Database, dedupKey: string) =>
  db.query("SELECT cause_execution_id AS cause, depth FROM observation_events WHERE dedup_key = ?").get(dedupKey) as { cause: string | null; depth: number | null }

describe("causedBy", () => {
  test("causedBy のある Event だけ、因果の2列を足した文になり、ほかの文は前と同じ文字列のまま", () => {
    const [plainEvent, causedEvent, , wake, again, ...rest] = planRecord(
      { id: "test" },
      { events: [event({ dedupKey: "d-1" }), event({ dedupKey: "d-2", causedBy: "h_000000000001:7" }), event({ dedupKey: "d-3" })], resources: [] },
      9_000,
    ).concat(planRecord({ id: "test" }, { events: [event({ dedupKey: "d-3" })], resources: [] }, 9_000))
    const before = planRecord({ id: "test" }, { events: [event()], resources: [] }, 9_000)[0].sql
    expect(plainEvent.sql).toBe(before)
    expect(again.sql).toBe(before)
    expect(causedEvent.sql).toBe(
      "INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT depth + 1 FROM executions WHERE id = ?)) ON CONFLICT(source, dedup_key) DO NOTHING RETURNING id",
    )
    expect(causedEvent.params.slice(0, 10)).toEqual(planRecord({ id: "test" }, { events: [event({ dedupKey: "d-2" })], resources: [] }, 9_000)[0].params)
    expect(causedEvent.params.slice(10)).toEqual(["h_000000000001:7", "h_000000000001:7"])
    expect(wake).toEqual({ sql: expect.stringMatching(/^UPDATE executions SET check_at = \?1 WHERE id = \?2 /), params: [9_000, "h_000000000001:7"] })
    expect(rest).toEqual([])
  })

  test("知らせが来たら、仕事を追っている実行の次の読み取りだけを今にする。ほかの列と、ほかの実行は変えない", async () => {
    const { db, exec } = migratedExecutor()
    const set = (id: string, status: string, checkAt: number | null, runId: string | null) => {
      execution(db, id, 0, status)
      db.prepare("UPDATE executions SET check_at = ?, run_id = ?, run_state = 'running' WHERE id = ?").run(checkAt, runId, id)
    }
    set("running", "sent", 50_000, "r1")
    set("other", "sent", 50_000, "r2")
    set("due", "sent", 8_000, "r3")
    set("ended", "sent", null, "r4")
    set("no-run", "failed", 50_000, null)
    set("retrying", "pending", 50_000, "r5")
    const before = db.query("SELECT * FROM executions ORDER BY id").all() as { id: string; check_at: number | null }[]
    const causes = ["running", "running", "due", "ended", "no-run", "retrying"]
    const observation = { events: causes.map((causedBy, i) => event({ dedupKey: `k-${i}`, causedBy })), resources: [resource()] }
    const result = await record(exec, plain, observation, 9_000)
    expect(db.query("SELECT * FROM executions ORDER BY id").all()).toEqual(before.map((r) => (r.id === "running" ? { ...r, check_at: 9_000 } : r)))
    expect([result.events.map((e) => e.id !== null), result.resources]).toEqual([causes.map(() => true), [{ id: "test:thing-1", written: true }]])
    expect(planRecord(plain, observation, 9_000).filter((s) => s.sql.startsWith("UPDATE executions")).map((s) => s.params[1])).toEqual(["running", "due", "ended", "no-run", "retrying"])
  })

  test("深さ4の実行を名乗った Event は深さ5になり、名乗らない Event の2列は NULL のまま", async () => {
    const { db, exec } = migratedExecutor()
    execution(db, "h_000000000001:7", 4)
    const result = await record(exec, plain, { events: [event({ dedupKey: "d-1", causedBy: "h_000000000001:7" }), event({ dedupKey: "d-2" })], resources: [] }, 9_000)
    expect(result.events).toEqual([
      { dedupKey: "d-1", id: 1 },
      { dedupKey: "d-2", id: 2 },
    ])
    expect(caused(db, "d-1")).toEqual({ cause: "h_000000000001:7", depth: 5 })
    expect(caused(db, "d-2")).toEqual({ cause: null, depth: null })
  })

  test("終わった実行を名乗っても、その深さに1を足す。同じ鍵の再送は id を返さず、前の行を変えない", async () => {
    const { db, exec } = migratedExecutor()
    execution(db, "h_000000000001:m0a1b2c", 0, "sent")
    execution(db, "h_000000000001:9", 3, "failed")
    await record(exec, plain, { events: [event({ dedupKey: "d-1", causedBy: "h_000000000001:m0a1b2c" })], resources: [] }, 9_000)
    expect(caused(db, "d-1")).toEqual({ cause: "h_000000000001:m0a1b2c", depth: 1 })
    const again = await record(exec, plain, { events: [event({ dedupKey: "d-1", causedBy: "h_000000000001:9" })], resources: [] }, 9_500)
    expect(again.events).toEqual([{ dedupKey: "d-1", id: null }])
    expect(caused(db, "d-1")).toEqual({ cause: "h_000000000001:m0a1b2c", depth: 1 })
    expect(count(db, "observation_events")).toBe(1)
  })

  test("executionExists は主キーで引き、状態を問わない", async () => {
    const { db, exec } = migratedExecutor()
    execution(db, "h_000000000001:7", 2, "expired")
    expect(await executionExists(exec, "h_000000000001:7")).toBe(true)
    expect(await executionExists(exec, "h_000000000001:8")).toBe(false)
    expect(await executionExists(exec, "")).toBe(false)
    const plan = db.query("EXPLAIN QUERY PLAN SELECT 1 AS found FROM executions WHERE id = ?").all("x") as { detail: string }[]
    expect(plan.map((r) => r.detail)).toEqual(["SEARCH executions USING COVERING INDEX sqlite_autoindex_executions_1 (id=?)"])
  })
})

describe("readResources", () => {
  test("source と external_id で引き、external_id を鍵に返す。無い行と、ほかの source の同じ external_id は入らない", async () => {
    const { exec } = migratedExecutor()
    await exec.batch(planRecord({ id: "a" }, { events: [], resources: [resource({ externalId: "1" }), resource({ externalId: "x:y.z", title: "2" })] }, 5_000))
    await exec.batch(planRecord({ id: "b" }, { events: [], resources: [resource({ externalId: "3" })] }, 5_000))
    const found = await readResources(exec, "a", ["1", "x:y.z", "3", "constructor"])
    expect([...found.keys()].sort()).toEqual(["1", "x:y.z"])
    expect(found.get("1")).toEqual((await readResource(exec, "a:1"))!)
    expect(found.get("x:y.z")?.title).toBe("2")
  })

  test("1回の batch の1文で引き、主キーだけで探す。100件まで渡せ、101件は D1 を呼ぶ前に投げる。空なら呼ばない", async () => {
    const { db, exec } = migratedExecutor()
    const seen: Statement[][] = []
    const counted: Executor = { batch: (statements) => (seen.push(statements), exec.batch(statements)) }
    const ids = (n: number) => Array.from({ length: n }, (_, i) => String(i))
    expect(await readResources(counted, "a", [])).toEqual(new Map())
    expect(readResources(counted, "a", ids(101))).rejects.toThrow("100 件まで")
    expect(seen).toEqual([])
    await readResources(counted, "a", ids(100))
    expect(seen.map((statements) => statements.length)).toEqual([1])
    expect(() => assertD1Limits(seen[0][0])).not.toThrow()
    const plan = db.query(`EXPLAIN QUERY PLAN ${seen[0][0].sql}`).all(...seen[0][0].params) as { detail: string }[]
    expect(plan.map((r) => r.detail)).toEqual(["SEARCH resources USING INDEX sqlite_autoindex_resources_1 (id=?)"])
  })
})

describe("lastReceived", () => {
  test("source ごとに最後に受けた時刻を返し、1件も受けていない source は null", async () => {
    const { exec } = migratedExecutor()
    for (const [source, key, at] of [["a", "1", 3_000], ["a", "2", 9_000], ["a", "3", 6_000], ["b", "1", 4_000]] as const) await exec.batch(planRecord({ id: source }, { events: [event({ dedupKey: key, occurredAt: 99_000 })], resources: [] }, at))
    const sources = ["b", "none", "a"]
    const found = lastReceived(sources, await exec.batch(lastReceivedStatements(sources)))
    expect([...found]).toEqual([
      ["b", "1970-01-01T00:00:04.000Z"],
      ["none", null],
      ["a", "1970-01-01T00:00:09.000Z"],
    ])
    expect(() => lastReceived(sources, [])).toThrow("source が 3 個なのに、結果が 0 個ある")
  })

  test("索引の端の1行だけを引き、並べ替えも全部の読み取りもしない", async () => {
    const { db } = migratedExecutor()
    const [s] = lastReceivedStatements(["a"])
    const plan = db.query(`EXPLAIN QUERY PLAN ${s.sql}`).all(...s.params) as { detail: string }[]
    expect(plan.map((r) => r.detail)).toEqual(["SEARCH observation_events USING COVERING INDEX observation_events_source_received_idx (source=?)"])
  })
})
