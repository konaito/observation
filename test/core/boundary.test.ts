import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"

const root = join(import.meta.dir, "../..")
const CORE = "src/core"
const FORBIDDEN = ["src/sources", "src/server"]

const coreFiles = () =>
  (readdirSync(join(root, CORE), { recursive: true }) as string[])
    .filter((f) => /\.(ts|tsx)$/.test(f))
    .map((f) => join(CORE, f))
    .sort()

function importSpecifiers(source: string): string[] {
  return [...source.matchAll(/(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1])
}

const resolvedImports = (file: string) =>
  importSpecifiers(readFileSync(join(root, file), "utf8")).map((spec) => (spec.startsWith(".") ? relative(root, resolve(dirname(join(root, file)), spec)) : spec))

const isUnder = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`)

describe("Core と Source の線", () => {
  test("import の読み取りが、いまある Core の import を拾う", () => {
    expect(coreFiles()).toEqual(expect.arrayContaining([`${CORE}/store.ts`, `${CORE}/intake.ts`, `${CORE}/d1.ts`, `${CORE}/types.ts`, `${CORE}/ids.ts`]))
    expect(resolvedImports(`${CORE}/store.ts`)).toEqual(expect.arrayContaining([`${CORE}/ids`, `${CORE}/types`]))
    expect(importSpecifiers(`import a from "x"\nexport { b } from './y'\nconst c = await import("z")\nimport "w"`)).toEqual(["x", "./y", "z", "w"])
  })

  test("src/core/ に Source の名前が無い", () => {
    const named = coreFiles().filter((f) => /github/i.test(readFileSync(join(root, f), "utf8")))
    expect(named).toEqual([])
  })

  test("src/core/ は src/sources/ と src/server/ を import しない", () => {
    const crossing = coreFiles().flatMap((f) => resolvedImports(f).filter((p) => FORBIDDEN.some((d) => isUnder(p, d))).map((p) => `${f} -> ${p}`))
    expect(crossing).toEqual([])
  })

  test("テスト用の Adapter は src/core/ だけを import する", () => {
    const file = "test/fixtures/test-adapter.ts"
    const imports = resolvedImports(file)
    expect(imports.length).toBeGreaterThan(0)
    expect(imports.filter((p) => !isUnder(p, CORE))).toEqual([])
  })
})
