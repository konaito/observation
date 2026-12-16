import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { KINDS, type SourceKind } from "../../src/sources/kinds"

const root = join(import.meta.dir, "../..")
const kinds = Object.entries(KINDS) as [SourceKind, (typeof KINDS)[SourceKind]][]
const DIRECTORIES = [...Object.keys(KINDS), "google"]

// Hook の条件が読める path のうち、外部サービスの中身を持つもの（docs/design/phase-4-sources.md の8.2）
const HOLDS_CONTENT = /^(event\.actor|resource\.(title|url)|(event\.(before|after|payload)|resource\.(data|detail))\.[^.\s]+(\.[^.\s]+)*)$/

const DIRECT_FETCH = /(?<![\w.])(?:globalThis\.)?fetch\s*\(/
const codeIn = (directory: string) => (readdirSync(join(root, "src/sources", directory), { recursive: true }) as string[]).filter((f) => f.endsWith(".ts")).map((f) => join("src/sources", directory, f))

describe("外部サービスの Source の種類", () => {
  test.each(kinds)("%s の境界は、中身を持つ値の path だけを1回ずつ書き、未信頼の値を既定で出さない", (_, { rules }) => {
    expect(rules.length).toBeGreaterThan(0)
    const paths = rules.map((r) => r.path)
    expect(paths.filter((p) => !HOLDS_CONTENT.test(p))).toEqual([])
    expect(new Set(paths).size).toBe(paths.length)
    expect(rules.filter((r) => r.exposed && r.untrusted)).toEqual([])
  })

  test.each(kinds)("%s の secret は env.ts にあり、値が無くてもデプロイが止まらない", (_, { secret }) => {
    expect(readFileSync(join(root, "env.ts"), "utf8")).toContain(`  ${secret.name}: string().optional(),\n`)
  })

  test("外への要求は ctx.fetch だけで送る。直接呼ぶと、1回の tick の数に入らない", () => {
    const files = DIRECTORIES.flatMap(codeIn)
    expect(files.length).toBeGreaterThanOrEqual(DIRECTORIES.length)
    expect(files.filter((f) => DIRECT_FETCH.test(readFileSync(join(root, f), "utf8")))).toEqual([])
    for (const direct of ["await fetch(url)", "fetch (url)", "globalThis.fetch(url)", "(fetch(url))"]) expect(direct).toMatch(DIRECT_FETCH)
    for (const counted of ["ctx.fetch(url)", "prefetch(url)", "deps.fetch(url)"]) expect(counted).not.toMatch(DIRECT_FETCH)
  })
})
