import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { CANCEL, claimSql, EXPIRED, LOST } from "../../src/core/hooks/send"
import { ACTIVE, CHECKABLE } from "../../src/core/hooks/types"
import { PENDING } from "../../src/core/interventions"
import { KEPT_INPUT, OPEN_JUDGMENT } from "../../src/core/judgment"
import { migratedDatabase, migratedExecutor, migrationStatements, migrationTags, MIGRATIONS_DIR } from "../helpers/sqlite"

const CORE_MIGRATION = "20261216085726_messy_jubilee"
const HOOKS_MIGRATION = "20261216165400_large_rogue"
// 20261226175613_magical_hydra が yonabe_requests を action_requests に変えた。それより前のマイグレーションの試験は、その時点の名前で見る
const OLD_TABLES = ["events", "foreign_installations", "item_meta", "items", "links", "yonabe_requests"]
const OLD_TABLES_NOW = OLD_TABLES.map((table) => (table === "yonabe_requests" ? "action_requests" : table))
const CORE_TABLES = ["observation_events", "resource_relations", "resources"]
const HOOK_TABLES = ["executions", "hook_versions", "hooks", "jobs"]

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
    expect(tables).toEqual(expect.arrayContaining([...OLD_TABLES_NOW, "observation_events", "resource_relations", "resources"]))
    expect(tables).not.toContain("yonabe_requests")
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
      "cause_execution_id TEXT",
      "depth INTEGER",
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

const tableNames = (db: Database) =>
  (db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name)

const indexSql = (db: Database, index: string) => (db.query("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(index) as { sql: string }).sql

const defaults = (db: Database, table: string) =>
  Object.fromEntries((db.query(`PRAGMA table_info(${table})`).all() as { name: string; dflt_value: string | null }[]).filter((c) => c.dflt_value !== null).map((c) => [c.name, c.dflt_value]))

function databaseBefore(tag: string): Database {
  const db = new Database(":memory:")
  const tags = migrationTags()
  for (const t of tags.slice(0, tags.indexOf(tag))) for (const sql of migrationStatements(t)) db.exec(sql)
  return db
}

function fillEveryColumn(db: Database): void {
  for (const table of tableNames(db)) {
    const cols = db.query(`PRAGMA table_info(${table})`).all() as { name: string; type: string }[]
    for (const i of [1, 2]) {
      const values = cols.map((c) => (c.type === "INTEGER" ? i * 1_000 + cols.indexOf(c) : `${table}.${c.name}.${i}`))
      db.prepare(`INSERT INTO ${table} (${cols.map((c) => c.name).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...values)
    }
  }
}

const rowsOf = (db: Database, table: string) => db.query(`SELECT * FROM ${table} ORDER BY rowid`).all() as Record<string, unknown>[]

describe("Hook のマイグレーション", () => {
  test("journal にあり、CREATE TABLE と CREATE INDEX と、null を許す ADD COLUMN だけ", () => {
    expect(migrationTags()).toContain(HOOKS_MIGRATION)
    const statements = migrationStatements(HOOKS_MIGRATION)
    const kinds = statements.map((s) => s.match(/^(CREATE TABLE|CREATE INDEX|ALTER TABLE)/)?.[1] ?? s)
    expect(kinds.filter((k) => k === "CREATE TABLE").length).toBe(4)
    expect(kinds.filter((k) => k === "CREATE INDEX").length).toBe(4)
    expect(statements.filter((s) => s.startsWith("ALTER TABLE"))).toEqual([
      "ALTER TABLE `observation_events` ADD `cause_execution_id` text;",
      "ALTER TABLE `observation_events` ADD `depth` integer;",
    ])
    expect(kinds.length).toBe(10)
  })

  test("前の版の D1 に当てても、既存の表の行は変わらず、足した2列は null", () => {
    const db = databaseBefore(HOOKS_MIGRATION)
    fillEveryColumn(db)
    const before = Object.fromEntries(tableNames(db).map((t) => [t, rowsOf(db, t)]))
    expect(Object.keys(before).sort()).toEqual([...OLD_TABLES, ...CORE_TABLES].sort())

    for (const sql of migrationStatements(HOOKS_MIGRATION)) db.exec(sql)

    expect(tableNames(db)).toEqual([...OLD_TABLES, ...CORE_TABLES, ...HOOK_TABLES].sort())
    for (const [table, rows] of Object.entries(before)) {
      const after = rowsOf(db, table)
      if (table !== "observation_events") {
        expect(after).toEqual(rows)
        continue
      }
      expect(after.map(({ cause_execution_id, depth, ...rest }) => rest)).toEqual(rows)
      expect(after.map((r) => [r.cause_execution_id, r.depth])).toEqual(rows.map(() => [null, null]))
    }
  })
})

describe("Hook の表", () => {
  const db = migratedDatabase()

  test("hooks", () => {
    expect(columns(db, "hooks")).toEqual([
      "id TEXT NOT NULL pk1",
      "version INTEGER NOT NULL",
      "enabled INTEGER NOT NULL",
      "after_event_id INTEGER NOT NULL",
      "active_since INTEGER NOT NULL",
      "next_run_at INTEGER",
      "consecutive_failures INTEGER NOT NULL",
      "paused_until INTEGER",
      "stopped_reason TEXT",
      "stopped_at INTEGER",
      "created_at INTEGER NOT NULL",
      "updated_at INTEGER NOT NULL",
    ])
    expect(defaults(db, "hooks")).toEqual({ consecutive_failures: "0" })
  })

  test("hook_versions は (hook_id, version) が主キー", () => {
    expect(columns(db, "hook_versions")).toEqual(["hook_id TEXT NOT NULL pk1", "version INTEGER NOT NULL pk2", "definition TEXT NOT NULL", "created_at INTEGER NOT NULL", "created_by TEXT"])
  })

  test("executions と、Phase 2 の4つの索引。動いている行の2つは部分索引で、WHERE は ACTIVE と同じ文字列", () => {
    expect(columns(db, "executions")).toEqual([
      "id TEXT NOT NULL pk1",
      "hook_id TEXT NOT NULL",
      "hook_version INTEGER NOT NULL",
      "event_id INTEGER NOT NULL",
      "depth INTEGER NOT NULL",
      "status TEXT NOT NULL",
      "attempts INTEGER NOT NULL",
      "max_attempts INTEGER NOT NULL",
      "due_at INTEGER NOT NULL",
      "expires_at INTEGER NOT NULL",
      "lease_until INTEGER",
      "request TEXT",
      "response_status INTEGER",
      "response_excerpt TEXT",
      "error_code TEXT",
      "error TEXT",
      "created_at INTEGER NOT NULL",
      "updated_at INTEGER NOT NULL",
      "started_at INTEGER",
      "finished_at INTEGER",
      "approval TEXT",
      "check_at INTEGER",
      "run_id TEXT",
      "run_state TEXT",
      "run_finished_at INTEGER",
      "result TEXT",
    ])
    expect(defaults(db, "executions")).toEqual({})
    expect(indexColumns(db, "executions_active_idx")).toEqual(["due_at"])
    expect(indexColumns(db, "executions_hook_active_idx")).toEqual(["hook_id", "status", "due_at"])
    expect(indexColumns(db, "executions_started_idx")).toEqual(["started_at", "hook_id"])
    expect(indexColumns(db, "executions_hook_idx")).toEqual(["hook_id", "created_at"])
    expect(indexSql(db, "executions_active_idx").endsWith(` WHERE ${ACTIVE}`)).toBe(true)
    expect(indexSql(db, "executions_hook_active_idx").endsWith(` WHERE ${ACTIVE}`)).toBe(true)
    expect(indexSql(db, "executions_started_idx")).not.toContain("WHERE")
    expect(indexSql(db, "executions_hook_idx")).not.toContain("WHERE")
  })

  test("ACTIVE で書いた送る行の読み取りは、executions_active_idx を使い、表を全部は読まない", () => {
    const plan = (db.query(`EXPLAIN QUERY PLAN SELECT id FROM executions WHERE ${ACTIVE} AND due_at <= ? ORDER BY due_at LIMIT 1`).all(1) as { detail: string }[]).map((r) => r.detail)
    expect(plan).toEqual(["SEARCH executions USING INDEX executions_active_idx (due_at<?)"])
  })

  test("jobs は name が主キー", () => {
    expect(columns(db, "jobs")).toEqual([
      "name TEXT NOT NULL pk1",
      "position TEXT",
      "next_at INTEGER",
      "lease_until INTEGER",
      "failures INTEGER NOT NULL",
      "last_error TEXT",
      "updated_at INTEGER NOT NULL",
      "stopped_reason TEXT",
      "stopped_at INTEGER",
      "stopped_fingerprint TEXT",
      "last_success_at INTEGER",
    ])
    expect(defaults(db, "jobs")).toEqual({ failures: "0" })
  })
})

const WAITING = 100_000

function databaseWithWaiting(analyze: boolean): Database {
  const db = migratedDatabase()
  const now = 1_000_000
  db.exec(`INSERT INTO hooks (id, version, enabled, after_event_id, active_since, created_at, updated_at) VALUES ('h_delayed', 1, 1, 0, 0, 0, 0), ('h_other', 1, 1, 0, 0, 0, 0)`)
  const insert = (idPrefix: string, hook: string, status: string, count: number, dueAt: string) =>
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
      INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, lease_until, created_at, updated_at, started_at)
      SELECT '${idPrefix}' || i, '${hook}', 1, i, 0, '${status}', 0, 3, ${dueAt}, ${now * 2}, ${status === "sending" ? now + 30_000 : "NULL"}, i, i, ${status === "waiting" || status === "pending" ? "NULL" : "i"} FROM n`)
  insert("w", "h_delayed", "waiting", WAITING, `${now} + i`)
  insert("p", "h_delayed", "pending", 1, `${now} - 1`)
  insert("q", "h_other", "pending", 7, `${now} - i`)
  insert("s", "h_other", "sending", 1, `${now} - 10`)
  insert("f", "h_other", "sent", 5_000, "i")
  if (analyze) db.exec("ANALYZE")
  return db
}

describe.each([
  ["ANALYZE なし", false],
  ["ANALYZE あり", true],
])("waiting が10万行あるときの、取る文と片づける文の計画（%s）", (_, analyze) => {
  const db = databaseWithWaiting(analyze)
  const planOf = (sql: string) => {
    const statement = db.prepare(`EXPLAIN QUERY PLAN ${sql}`)
    return (statement.all(...Array(statement.paramsCount).fill(1_000_000)) as { detail: string }[]).map((r) => r.detail)
  }
  const onExecutions = (plan: string[]) => plan.filter((d) => /^(SCAN|SEARCH) (executions|e|b)\b/.test(d))

  test.each([
    ["1件を取る", claimSql(0)],
    ["1件を取る（1時間の上限に達した Hook を除く）", claimSql(1)],
    ["取り消し", CANCEL],
    ["lost", LOST],
    ["expired", EXPIRED],
  ])("%s文は executions を SCAN しない", (_, sql) => {
    const plan = onExecutions(planOf(sql))
    expect(plan.length).toBeGreaterThan(0)
    expect(plan.filter((d) => d.startsWith("SCAN"))).toEqual([])
  })

  test.each([
    ["1件を取る文は、同じ Hook の送信中の行を status で直接引く", claimSql(0), "b", "(hook_id=? AND status=?"],
    ["取り消しの文は、その Hook の動いている行だけを引く", CANCEL, "executions", "(hook_id=?"],
  ])("%s", (_, sql, table, columns) => {
    const steps = planOf(sql).filter((d) => d.startsWith(`SEARCH ${table} `))
    expect(steps.length).toBe(1)
    expect(steps[0]).toContain(`INDEX executions_hook_active_idx ${columns}`)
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

const SOURCES_MIGRATION = "20261216182504_opposite_toxin"
const JOB_COLUMNS = ["stopped_reason", "stopped_at", "stopped_fingerprint", "last_success_at"]

describe("外部サービスの Source のマイグレーション", () => {
  test("表を1つ、索引を2つ、null を許す列を4つ足すだけ", () => {
    expect(migrationTags().filter((t) => t > HOOKS_MIGRATION)).toContain(SOURCES_MIGRATION)
    const statements = migrationStatements(SOURCES_MIGRATION)
    expect(statements.map((s) => s.split("\n")[0])).toEqual([
      "CREATE TABLE `source_credentials` (",
      "ALTER TABLE `jobs` ADD `stopped_reason` text;",
      "ALTER TABLE `jobs` ADD `stopped_at` integer;",
      "ALTER TABLE `jobs` ADD `stopped_fingerprint` text;",
      "ALTER TABLE `jobs` ADD `last_success_at` integer;",
      "CREATE INDEX `observation_events_source_received_idx` ON `observation_events` (`source`,`received_at`);",
      "CREATE INDEX `resources_source_observed_idx` ON `resources` (`source`,`observed_at`);",
    ])
  })

  test("前の版の D1 に当てても、既存の表の行は変わらず、足した4列は null", () => {
    const db = databaseBefore(SOURCES_MIGRATION)
    fillEveryColumn(db)
    const before = Object.fromEntries(tableNames(db).map((t) => [t, rowsOf(db, t)]))
    expect(Object.keys(before)).toEqual([...OLD_TABLES, ...CORE_TABLES, ...HOOK_TABLES].sort())

    for (const sql of migrationStatements(SOURCES_MIGRATION)) db.exec(sql)

    expect(tableNames(db)).toEqual([...Object.keys(before), "source_credentials"].sort())
    const added = Object.fromEntries(JOB_COLUMNS.map((c) => [c, null]))
    for (const [table, rows] of Object.entries(before)) expect(rowsOf(db, table)).toEqual(table === "jobs" ? rows.map((r) => ({ ...r, ...added })) : rows)
  })

  test("前の版の Worker が書く jobs の文は、列を足した後もそのまま通る", () => {
    const db = migratedDatabase()
    db.exec("INSERT INTO jobs (name, updated_at) VALUES ('poll:watch:status', 1)")
    db.exec("UPDATE jobs SET position = '{}', next_at = 2, lease_until = NULL, failures = 0, last_error = NULL, updated_at = 2 WHERE name = 'poll:watch:status'")
    expect(rowsOf(db, "jobs")).toMatchObject([{ position: "{}", next_at: 2, failures: 0, ...Object.fromEntries(JOB_COLUMNS.map((c) => [c, null])) }])
  })
})

describe("外部サービスの Source の表と索引", () => {
  const db = migratedDatabase()
  const planOf = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(db.prepare(sql).paramsCount).fill("1")) as { detail: string }[]).map((r) => r.detail)

  test("source_credentials は name が主キーで、どの列も null を許さない", () => {
    expect(columns(db, "source_credentials")).toEqual(["name TEXT NOT NULL pk1", "version INTEGER NOT NULL", "secret_fingerprint TEXT NOT NULL", "ciphertext TEXT NOT NULL", "iv TEXT NOT NULL", "updated_at INTEGER NOT NULL"])
    expect(defaults(db, "source_credentials")).toEqual({})
  })

  test("2つの索引は、source と時刻の順", () => {
    expect(indexColumns(db, "observation_events_source_received_idx")).toEqual(["source", "received_at"])
    expect(indexColumns(db, "resources_source_observed_idx")).toEqual(["source", "observed_at"])
  })

  test.each([
    ["最後に受けた時刻", "SELECT received_at FROM observation_events WHERE source = ? ORDER BY received_at DESC LIMIT 1", "observation_events_source_received_idx"],
    ["期間を過ぎた Event", "SELECT rowid FROM observation_events WHERE source = ? AND received_at < ? ORDER BY received_at LIMIT 200", "observation_events_source_received_idx"],
    ["期間を過ぎた Resource", "SELECT id FROM resources WHERE source = ? AND observed_at < ? ORDER BY observed_at LIMIT 100", "resources_source_observed_idx"],
  ])("%s は索引だけで引き、表を全部読まず、並べ替えもしない", (_, sql, index) => {
    const plan = planOf(sql)
    expect(plan.length).toBe(1)
    expect(plan[0]).toStartWith("SEARCH ")
    expect(plan[0]).toContain(`INDEX ${index} `)
  })
})

const EXECUTIONS_MIGRATION = "20261216190207_fine_medusa"
const EXECUTION_COLUMNS = ["approval", "check_at", "run_id", "run_state", "run_finished_at", "result"]

describe("実行の追跡と介入のマイグレーション", () => {
  test("null を許す列を6つ、表を1つ、索引を2つ足すだけ", () => {
    expect(migrationTags().filter((t) => t > SOURCES_MIGRATION)).toContain(EXECUTIONS_MIGRATION)
    expect(migrationStatements(EXECUTIONS_MIGRATION).map((s) => s.split("\n")[0]).sort()).toEqual([
      "ALTER TABLE `executions` ADD `approval` text;",
      "ALTER TABLE `executions` ADD `check_at` integer;",
      "ALTER TABLE `executions` ADD `result` text;",
      "ALTER TABLE `executions` ADD `run_finished_at` integer;",
      "ALTER TABLE `executions` ADD `run_id` text;",
      "ALTER TABLE `executions` ADD `run_state` text;",
      `CREATE INDEX \`executions_check_idx\` ON \`executions\` (\`check_at\`) WHERE ${CHECKABLE};`,
      `CREATE INDEX \`interventions_pending_idx\` ON \`interventions\` (\`expires_at\`) WHERE ${PENDING};`,
      "CREATE TABLE `interventions` (",
    ])
  })

  test("前の版の D1 に当てても、既存の表の行は変わらず、足した6列は null", () => {
    const db = databaseBefore(EXECUTIONS_MIGRATION)
    fillEveryColumn(db)
    const before = Object.fromEntries(tableNames(db).map((t) => [t, rowsOf(db, t)]))
    expect(Object.keys(before)).toEqual([...OLD_TABLES, ...CORE_TABLES, ...HOOK_TABLES, "source_credentials"].sort())

    for (const sql of migrationStatements(EXECUTIONS_MIGRATION)) db.exec(sql)

    expect(tableNames(db)).toEqual([...Object.keys(before), "interventions"].sort())
    const added = Object.fromEntries(EXECUTION_COLUMNS.map((c) => [c, null]))
    for (const [table, rows] of Object.entries(before)) expect(rowsOf(db, table)).toEqual(table === "executions" ? rows.map((r) => ({ ...r, ...added })) : rows)
  })
})

describe("interventions の表と、足した索引", () => {
  const db = migratedDatabase()
  const planOf = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(1) as { detail: string }[]).map((r) => r.detail)

  test("interventions", () => {
    expect(columns(db, "interventions")).toEqual([
      "id TEXT NOT NULL pk1",
      "execution_id TEXT NOT NULL",
      "kind TEXT NOT NULL",
      "status TEXT NOT NULL",
      "question TEXT",
      "decision TEXT",
      "text TEXT",
      "responded_by TEXT",
      "responded_at INTEGER",
      "created_at INTEGER NOT NULL",
      "expires_at INTEGER NOT NULL",
    ])
    expect(defaults(db, "interventions")).toEqual({})
  })

  test.each([
    ["読む時刻の来た実行", `SELECT id FROM executions WHERE ${CHECKABLE} AND check_at <= ? ORDER BY check_at LIMIT 10`, "executions USING INDEX executions_check_idx ("],
    ["期限の来た介入", `SELECT id FROM interventions WHERE ${PENDING} AND expires_at <= ? ORDER BY expires_at LIMIT 50`, "interventions USING INDEX interventions_pending_idx ("],
  ])("%s は、終わった行を含まない索引だけで引く", (_, sql, step) => {
    const plan = planOf(sql)
    expect(plan).toEqual([expect.stringMatching(/ \((check_at>\? AND )?(check_at|expires_at)<\?\)$/)])
    expect(plan[0]).toStartWith(`SEARCH ${step}`)
  })
})

const JUDGMENTS_MIGRATION = "20261216212656_dashing_the_hand"

describe("AI の判定のマイグレーション", () => {
  test("表を2つ、索引を5つ足すだけ", () => {
    expect(migrationTags().filter((t) => t > EXECUTIONS_MIGRATION)).toContain(JUDGMENTS_MIGRATION)
    expect(migrationStatements(JUDGMENTS_MIGRATION).map((s) => s.split("\n")[0])).toEqual([
      "CREATE TABLE `ai_calls` (",
      "CREATE INDEX `ai_calls_at_idx` ON `ai_calls` (`at`,`cost_nusd`);",
      "CREATE INDEX `ai_calls_hook_idx` ON `ai_calls` (`hook_id`,`at`);",
      "CREATE TABLE `judgments` (",
      `CREATE INDEX \`judgments_open_idx\` ON \`judgments\` (\`state\`,\`due_at\`) WHERE ${OPEN_JUDGMENT};`,
      `CREATE INDEX \`judgments_input_idx\` ON \`judgments\` (\`created_at\`) WHERE ${KEPT_INPUT};`,
      "CREATE INDEX `resources_observed_idx` ON `resources` (`observed_at`);",
    ])
  })

  test("前の版の D1 に当てても、既存の表の定義と行は変わらない", () => {
    const db = databaseBefore(JUDGMENTS_MIGRATION)
    fillEveryColumn(db)
    const before = Object.fromEntries(tableNames(db).map((t) => [t, { columns: columns(db, t), rows: rowsOf(db, t) }]))
    expect(Object.keys(before)).toEqual([...OLD_TABLES, ...CORE_TABLES, ...HOOK_TABLES, "source_credentials", "interventions"].sort())

    for (const sql of migrationStatements(JUDGMENTS_MIGRATION)) db.exec(sql)

    expect(tableNames(db)).toEqual([...Object.keys(before), "ai_calls", "judgments"].sort())
    for (const [table, { columns: cols, rows }] of Object.entries(before)) expect([columns(db, table), rowsOf(db, table)]).toEqual([cols, rows])
  })
})

describe("judgments と ai_calls の表と索引", () => {
  test("judgments は execution_id が主キー", () => {
    const db = migratedDatabase()
    expect(columns(db, "judgments")).toEqual([
      "execution_id TEXT NOT NULL pk1",
      "hook_id TEXT NOT NULL",
      "hook_version INTEGER NOT NULL",
      "event_id INTEGER NOT NULL",
      "state TEXT NOT NULL",
      "outcome TEXT",
      "input TEXT",
      "request TEXT",
      "reason TEXT",
      "attempts INTEGER NOT NULL",
      "due_at INTEGER NOT NULL",
      "lease_until INTEGER",
      "error TEXT",
      "model TEXT",
      "cost_nusd INTEGER",
      "created_at INTEGER NOT NULL",
      "updated_at INTEGER NOT NULL",
      "finished_at INTEGER",
    ])
    expect(defaults(db, "judgments")).toEqual({})
  })

  test("ai_calls は、/test の呼び出しのために judgment_id に null を許す", () => {
    const db = migratedDatabase()
    expect(columns(db, "ai_calls")).toEqual([
      "id TEXT NOT NULL pk1",
      "judgment_id TEXT",
      "hook_id TEXT NOT NULL",
      "at INTEGER NOT NULL",
      "cost_nusd INTEGER NOT NULL",
      "state TEXT NOT NULL",
      "model TEXT",
      "input_tokens INTEGER",
      "output_tokens INTEGER",
      "stop_reason TEXT",
      "ms INTEGER",
      "error TEXT",
      "finished_at INTEGER",
    ])
    expect(defaults(db, "ai_calls")).toEqual({})
  })

  describe.each([
    ["ANALYZE なし", false],
    ["ANALYZE あり", true],
  ])("5,000行あるとき（%s）", (_, analyze) => {
    const db = migratedDatabase()
    const numbers = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)"
    db.exec(`${numbers} INSERT INTO judgments (execution_id, hook_id, hook_version, event_id, state, outcome, input, attempts, due_at, created_at, updated_at, finished_at)
      SELECT 'e' || i, 'h' || (i % 50), 1, i, iif(i % 100 = 0, 'queued', 'done'), iif(i % 100 = 0, NULL, 'no'), iif(i % 3 = 0, '{}', NULL), 1, i, i, i, iif(i % 100 = 0, NULL, i) FROM n`)
    db.exec(`${numbers} INSERT INTO ai_calls (id, judgment_id, hook_id, at, cost_nusd, state) SELECT 'c' || i, 'e' || i, 'h' || (i % 50), i, i, 'done' FROM n`)
    db.exec(`${numbers} INSERT INTO resources (id, source, type, external_id, data, updated_at, observed_at) SELECT 'r' || i, 's' || (i % 5), 't', i, '{}', i, i FROM n`)
    if (analyze) db.exec("ANALYZE")
    const planOf = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(db.prepare(sql).paramsCount).fill(1)) as { detail: string }[]).map((r) => r.detail)

    test.each([
      ["判定を待つ行", `SELECT execution_id FROM judgments WHERE ${OPEN_JUDGMENT} AND state = 'queued' AND due_at <= ? ORDER BY due_at LIMIT 1`, "SEARCH judgments USING INDEX judgments_open_idx (state=? AND due_at<?)"],
      ["input を消す行", `SELECT execution_id FROM judgments WHERE ${KEPT_INPUT} AND created_at < ? LIMIT 100`, "SEARCH judgments USING INDEX judgments_input_idx (created_at<?)"],
      ["全体の回数と額", "SELECT count(*), sum(cost_nusd) FROM ai_calls WHERE at > ?", "SEARCH ai_calls USING COVERING INDEX ai_calls_at_idx (at>?)"],
      ["Hook ごとの回数", "SELECT count(*) FROM ai_calls WHERE hook_id = ? AND at > ?", "SEARCH ai_calls USING COVERING INDEX ai_calls_hook_idx (hook_id=? AND at>?)"],
      ["source で絞らない Resource の一覧", "SELECT id FROM resources WHERE (observed_at, rowid) < (?, ?) ORDER BY observed_at DESC, rowid DESC LIMIT 50", "SEARCH resources USING INDEX resources_observed_idx ("],
    ])("%s は、足した索引だけで引き、並べ替えもしない", (_, sql, step) => {
      const plan = planOf(sql)
      expect(plan).toEqual([expect.stringContaining(step)])
    })
  })
})
