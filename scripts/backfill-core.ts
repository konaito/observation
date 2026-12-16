// 既存の表（events、items、links）を正として、Core の表（observation_events、resources、resource_relations）へ写す（docs/design/phase-1-core.md の8章）。
// 新しい版を出した後、前の版から新しい版に戻した後、Core の書き込みの失敗を console.error で見た後に流す。何度流してもよく、2回目の changes は0になる。
//
//   bun scripts/backfill-core.ts [--remote] [--out <dir>]          数えるだけ。Core に無い Event、古い Resource、links と違う関連を文ごとに数える
//   bun scripts/backfill-core.ts [--remote] --apply [--out <dir>]  文ごとに数えてから写す
//
// 文は src/sources/github/backfill-sql.ts にある。payload は読まず、D1 の中の SQL だけで写す。1文が読むのは events 5,000行、items 1,000行まで。
// 既にある Event は飛ばすので、changes が0でも Event の中身が同じとは限らない。中身は test/sources/github/backfill.test.ts で見る。
// items に updated_at を読めない行があれば、1件も書かずに止める。
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { backfillCore, type Run } from "../src/sources/github/backfill-sql"
import { d1 } from "./lib/d1"

const args = process.argv.slice(2)
const outIdx = args.indexOf("--out")
const unknown = args.filter((a, i) => !["--remote", "--apply", "--out"].includes(a) && !(outIdx >= 0 && i === outIdx + 1))
if (unknown.length > 0 || (outIdx >= 0 && !args[outIdx + 1])) {
  console.error("usage: bun scripts/backfill-core.ts [--remote] [--apply] [--out <dir>]")
  process.exit(2)
}
const remote = args.includes("--remote")
const apply = args.includes("--apply")
const out = outIdx >= 0 ? args[outIdx + 1] : `artifacts/backfill-core/${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}Z-${remote ? "remote" : "local"}`
mkdirSync(out, { recursive: true })

const ran: { sql: string; changes: number; ms: number | null }[] = []
const run: Run = async (sql) => {
  const [r] = d1(remote, sql)
  ran.push({ sql, changes: r.meta?.changes ?? 0, ms: r.meta?.duration ?? null })
  return { rows: r.results ?? [], changes: r.meta?.changes ?? 0 }
}

const started = performance.now()
const steps = await backfillCore(run, { apply })
const seconds = ((performance.now() - started) / 1000).toFixed(1)

const sum = (prefix: string, key: "counted" | "changes") => steps.filter((s) => s.name.startsWith(prefix)).reduce((a, s) => a + (s[key] ?? 0), 0)
const line = (key: "counted" | "changes") =>
  `Event ${sum("events", key)}、Resource ${sum("resources", key)}、消す関連 ${sum("relations delete", key)}、足す関連 ${sum("relations insert", key)}`
const summary = [
  `${remote ? "本番" : "手元"}の D1、文 ${ran.length}（数える文と写す文 ${steps.length} 組）、${seconds} 秒`,
  `数えた: ${line("counted")}`,
  apply ? `写した changes: ${line("changes")}、合計 ${steps.reduce((a, s) => a + (s.changes ?? 0), 0)}` : "--apply が無いので写していない",
].join("\n")
writeFileSync(join(out, "steps.json"), JSON.stringify(steps, null, 1))
writeFileSync(join(out, "statements.sql"), ran.map((r) => `-- changes ${r.changes}, ${r.ms ?? "?"} ms\n${r.sql};`).join("\n\n") + "\n")
writeFileSync(join(out, "summary.txt"), summary + "\n")
console.log(summary)
console.log(`証拠: ${out}`)
