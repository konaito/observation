import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { TABLES } from "./replay-seq"

const [oldDir, newDir] = process.argv.slice(2)
if (!oldDir || !newDir) {
  console.error("usage: bun replay-diff.ts <元の版の結果の dir> <新しい版の結果の dir>")
  process.exit(2)
}

function files(root: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name)
      if (statSync(p).isDirectory()) walk(p)
      else out.push(relative(root, p))
    }
  }
  walk(root)
  return out
}

const cut = (s: string, n = 160) => (s.length > n ? `${s.slice(0, n)}…（${s.length}文字）` : s)

function lineDiff(name: string, a: string, b: string): string[] {
  const al = a.split("\n")
  const bl = b.split("\n")
  const out: string[] = []
  let header = ""
  for (let i = 0; i < Math.max(al.length, bl.length); i++) {
    if (al[i]?.startsWith("## ")) header = al[i].slice(3)
    if (i === 0 && al[i]?.startsWith("GET ")) header = al[i]
    if (al[i] === bl[i]) continue
    const x = al[i] ?? ""
    const y = bl[i] ?? ""
    let p = 0
    while (p < x.length && p < y.length && x[p] === y[p]) p++
    const from = Math.max(0, p - 80)
    out.push(`${name}:${i + 1}${header ? `（${header}）` : ""} ${p}文字目から違う`)
    out.push(`  元の版: ${al[i] === undefined ? "(行が無い)" : cut(x.slice(from, p + 120))}`)
    out.push(`  新しい版: ${bl[i] === undefined ? "(行が無い)" : cut(y.slice(from, p + 120))}`)
    if (out.length >= 30) {
      out.push(`  ${name} の残りの違いは省いた`)
      break
    }
  }
  return out
}

function rowDiff(name: string, a: string, b: string): string[] {
  const table = name.replace(/^d1\//, "").replace(/\.jsonl$/, "")
  const keyCols = TABLES.find((t) => t.name === table)?.order.split(",").map((s) => s.trim()) ?? []
  const parse = (text: string) => new Map(text.split("\n").filter(Boolean).map((l) => {
    const row = JSON.parse(l) as Record<string, string>
    return [keyCols.map((k) => row[k]).join(" "), row] as const
  }))
  const am = parse(a)
  const bm = parse(b)
  const out: string[] = []
  for (const k of new Set([...am.keys(), ...bm.keys()])) {
    const x = am.get(k)
    const y = bm.get(k)
    if (!x || !y) {
      out.push(`${table} ${keyCols.join(",")}=${k}: ${x ? "新しい版に無い行" : "元の版に無い行"}`)
      continue
    }
    for (const c of new Set([...Object.keys(x), ...Object.keys(y)])) {
      if (x[c] === y[c]) continue
      out.push(`${table} ${keyCols.join(",")}=${k} の ${c}: 元の版 ${cut(String(x[c]))} / 新しい版 ${cut(String(y[c]))}`)
    }
    if (out.length >= 30) {
      out.push(`  ${table} の残りの違いは省いた`)
      break
    }
  }
  if (out.length === 0) out.push(`${table}: 行の中身は同じで、並びが違う`)
  return out
}

const a = files(oldDir)
const b = files(newDir)
const report: string[] = []
const differ: string[] = []
for (const f of [...new Set([...a, ...b])].sort()) {
  if (!a.includes(f) || !b.includes(f)) {
    differ.push(f)
    report.push(`${f}: ${a.includes(f) ? "新しい版の結果に無い" : "元の版の結果に無い"}`)
    continue
  }
  const x = readFileSync(join(oldDir, f))
  const y = readFileSync(join(newDir, f))
  if (x.equals(y)) continue
  differ.push(f)
  report.push(...(f.startsWith("d1/") && f.endsWith(".jsonl") ? rowDiff(f, x.toString("utf8"), y.toString("utf8")) : lineDiff(f, x.toString("utf8"), y.toString("utf8"))))
}
const compared = new Set([...a, ...b]).size
if (report.length === 0) {
  console.log(`同じ: ${compared} ファイルを1バイトずつ比べた`)
  process.exit(0)
}
console.log(report.join("\n"))
console.log(`違う: ${compared} ファイルのうち ${differ.length} ファイル（${differ.join("、")}）`)
process.exit(1)
