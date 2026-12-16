import { describe, expect, test } from "bun:test"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { migratedDatabase, migratedExecutor, migrationStatements, migrationTags, MIGRATIONS_DIR } from "../helpers/sqlite"

const CORE_MIGRATION = "20261216085726_messy_jubilee"
const OLD_TABLES = ["events", "foreign_installations", "item_meta", "items", "links", "yonabe_requests"]

const columns = (db: ReturnType<typeof migratedDatabase>, table: string) =>
  (db.query(`PRAGMA table_info(${table})`).all() as { name: string; type: string; notnull: number; pk: number }[]).map((c) => `${c.name} ${c.type}${c.notnull ? " NOT NULL" : ""}${c.pk ? ` pk${c.pk}` : ""}`)

const indexColumns = (db: ReturnType<typeof migratedDatabase>, index: string) => (db.query(`PRAGMA index_info(${index})`).all() as { name: string }[]).map((c) => c.name)

describe("マイグレーション", () => {
  test("journal の全部の tag に .sql があり、journal に無い .sql は無い", () => {
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .map((f) => f.replace(/\.sql$/, ""))
      .sort()
    expect([...migrationTags()].sort()).toEqual(files)
  })

  test("Core のマイグレーションは journal にあり、CREATE TABLE と CREATE INDEX だけ", () => {
    expect(migrationTags()).toContain(CORE_MIGRATION)
    const statements = migrationStatements(CORE_MIGRATION)
    expect(statements.length).toBe(6)
    for (const s of statements) expect(s).toMatch(/^CREATE (TABLE|UNIQUE INDEX|INDEX) `[a-z_]+`/)
  })

  test("全部のマイグレーションが bun:sqlite に当たり、前からの表も残る", () => {
    const db = migratedDatabase()
    const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name)
    expect(tables).toEqual(expect.arrayContaining([...OLD_TABLES, "observation_events", "resource_relations", "resources"]))
  })
})

describe("Core の表", () => {
  const db = migratedDatabase()

  test("resources", () => {
    expect(columns(db, "resources")).toEqual([
      "id TEXT NOT NULL pk1",
      "source TEXT NOT NULL",
      "type TEXT NOT NULL",
      "external_id TEXT NOT NULL",
      "title TEXT",
      "url TEXT",
      "state TEXT",
      "data TEXT NOT NULL",
      "created_at INTEGER",
      "updated_at INTEGER NOT NULL",
      "observed_at INTEGER NOT NULL",
    ])
  })

  test("observation_events と、重複の鍵の一意の索引、Resource ごとの履歴の索引", () => {
    expect(columns(db, "observation_events")).toEqual([
      "id INTEGER NOT NULL pk1",
      "source TEXT NOT NULL",
      "type TEXT NOT NULL",
      "dedup_key TEXT NOT NULL",
      "resource_id TEXT",
      "actor TEXT",
      "occurred_at INTEGER NOT NULL",
      "received_at INTEGER NOT NULL",
      "before TEXT",
      "after TEXT",
      "payload TEXT",
    ])
    expect(indexColumns(db, "observation_events_dedup_idx")).toEqual(["source", "dedup_key"])
    expect(indexColumns(db, "observation_events_resource_idx")).toEqual(["resource_id", "occurred_at"])
    const sql = (db.query("SELECT sql FROM sqlite_master WHERE name = 'observation_events'").get() as { sql: string }).sql
    expect(sql).toContain("AUTOINCREMENT")
  })

  test("resource_relations は (from_id, origin, to_id, type) が主キーで、to_id に索引がある", () => {
    expect(columns(db, "resource_relations")).toEqual(["from_id TEXT NOT NULL pk1", "origin TEXT NOT NULL pk2", "to_id TEXT NOT NULL pk3", "type TEXT NOT NULL pk4"])
    expect(indexColumns(db, "resource_relations_to_idx")).toEqual(["to_id"])
  })
})

describe("test/helpers/sqlite.ts の Executor", () => {
  const insertEvent = (dedupKey: string) => ({
    sql: "INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(source, dedup_key) DO NOTHING RETURNING id",
    params: ["test", "test.thing.updated", dedupKey, 1, 2],
  })

  test("RETURNING の行と changes を文ごとに返し、SELECT の changes は0", async () => {
    const { exec } = migratedExecutor()
    const results = await exec.batch([insertEvent("a"), insertEvent("a"), { sql: "SELECT count(*) AS n FROM observation_events", params: [] }])
    expect(results).toEqual([
      { rows: [{ id: 1 }], changes: 1 },
      { rows: [], changes: 0 },
      { rows: [{ n: 1 }], changes: 0 },
    ])
  })

  test("1つの文が失敗すると、同じ batch の文は全部戻る", async () => {
    const { db, exec } = migratedExecutor()
    await expect(exec.batch([insertEvent("b"), { sql: "INSERT INTO resources (id) VALUES (?)", params: ["test:x"] }])).rejects.toThrow()
    expect(db.query("SELECT count(*) AS n FROM observation_events").get()).toEqual({ n: 0 })
  })
})
