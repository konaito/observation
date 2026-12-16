import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Statement } from "../../src/core/types"
import { readShell } from "../../src/server/screen/shell"
import { migrationStatements, migrationTags } from "../helpers/sqlite"

const SCREENS_MIGRATION = "20261216221149_curly_thunderbolt"
const DESIGN = readFileSync(join(import.meta.dir, "../../docs/design/phase-6-dashboard.md"), "utf8")

function migrated(upTo = migrationTags().length): Database {
  const db = new Database(":memory:")
  for (const tag of migrationTags().slice(0, upTo)) for (const sql of migrationStatements(tag)) db.exec(sql)
  return db
}

/** 付録の節の ```sql の中身を、文ごとに返す。行頭の -- の行で区切り、; でも区切る */
function appendixStatements(heading: string): string[] {
  const start = DESIGN.indexOf(`### ${heading} `)
  const end = DESIGN.indexOf("\n### ", start + 1)
  const block = /```sql\n([\s\S]*?)```/.exec(DESIGN.slice(start, end))?.[1]
  if (start < 0 || !block) throw new Error(`付録の ${heading} の文が無い`)
  return block
    .split(/^--.*$/m)
    .flatMap((part) => part.split(";"))
    .map((sql) => sql.trim())
    .filter(Boolean)
}

describe("画面の索引のマイグレーション（docs/design/phase-6-dashboard.md の11.2）", () => {
  test("最後のマイグレーションで、索引を2つ足すだけ", () => {
    expect(migrationTags().at(-1)).toBe(SCREENS_MIGRATION)
    expect(migrationStatements(SCREENS_MIGRATION)).toEqual([
      "CREATE INDEX `executions_event_idx` ON `executions` (`event_id`);",
      "CREATE INDEX `observation_events_cause_idx` ON `observation_events` (`cause_execution_id`) WHERE cause_execution_id IS NOT NULL;",
    ])
  })

  test("前の版で書いた行が、当てた後も同じに読める", () => {
    const tags = migrationTags()
    const db = migrated(tags.indexOf(SCREENS_MIGRATION))
    db.run("INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, created_at, updated_at) VALUES ('h_1:1', 'h_1', 1, 1, 0, 'sent', 1, 3, 1, 2, 1, 1)")
    db.run("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, cause_execution_id, depth) VALUES ('execution', 'execution.succeeded', 'k', 1, 1, 'h_1:1', 1), ('github', 'issue.opened', 'k', 1, 1, NULL, NULL)")
    const read = () => [db.query("SELECT * FROM executions ORDER BY rowid").all(), db.query("SELECT * FROM observation_events ORDER BY rowid").all()]
    const before = read()
    for (const sql of migrationStatements(SCREENS_MIGRATION)) db.exec(sql)
    expect(read()).toEqual(before)
    expect(db.query("SELECT id FROM observation_events WHERE cause_execution_id = 'h_1:1'").all()).toEqual([{ id: 1 }])
  })
})

const ROWS = 100_000

function filled(): Database {
  const db = migrated()
  db.transaction(() => {
    const execution = db.prepare(
      "INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, created_at, updated_at) VALUES (?1, ?2, 1, ?3, 0, ?4, 1, 3, ?5, ?5, ?5, ?5)",
    )
    const event = db.prepare("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, cause_execution_id, depth) VALUES (?1, 'x.y', ?2, ?3, ?3, ?4, ?5)")
    const intervention = db.prepare("INSERT INTO interventions (id, execution_id, kind, status, created_at, expires_at) VALUES (?1, ?2, 'approval', 'pending', ?3, ?3)")
    const statuses = ["sent", "failed", "pending", "skipped", "waiting"]
    for (let i = 1; i <= ROWS; i++) {
      const hook = `h_${i % 200}`
      const id = `${hook}:${i}`
      execution.run(id, hook, i, statuses[i % statuses.length], i * 1_000)
      const caused = i % 3 === 0
      event.run(caused ? "execution" : "github", `k${i}`, i * 1_000, caused ? `${hook}:${i - 1}` : null, caused ? 1 : null)
      if (i % 10 === 0) intervention.run(`${id}:approval`, id, i * 1_000)
    }
  })()
  return db
}

const BIG = ["executions", "observation_events", "interventions"]
const planOf = (db: Database, sql: string) => (db.query(`EXPLAIN QUERY PLAN ${sql.replaceAll("<列>", "id")}`).all() as { detail: string }[]).map((r) => r.detail)

describe("付録 A-3 と A-4 の文は、10万行の表を全部読まない", () => {
  const db = filled()
  const statements = [...appendixStatements("A-3"), ...appendixStatements("A-4")]

  test("付録から5つの文を読む", () => {
    expect(statements.length).toBe(5)
    expect((db.query("SELECT count(*) AS n FROM executions").get() as { n: number }).n).toBe(ROWS)
    expect((db.query("SELECT count(*) AS n FROM observation_events").get() as { n: number }).n).toBe(ROWS)
  })

  for (const analyzed of [false, true])
    test(`どの段も、大きい表を SCAN しない（ANALYZE ${analyzed ? "あり" : "なし"}）`, () => {
      if (analyzed) db.run("ANALYZE")
      for (const sql of statements) {
        const plan = planOf(db, sql)
        const scans = plan.filter((step) => BIG.some((table) => new RegExp(`^SCAN ${table}\\b`).test(step)))
        expect({ sql, scans }).toEqual({ sql, scans: [] })
      }
    })

  test("A-4 の2つの文は、足した索引で引く", () => {
    const [byEvent, byCause] = appendixStatements("A-4")
    expect(planOf(db, byEvent)).toContain("SEARCH executions USING INDEX executions_event_idx (event_id=?)")
    expect(planOf(db, byCause)).toContain("SEARCH observation_events USING INDEX observation_events_cause_idx (cause_execution_id=?)")
  })

  test("どの画面も読むナビの数と最後に動いた時刻の文も、大きい表を SCAN しない", async () => {
    const sent: Statement[] = []
    await readShell({ batch: async (statements) => (sent.push(...statements), statements.map(() => ({ rows: [{ n: 0 }], changes: 0 }))) }, Date.now())
    expect(sent.length).toBe(2)
    for (const { sql } of sent) {
      const plan = planOf(db, sql)
      expect({ sql, scans: plan.filter((step) => BIG.some((table) => new RegExp(`^SCAN ${table}\\b`).test(step))) }).toEqual({ sql, scans: [] })
    }
    expect(planOf(db, sent[0].sql).some((step) => step.includes("interventions_pending_idx"))).toBe(true)
  })

  test("足した索引が無い版では、A-4 の2つの文が表を全部読む", () => {
    const old = migrated(migrationTags().indexOf(SCREENS_MIGRATION))
    const [byEvent, byCause] = appendixStatements("A-4")
    expect(planOf(old, byEvent).some((step) => step.startsWith("SCAN executions"))).toBe(true)
    expect(planOf(old, byCause).some((step) => step.startsWith("SCAN observation_events"))).toBe(true)
  })
})
