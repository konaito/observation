import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { ingest } from "../../src/core/intake"
import { readEvents, readRelations, readResource } from "../../src/core/store"
import type { IncomingRequest } from "../../src/core/types"
import { TEST_ORIGIN, testAdapter, type TestBody, type TestEnv } from "../fixtures/test-adapter"
import { migratedExecutor } from "../helpers/sqlite"

const adapter = testAdapter()
const env: TestEnv = { TEST_TOKEN: "example-token" }
const GITHUB_ISSUE = "github:example/repo#1"

const body = (over: Partial<TestBody> = {}): TestBody => ({ delivery: "delivery-1", thing: "thing-1", title: "first", state: "open", updatedAt: 2_000, actor: "example", refs: [GITHUB_ISSUE], ...over })

const request = (payload: TestBody | string, token: string | null = "example-token"): IncomingRequest => ({
  headers: new Headers(token === null ? {} : { "x-test-token": token }),
  body: typeof payload === "string" ? payload : JSON.stringify(payload),
})

const rows = (db: Database) =>
  ["observation_events", "resources", "resource_relations"].map((table) => (db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n)

describe("ingest とテスト用の2つ目の Adapter", () => {
  test("受けると Resource、Event、別の Source の Resource への関連が共通の形で読める", async () => {
    const { db, exec } = migratedExecutor()
    const raw = JSON.stringify(body())
    expect(await ingest(adapter, request(raw), env, exec, 9_000)).toEqual({ status: 200, body: { ok: true, stored: true } })
    expect(await readResource(exec, "test:thing-1")).toMatchObject({ sourceId: "test", type: "thing", externalId: "thing-1", title: "first", state: "open", data: { thing: "thing-1" } })
    expect((await readEvents(exec, "test:thing-1", 10)).map((e) => [e.type, e.deduplicationKey, e.after])).toEqual([["test.thing.updated", "delivery-1", { title: "first", state: "open" }]])
    expect(await readRelations(exec, GITHUB_ISSUE, 10)).toEqual({ outgoing: [], incoming: [{ fromId: "test:thing-1", origin: TEST_ORIGIN, toId: GITHUB_ISSUE, type: "refs" }] })
    expect(db.query("SELECT payload FROM observation_events").get()).toEqual({ payload: raw })
  })

  test("同じ本文の再送は重複と返し、何も増やさない", async () => {
    const { db, exec } = migratedExecutor()
    await ingest(adapter, request(body()), env, exec, 9_000)
    expect(await ingest(adapter, request(body()), env, exec, 9_100)).toEqual({ status: 200, body: { ok: true, stored: false, reason: "duplicate" } })
    expect(rows(db)).toEqual([1, 1, 1])
    expect((await readResource(exec, "test:thing-1"))?.observedAt).toBe(new Date(9_100).toISOString())
  })

  test("古い updatedAt の本文は Event だけ積み、Resource と関連を上書きしない", async () => {
    const { db, exec } = migratedExecutor()
    await ingest(adapter, request(body()), env, exec, 9_000)
    const late = await ingest(adapter, request(body({ delivery: "delivery-0", title: "old", state: "closed", updatedAt: 1_000, refs: [] })), env, exec, 9_100)
    expect(late).toEqual({ status: 200, body: { ok: true, stored: true } })
    expect(rows(db)).toEqual([2, 1, 1])
    const stored = await readResource(exec, "test:thing-1")
    expect([stored?.title, stored?.state]).toEqual(["first", "open"])
    expect((await readRelations(exec, GITHUB_ISSUE, 10)).incoming.map((r) => r.fromId)).toEqual(["test:thing-1"])
  })

  test("token が違えば Adapter の決めた status で断り、何も書かない", async () => {
    const { db, exec } = migratedExecutor()
    const bad = { status: 401, body: { error: "bad token" } }
    expect(await ingest(adapter, request(body(), "wrong"), env, exec, 9_000)).toEqual(bad)
    expect(await ingest(adapter, request(body(), null), env, exec, 9_000)).toEqual(bad)
    expect(await ingest(adapter, request(body()), {}, exec, 9_000)).toEqual(bad)
    expect(await ingest(adapter, request("{not json"), env, exec, 9_000)).toEqual({ status: 400, body: { error: "bad json" } })
    expect(rows(db)).toEqual([0, 0, 0])
  })

  test("Event を返さない Observation は、重複とは言わずに stored を false で返す", async () => {
    const { exec } = migratedExecutor()
    const resourceOnly = { ...adapter, normalize: (accepted: Parameters<typeof adapter.normalize>[0], e: TestEnv, at: number) => ({ ...adapter.normalize(accepted, e, at), events: [] }) }
    expect(await ingest(resourceOnly, request(body()), env, exec, 9_000)).toEqual({ status: 200, body: { ok: true, stored: false } })
    expect((await readResource(exec, "test:thing-1"))?.title).toBe("first")
  })
})
