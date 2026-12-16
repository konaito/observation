import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { backfillCore, type Run, type StepResult } from "../../../../src/sources/github/backfill-sql"

const [src, out] = process.argv.slice(2)
if (!src || !out || !existsSync(src)) {
  console.error("usage: bun core-compare.ts <新しい版の D1 の写し（replay-compare の d1-new.sqlite）> <証拠の dir>")
  process.exit(2)
}
mkdirSync(out, { recursive: true })

const sqlString = (s: string) => `'${s.replace(/'/g, "''")}'`
function copyOf(name: string): Database {
  const path = join(out, name)
  const from = new Database(src, { readonly: true })
  from.exec(`VACUUM INTO ${sqlString(path)}`)
  from.close()
  return new Database(path)
}

function runner(db: Database): Run {
  const total = () => (db.query("SELECT total_changes() AS n").get() as { n: number }).n
  return async (sql) => {
    const before = total()
    const rows = db.prepare(sql).all() as Record<string, unknown>[]
    return { rows, changes: total() - before }
  }
}

const lines: string[] = []
let failed = false
function judge(name: string, ok: boolean, detail: string, rows: unknown[] = []) {
  if (!ok) failed = true
  lines.push(`${ok ? "ok  " : "NG  "} ${name}: ${detail}`)
  for (const r of rows.slice(0, 20)) lines.push(`       ${JSON.stringify(r)}`)
}
const all = (db: Database, sql: string) => db.query(sql).all() as Record<string, unknown>[]
const count = (db: Database, sql: string) => Number((db.query(sql).get() as { n: number }).n)

const actual = copyOf("d1-actual.sqlite")

const FROM_GITHUB = "from_id >= 'github:' AND from_id < 'github;'"
const pairs: [string, string, string][] = [
  ["observation_events と events の件数", "SELECT count(*) AS n FROM observation_events WHERE source = 'github'", "SELECT count(*) AS n FROM events"],
  ["resources と items の件数", "SELECT count(*) AS n FROM resources WHERE source = 'github'", "SELECT count(*) AS n FROM items"],
  ["resource_relations と links の件数", `SELECT count(*) AS n FROM resource_relations WHERE ${FROM_GITHUB}`, "SELECT count(*) AS n FROM links"],
]
for (const [name, core, legacy] of pairs) {
  const a = count(actual, core)
  const b = count(actual, legacy)
  judge(name, a === b && a > 0, `Core ${a}、既存 ${b}`)
}
const setDiff = (name: string, left: string, right: string) => {
  const onlyLeft = all(actual, `${left} EXCEPT ${right}`)
  const onlyRight = all(actual, `${right} EXCEPT ${left}`)
  judge(name, onlyLeft.length === 0 && onlyRight.length === 0, `Core にだけある ${onlyLeft.length}、既存にだけある ${onlyRight.length}`, [
    ...onlyLeft.map((r) => ({ core: r })),
    ...onlyRight.map((r) => ({ legacy: r })),
  ])
}
setDiff(
  "observation_events の dedup_key、received_at と、events の delivery_id、received_at（同じ now）",
  "SELECT dedup_key, received_at FROM observation_events WHERE source = 'github'",
  "SELECT delivery_id, received_at FROM events",
)
setDiff(
  "resources の id、observed_at と、items の key、last_received_at（同じ now）",
  "SELECT id, observed_at FROM resources WHERE source = 'github'",
  "SELECT 'github:' || key, last_received_at FROM items",
)
setDiff(
  "resource_relations と links",
  `SELECT from_id, origin, to_id, type FROM resource_relations WHERE ${FROM_GITHUB}`,
  "SELECT 'github:' || pr_repo || '#' || pr_number, 'github.body', 'github:' || issue_repo || '#' || issue_number, kind FROM links",
)

// observation_events の id は書いた順で決まり、before は写した行では null なので比べない
const expected = copyOf("d1-expected.sqlite")
expected.exec("DELETE FROM observation_events; DELETE FROM resources; DELETE FROM resource_relations;")
const fromEmpty = await backfillCore(runner(expected), { apply: true })
writeFileSync(join(out, "backfill-from-empty.json"), JSON.stringify(fromEmpty, null, 1))
expected.close()
actual.exec(`ATTACH ${sqlString(join(out, "d1-expected.sqlite"))} AS expected`)
const columns: [string, string, string][] = [
  ["observation_events", "source, type, dedup_key, resource_id, actor, occurred_at, received_at, after, payload", "source = 'github'"],
  ["resources", "id, source, type, external_id, title, url, state, data, created_at, updated_at, observed_at", "source = 'github'"],
  ["resource_relations", "from_id, origin, to_id, type", FROM_GITHUB],
]
for (const [table, cols, where] of columns) {
  const recorded = `SELECT ${cols} FROM main.${table} WHERE ${where}`
  const copied = `SELECT ${cols} FROM expected.${table} WHERE ${where}`
  const onlyRecorded = all(actual, `${recorded} EXCEPT ${copied}`)
  const onlyCopied = all(actual, `${copied} EXCEPT ${recorded}`)
  judge(`${table} を record が書いた行と、既存の表から写した行（${cols}）`, onlyRecorded.length === 0 && onlyCopied.length === 0, `record にだけある ${onlyRecorded.length}、写した側にだけある ${onlyCopied.length}`, [
    ...onlyRecorded.map((r) => ({ recorded: r })),
    ...onlyCopied.map((r) => ({ copied: r })),
  ])
}
const withBefore = count(actual, "SELECT count(*) AS n FROM observation_events WHERE source = 'github' AND before IS NOT NULL")
lines.push(`info  before が null でない observation_events: ${withBefore} 件（比べていない）`)
actual.exec("DETACH expected")

const again: StepResult[] = await backfillCore(runner(actual), { apply: true })
writeFileSync(join(out, "backfill-again.json"), JSON.stringify(again, null, 1))
const counted = again.reduce((a, s) => a + s.counted, 0)
const changes = again.reduce((a, s) => a + (s.changes ?? 0), 0)
judge("写す台本を流し直したときの数えた行と changes", counted === 0 && changes === 0, `文 ${again.length} 組、数えた ${counted}、changes ${changes}`, again.filter((s) => s.counted > 0 || (s.changes ?? 0) > 0))
actual.close()

writeFileSync(join(out, "core-compare.txt"), lines.join("\n") + "\n")
console.log(lines.join("\n"))
process.exit(failed ? 1 : 0)
