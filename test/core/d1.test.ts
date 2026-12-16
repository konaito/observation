import { describe, expect, test } from "bun:test"
import { d1Executor } from "../../src/core/d1"

function fakeD1(results: { results?: Record<string, unknown>[]; meta: { changes?: number } }[]) {
  const batches: { sql: string; params: unknown[] }[][] = []
  const binding = {
    prepare: (sql: string) => ({ bind: (...params: unknown[]) => ({ sql, params }) }),
    async batch(statements: { sql: string; params: unknown[] }[]) {
      batches.push(statements)
      return results
    },
  }
  return { batches, binding: binding as unknown as D1Database }
}

describe("d1Executor", () => {
  test("文と束縛を順に1回の batch で渡し、行と meta.changes を返す", async () => {
    const { batches, binding } = fakeD1([{ results: [{ id: 7 }], meta: { changes: 1 } }, { results: [], meta: { changes: 0 } }])
    const out = await d1Executor(binding).batch([
      { sql: "INSERT 1", params: ["a", 1, null] },
      { sql: "SELECT 2", params: [] },
    ])
    expect(batches).toEqual([
      [
        { sql: "INSERT 1", params: ["a", 1, null] },
        { sql: "SELECT 2", params: [] },
      ],
    ])
    expect(out).toEqual([
      { rows: [{ id: 7 }], changes: 1 },
      { rows: [], changes: 0 },
    ])
  })

  test("results と changes が無い結果は、空の行と0にする", async () => {
    const { binding } = fakeD1([{ meta: {} }])
    expect(await d1Executor(binding).batch([{ sql: "DELETE", params: [] }])).toEqual([{ rows: [], changes: 0 }])
  })

  test("文が無ければ D1 を呼ばない", async () => {
    const { batches, binding } = fakeD1([])
    expect(await d1Executor(binding).batch([])).toEqual([])
    expect(batches).toEqual([])
  })
})
