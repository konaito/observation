// hooks-check.ts のような *-check.ts が使う判定の枠。同じ台本の *-drive.ts が書いた facts.json だけを読む。
// --self-test は、facts の値を1つずつ変えて、どの判定も外れることがあるのを見る。どれを変えても外れない判定は、いつも PASS になる判定である。
import { readFileSync } from "node:fs"
import { basename } from "node:path"

const args = process.argv.slice(2)
const selfTest = args[0] === "--self-test"
export const [file, ...wanted] = selfTest ? args.slice(1) : args
if (!file || wanted.length === 0) {
  console.error(`usage: bun ${basename(process.argv[1])} [--self-test] <facts.json> <場面…>`)
  process.exit(2)
}

export type F = Record<string, any>
type Check = { scene: string; name: string; actual: (f: F) => unknown; expected: (f: F) => unknown }

const checks: Check[] = []
export function check(scene: string, name: string, actual: (f: F) => unknown, expected: unknown): void {
  checks.push({ scene, name, actual, expected: typeof expected === "function" ? (expected as (f: F) => unknown) : () => expected })
}
export const between = (value: number, lo: number, hi: number) => value >= lo && value <= hi
export const times = <T>(n: number, value: T): T[] => Array.from({ length: n }, () => value)

const WHOLE = "全体"
const facts: F = JSON.parse(readFileSync(file, "utf8"))
const scopeOf = (scene: string): F => (scene === WHOLE ? { ticks: facts.ticks, end: facts.end ?? {} } : (facts[scene] ?? {}))

function outcome({ scene, actual, expected }: Check): { ok: boolean; got: unknown; want: unknown } {
  try {
    const got = actual(scopeOf(scene))
    const want = expected(scopeOf(scene))
    return { ok: JSON.stringify(got) !== undefined && Bun.deepEquals(got, want, true), got, want }
  } catch (error) {
    return { ok: false, got: `判定が落ちた: ${error instanceof Error ? error.message : String(error)}`, want: null }
  }
}

function changesOf(value: unknown): unknown[] {
  if (typeof value === "number") return [value + 1, value - 1, value + 1e9, 0, null]
  if (typeof value === "string") return [`${value}x`, "", null]
  if (typeof value === "boolean") return [!value]
  if (value === null) return ["x", 1]
  if (Array.isArray(value)) return [[...value, value[0] ?? "x"], value.slice(1), []]
  return []
}

/** facts の値を1つずつ変え、判定が外れた最初の場所を返す */
function firstBreak(check: Check, node: F, at: string): string | null {
  for (const key of Object.keys(node)) {
    const kept = node[key]
    const path = at ? `${at}.${key}` : key
    for (const changed of changesOf(kept)) {
      node[key] = changed
      const { ok } = outcome(check)
      node[key] = kept
      if (!ok) return `${path}: ${JSON.stringify(kept)?.slice(0, 60)} → ${JSON.stringify(changed)?.slice(0, 60)}`
    }
    const deeper = kept !== null && typeof kept === "object" ? firstBreak(check, kept, path) : null
    if (deeper) return deeper
  }
  return null
}

/** どの台本でも見る、全体の判定を足して、全部を判定する */
export function judge(): never {
  // 重ねた tick は、先に始まった方が後に印を書くことがある
  check(WHOLE, "どの tick も 200 で、動いた印が進んだ", (all) => [all.ticks.length > 0, all.ticks.filter((t: F) => t.status !== 200 || !(t.lateness > -1_000)).length], [true, 0])
  check(WHOLE, "失敗した段、Core の書き込みの失敗、いまの経路の失敗がログに無い", (all) => all.end.stageErrors, [])
  check(WHOLE, "送った秘密の値が、D1 のどの表にも、API の応答にも、ログにも無い", (all) => [all.end.tables >= 10, all.end.leaks], [true, []])
  check(WHOLE, "手元の D1 のファイルが傷んでいない", (all) => all.end.integrity, "ok")

  const chosen = checks.filter((c) => c.scene === WHOLE || wanted.includes(c.scene))
  let bad = 0
  for (const c of chosen) {
    const { ok, got, want } = outcome(c)
    if (!selfTest) {
      if (!ok) bad++
      console.log(ok ? `PASS ${c.scene}: ${c.name}` : `FAIL ${c.scene}: ${c.name}\n  期待 ${JSON.stringify(want)?.slice(0, 3000)}\n  実際 ${JSON.stringify(got)?.slice(0, 3000)}`)
      continue
    }
    const broken = ok ? firstBreak(c, scopeOf(c.scene), "") : null
    if (!broken) bad++
    console.log(broken ? `ok ${c.scene}: ${c.name}\n  ${broken}` : `NG ${c.scene}: ${c.name}\n  ${ok ? "facts のどの値を変えても外れない" : "変える前から外れている"}`)
  }
  console.log(bad ? `${bad} 件が外れた（${chosen.length} 件のうち）` : `${chosen.length} 件とも${selfTest ? "、証拠を1か所変えると外れる" : "合った"}`)
  process.exit(bad ? 1 : 0)
}
