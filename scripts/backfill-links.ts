// links 表を events.payload の PR の本文から1回だけ埋める（以後は webhook が埋める）。
// SQLite に正規表現が無いので、SQL のマイグレーションではなく、本文を SELECT で読んで src/server/links.ts の extractLinks で抜き出す。
//
//   bun scripts/backfill-links.ts [--remote] [--out <dir>]          読むだけ。件数と例と、流す SQL を <dir> に書く
//   bun scripts/backfill-links.ts [--remote] --apply [--out <dir>]  上の SQL を流す
//
// 元にするのは PR ごとに、PR の本文のキーを持つ event のうち item_updated_at が最も新しいもの（同じなら id の大きいもの）。
// 流す INSERT は、items.updated_at がその event と同じとき（後から webhook が来ていないとき）だけ入れ、何度流しても同じ結果になる。
// 同じ PR の2行目以降も入るよう、既にある links と比べるのは「より新しい」本文の行だけにする（>= で比べると2行目以降が落ちる）。
// events に無い PR（App を入れる前の PR）と、githubPayloadRetentionDays で本文を空にした PR は埋めない。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { extractLinks, linkRules } from "../src/server/links"
import { LINK_BODIES, linkInsert } from "../src/sources/github/backfill-sql"
import { workerVars } from "./lib/config"
import { chunk, d1 as run } from "./lib/d1"

const d1 = (x: { sql?: string; file?: string }) => run(remote, x.sql ?? readFileSync(x.file!, "utf8"))

const args = process.argv.slice(2)
const remote = args.includes("--remote")
const apply = args.includes("--apply")
const outIdx = args.indexOf("--out")
const out = outIdx >= 0 ? args[outIdx + 1] : `artifacts/backfill-links/${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}Z-${remote ? "remote" : "local"}`
const rules = linkRules(workerVars(remote))
mkdirSync(out, { recursive: true })

type Src = { repo: string; number: number; item_updated_at: string; body: string | null }
const res = d1({ sql: LINK_BODIES })
if (!res[0]?.success) throw new Error(`SELECT が失敗した: ${JSON.stringify(res).slice(0, 500)}`)
const prs: Src[] = res[0].results
const prCount = d1({ sql: "SELECT count(*) AS n FROM items WHERE kind = 'pr'" })[0].results[0].n as number
writeFileSync(join(out, "source.json"), JSON.stringify(prs, null, 1))

const rows: { pr: string; issue: string; kind: string }[] = []
const stmts: string[] = []
for (const p of prs) {
  for (const l of extractLinks(p.body ?? "", p.repo, rules)) {
    rows.push({ pr: `${p.repo}#${p.number}`, issue: `${l.issueRepo}#${l.issueNumber}`, kind: l.kind })
    stmts.push(linkInsert(p, l))
  }
}
writeFileSync(join(out, "links.json"), JSON.stringify(rows, null, 1))
writeFileSync(join(out, "backfill.sql"), stmts.join("\n") + "\n")
const byKind = rows.reduce<Record<string, number>>((a, r) => ((a[r.kind] = (a[r.kind] ?? 0) + 1), a), {})
const summary = [
  `items の PR: ${prCount}`,
  `本文を読めた PR: ${prs.length}（読めないのは payload が無いか 900KB 超か、githubPayloadRetentionDays で空にした）`,
  `参照のある PR: ${new Set(rows.map((r) => r.pr)).size}`,
  `links の行: ${rows.length} ${JSON.stringify(byKind)}`,
  `例:`,
  ...rows.slice(0, 15).map((r) => `  ${r.pr} -> ${r.issue} ${r.kind}`),
].join("\n")
writeFileSync(join(out, "summary.txt"), summary + "\n")
console.log(summary)

if (apply) {
  if (stmts.length === 0) console.log("流す行が無い")
  else {
    // void db execute --remote --file と D1 の1文は 100KB までなので、90KB 以下に分けて順に流す
    const chunks = chunk(stmts)
    const r: any[] = []
    chunks.forEach((c, i) => {
      const file = join(out, `backfill-${i + 1}.sql`)
      writeFileSync(file, c.join("\n") + "\n")
      r.push(...d1({ file }))
    })
    const changes = r.reduce((a: number, x: any) => a + (x.meta?.changes ?? 0), 0)
    const failed = r.filter((x: any) => !x.success)
    writeFileSync(join(out, "apply.json"), JSON.stringify(r.map((x: any) => ({ success: x.success, changes: x.meta?.changes })), null, 0))
    console.log(`流した: 文 ${r.length}、入った行 ${changes}、失敗 ${failed.length}`)
    if (failed.length > 0) process.exit(1)
  }
}
console.log(`証拠: ${out}`)
