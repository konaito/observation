import { Database } from "bun:sqlite"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Executor, Statement, StatementResult } from "../../src/core/types"

export const MIGRATIONS_DIR = join(import.meta.dir, "../../db/migrations")

export function migrationTags(): string[] {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8")) as { entries: { idx: number; tag: string }[] }
  return [...journal.entries].sort((a, b) => a.idx - b.idx).map((e) => e.tag)
}

export function migrationStatements(tag: string): string[] {
  return readFileSync(join(MIGRATIONS_DIR, `${tag}.sql`), "utf8")
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter(Boolean)
}

export function migratedDatabase(): Database {
  const db = new Database(":memory:")
  for (const tag of migrationTags()) for (const sql of migrationStatements(tag)) db.exec(sql)
  return db
}

// changes() は直前の INSERT、UPDATE、DELETE の件数を SELECT の後も返し続ける。D1 の meta.changes に合わせ、total_changes() の差で数える
function totalChanges(db: Database): number {
  return (db.query("SELECT total_changes() AS n").get() as { n: number }).n
}

export function sqliteExecutor(db: Database): Executor {
  const run = db.transaction((statements: Statement[]): StatementResult[] =>
    statements.map((s) => {
      const before = totalChanges(db)
      const rows = db.prepare(s.sql).all(...s.params) as Record<string, unknown>[]
      return { rows, changes: totalChanges(db) - before }
    }),
  )
  return { batch: async (statements) => run(statements) }
}

export function migratedExecutor(): { db: Database; exec: Executor } {
  const db = migratedDatabase()
  return { db, exec: sqliteExecutor(db) }
}

/** Worker の binding の代わり。d1Executor が使う prepare と batch だけを持ち、ほかを呼ぶと投げる */
export function sqliteD1(db: Database): { binding: D1Database; batches: Statement[][] } {
  const exec = sqliteExecutor(db)
  const batches: Statement[][] = []
  const binding = {
    prepare: (sql: string) => ({ bind: (...params: Statement["params"]) => ({ sql, params }) }),
    async batch(statements: Statement[]) {
      batches.push(statements)
      return (await exec.batch(statements)).map(({ rows, changes }) => ({ results: rows, meta: { changes } }))
    },
  }
  return { batches, binding: binding as unknown as D1Database }
}
