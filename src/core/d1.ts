import type { Executor } from "./types"

export function d1Executor(binding: D1Database): Executor {
  return {
    async batch(statements) {
      // D1 の batch は空の配列を「D1_ERROR: No SQL statements detected.」で断る
      if (statements.length === 0) return []
      const results = await binding.batch<Record<string, unknown>>(statements.map((s) => binding.prepare(s.sql).bind(...s.params)))
      return results.map((r) => ({ rows: r.results ?? [], changes: r.meta.changes ?? 0 }))
    },
  }
}
