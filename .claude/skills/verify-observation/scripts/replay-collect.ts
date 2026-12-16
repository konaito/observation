import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { Glob } from "bun"
import { MASKED_COLUMNS, MASKED_FAKE_YONABE_FIELDS, RECEIVED_AT_REFS, inWindow, type Window } from "./replay-mask"
import { TABLES, buildSteps, d1Checks } from "./replay-seq"

const [dir, fakeLog, out, sinceArg, sqliteCopy, mode] = process.argv.slice(2)
if (!dir || !fakeLog || !out || !sinceArg || !sqliteCopy) {
  console.error("usage: bun replay-collect.ts <版の dir> <偽の Yonabe のログ> <出力の dir> <始めた時刻 ms> <D1 の写しの置き場> [--expect]")
  process.exit(2)
}
const w: Window = { sinceMs: Number(sinceArg), untilMs: Date.now() }

const found = [...new Glob(".void/**/*.sqlite").scanSync({ cwd: dir, dot: true })].filter((f) => {
  const db = new Database(`${dir}/${f}`, { readonly: true })
  try {
    return db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'").get() !== null
  } finally {
    db.close()
  }
})
if (found.length !== 1) {
  console.error(`events の表を持つ D1 の sqlite が1つでない（${found.length} 個）: ${found.join(", ")}`)
  process.exit(1)
}
const db = new Database(`${dir}/${found[0]}`)
mkdirSync(`${out}/d1`, { recursive: true })

const byReceivedAt = new Map<number, string[]>()
for (const r of db.query("SELECT received_at, delivery_id FROM events").all() as { received_at: number; delivery_id: string }[]) {
  byReceivedAt.set(r.received_at, [...(byReceivedAt.get(r.received_at) ?? []), r.delivery_id])
}

const maskLines: string[] = []
for (const t of TABLES) {
  const cols = (db.query(`PRAGMA table_info(${t.name})`).all() as { name: string }[]).map((c) => c.name)
  const masked = new Set(MASKED_COLUMNS[t.name] ?? [])
  const refs = new Set(RECEIVED_AT_REFS[t.name] ?? [])
  for (const m of masked) if (!cols.includes(m)) throw new Error(`伏せる列 ${t.name}.${m} が表に無い`)
  const rows = db.query(`SELECT ${cols.map((c) => `quote("${c}") AS "${c}"`).join(", ")} FROM ${t.name} ORDER BY ${t.order}`).all() as Record<string, string>[]
  const counts = new Map<string, { masked: number; refused: string[] }>([...masked].map((m) => [m, { masked: 0, refused: [] }]))
  const lines = rows.map((row) => {
    for (const m of masked) {
      const v = row[m]
      const c = counts.get(m)!
      if (!/^\d+$/.test(v) || !inWindow(Number(v), w)) {
        if (v !== "NULL") c.refused.push(v)
        continue
      }
      const hit = refs.has(m) ? byReceivedAt.get(Number(v)) : undefined
      row[m] = hit && hit.length === 1 ? `<received_at:${hit[0]}>` : "<masked>"
      c.masked++
    }
    return JSON.stringify(row)
  })
  writeFileSync(`${out}/d1/${t.name}.jsonl`, lines.join("\n") + (lines.length ? "\n" : ""))
  for (const [m, c] of counts) maskLines.push(`${t.name}.${m} masked=${c.masked}${c.refused.map((v) => `\n  伏せなかった: ${v}`).join("")}`)
}
writeFileSync(`${out}/d1/masked.txt`, maskLines.join("\n") + "\n")

const names = TABLES.map((t) => `'${t.name}'`).join(", ")
const schema = db.query(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE tbl_name IN (${names}) ORDER BY tbl_name, type, name`).all() as Record<string, string | null>[]
writeFileSync(`${out}/d1/schema.txt`, schema.map((s) => `${s.type} ${s.name} on ${s.tbl_name}\n${s.sql ?? "(sql なし)"}\n`).join("\n"))
const allTables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name)
writeFileSync(`${out}-tables.txt`, allTables.join("\n") + "\n")

const failures: string[] = []
const checkLines = d1Checks(buildSteps(0)).map((c) => {
  const got = db.query(c.sql).all()
  if (JSON.stringify(got) !== JSON.stringify(c.expect)) failures.push(`${c.name}\n  期待 ${JSON.stringify(c.expect)}\n  実際 ${JSON.stringify(got)}`)
  return `## ${c.name}\n${JSON.stringify(got)}\n`
})
writeFileSync(`${out}/d1/checks.txt`, checkLines.join("\n"))
db.exec(`VACUUM INTO '${sqliteCopy.replaceAll("'", "''")}'`)
db.close()

const calls = existsSync(fakeLog) ? readFileSync(fakeLog, "utf8").split("\n").filter(Boolean) : []
const callLines = calls.map((line) => {
  const e = JSON.parse(line)
  for (const f of MASKED_FAKE_YONABE_FIELDS) if (typeof e[f] === "number" && inWindow(e[f], w)) e[f] = "<masked>"
  return JSON.stringify(e)
})
writeFileSync(`${out}/yonabe-calls.jsonl`, callLines.join("\n") + (callLines.length ? "\n" : ""))

if (mode === "--expect" && failures.length > 0) {
  console.error(`元の版の D1 が列の狙いと違う:\n${failures.join("\n")}`)
  process.exit(1)
}
console.log(`${found[0]}: ${TABLES.map((t) => t.name).join(", ")} を書き出した。偽の Yonabe への要求 ${calls.length} 件`)
