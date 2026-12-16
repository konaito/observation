// App を入れる前からある開いた issue を、GitHub の API から1回だけ items と item_meta に足す。
// items は webhook が来た issue しか持たないので、その後に動いていない開いた issue は /api/items に出ない。
//
//   bun scripts/backfill-items.ts [--remote] [--state open|all] [--out <dir>]          読むだけ。件数と、流す SQL を <dir> に書く
//   bun scripts/backfill-items.ts [--remote] [--state open|all] --apply [--out <dir>]  上の SQL を流す
//
// GITHUB_APP_ID と GITHUB_APP_PRIVATE_KEY_PATH が要る（scripts/lib/github-app.ts）。読むのは、allowedAccounts（observation.config.json）にある App のインストール先の全 repo の issue。
// --state open（既定）は開いた issue だけ（PR は除く）。--state all は閉じた issue と PR も読む。PR の merged は pull_request.merged_at で見分ける。
// 書くのは INSERT だけで、既にある行は書き換えない（ON CONFLICT DO NOTHING）。items に無い issue は items と item_meta に、
// items にあって item_meta に無い issue は item_meta だけに足す。何度流しても同じ結果になり、2回目は0件になる。
// GitHub と D1 の食い違い（D1 で open でない、D1 の updated_at が古い、D1 で open だが GitHub で開いていない）は直さず、件数と例を出す。
// GitHub の API が 200 以外を返したら、1件も書かずに止める。
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { repoNames } from "../src/server/repos"
import { allowedAccounts, workerVars } from "./lib/config"
import { chunk, d1, q, select } from "./lib/d1"
import { appJwt, ghList, installationToken, installations } from "./lib/github-app"

const args = process.argv.slice(2)
const remote = args.includes("--remote")
const apply = args.includes("--apply")
const stateIdx = args.indexOf("--state")
const stateArg = stateIdx >= 0 ? args[stateIdx + 1] : "open"
if (stateArg !== "open" && stateArg !== "all") throw new Error("--state は open か all")
const all = stateArg === "all"
const outIdx = args.indexOf("--out")
const out = outIdx >= 0 ? args[outIdx + 1] : `artifacts/backfill-items/${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}Z-${remote ? "remote" : "local"}`
const allowed = allowedAccounts()
const { displayRepo, storageRepo } = repoNames(workerVars(true).REPO_ALIASES)
mkdirSync(out, { recursive: true })

type Repo = { full_name: string; has_issues: boolean; archived: boolean }
type Issue = {
  number: number
  title: string
  state: string
  html_url: string
  user: { login: string } | null
  created_at: string
  updated_at: string
  closed_at: string | null
  body: string | null
  labels: ({ name: string } | string)[]
  assignees: { login: string }[] | null
  pull_request?: { merged_at?: string | null }
}

// GitHub の issue（PR は issue の形）を items の kind と state にする
const kindOf = (i: Issue) => (i.pull_request ? "pr" : "issue")
const stateOf = (i: Issue) => (i.state === "open" ? "open" : i.pull_request?.merged_at ? "merged" : "closed")

// 1. GitHub から読む
const jwt = await appJwt()
const gh: { repo: string; issue: Issue }[] = []
const skipped: string[] = []
// 一覧の repo と issue の URL の repo が違うもの（別の repo へ移した issue が、移す前の repo の一覧に少しの間出ることがある）
const moved: string[] = []
// 読んだ repo（issue のある repo）。開いた issue が0件の repo も入れ、D1 だけ open の行を見落とさない
const scanned = new Set<string>()
const perRepo: Record<string, number> = {}
for (const inst of await installations(jwt)) {
  if (!allowed.has(inst.account.login.toLowerCase())) {
    skipped.push(`${inst.account.login}（allowedAccounts に無い）`)
    continue
  }
  const token = await installationToken(jwt, inst.id)
  const repos = await ghList<Repo>(token, "https://api.github.com/installation/repositories?per_page=100", (p) => p.repositories)
  for (const r of repos) {
    // issue を切った repo は /issues が 410 を返す
    if (!r.has_issues) {
      skipped.push(`${r.full_name}（issue なし）`)
      continue
    }
    scanned.add(storageRepo(r.full_name))
    const list = await ghList<Issue>(token, `https://api.github.com/repos/${r.full_name}/issues?state=${stateArg}&per_page=100`)
    for (const issue of list) {
      if (issue.pull_request && !all) continue
      if (typeof issue.number !== "number" || typeof issue.title !== "string" || typeof issue.updated_at !== "string" || !["open", "closed"].includes(issue.state)) {
        throw new Error(`想定外の issue の形（何も書かずに止める）: ${r.full_name} ${JSON.stringify(issue).slice(0, 300)}`)
      }
      if (!issue.html_url?.toLowerCase().startsWith(`https://github.com/${r.full_name.toLowerCase()}/`)) {
        moved.push(`${r.full_name}#${issue.number} -> ${issue.html_url}`)
        continue
      }
      gh.push({ repo: r.full_name, issue })
      perRepo[displayRepo(r.full_name)] = (perRepo[displayRepo(r.full_name)] ?? 0) + 1
    }
  }
}
writeFileSync(
  join(out, `github-${stateArg}.json`),
  JSON.stringify(gh.map((g) => ({ repo: g.repo, number: g.issue.number, kind: kindOf(g.issue), state: stateOf(g.issue), updated_at: g.issue.updated_at, title: g.issue.title })), null, 1),
)

// 2. D1 の issue の行を読む
type Row = { key: string; repo: string; kind: string; state: string; updated_at: string; has_meta: number }
const rows = select<Row>(
  remote,
  `SELECT i.key, i.repo, i.kind, i.state, i.updated_at, (m.key IS NOT NULL) AS has_meta FROM items i LEFT JOIN item_meta m ON m.key = i.key${all ? "" : " WHERE i.kind = 'issue'"}`,
)
const byKey = new Map(rows.map((r) => [r.key, r]))

// 3. 足す文を作る
const now = Date.now()
const stmts: string[] = []
const report = { newItems: [] as string[], newMeta: [] as string[], stateDiffers: [] as string[], staleInD1: [] as string[], openOnlyInD1: [] as string[] }
const ghKeys = new Set<string>()
for (const { repo, issue } of gh) {
  const sRepo = storageRepo(repo)
  const key = `${sRepo}#${issue.number}`
  ghKeys.add(key)
  const labels = JSON.stringify(issue.labels.map((l) => (typeof l === "string" ? l : l.name)))
  const assignees = JSON.stringify((issue.assignees ?? []).map((a) => a.login))
  const meta =
    `INSERT INTO item_meta (key, labels, assignees, body, updated_at) VALUES (${q(key)}, ${q(labels)}, ${q(assignees)}, ${q(issue.body)}, ${q(issue.updated_at)}) ` +
    `ON CONFLICT(key) DO NOTHING;`
  const row = byKey.get(key)
  if (!row) {
    report.newItems.push(key)
    stmts.push(
      `INSERT INTO items (key, repo, number, kind, title, state, url, author, updated_at, created_at, closed_at, merged_at, last_event, last_action, last_received_at) ` +
        `VALUES (${q(key)}, ${q(sRepo)}, ${issue.number}, ${q(kindOf(issue))}, ${q(issue.title)}, ${q(stateOf(issue))}, ${q(issue.html_url)}, ${q(issue.user?.login)}, ` +
        `${q(issue.updated_at)}, ${q(issue.created_at)}, ${q(issue.closed_at)}, ${q(issue.pull_request?.merged_at)}, 'backfill', NULL, ${now}) ON CONFLICT(key) DO NOTHING;`,
      meta,
    )
    continue
  }
  if (row.state !== stateOf(issue) || row.kind !== kindOf(issue)) report.stateDiffers.push(`${key} D1=${row.kind}/${row.state} GitHub=${kindOf(issue)}/${stateOf(issue)}`)
  if (row.updated_at < issue.updated_at) report.staleInD1.push(`${key} D1=${row.updated_at} GitHub=${issue.updated_at}`)
  if (!row.has_meta) {
    report.newMeta.push(key)
    stmts.push(meta)
  }
}
// 読んだ repo の中で、D1 では open なのに GitHub の一覧に無い issue（--state open では、GitHub で開いていない issue）
for (const r of rows) if (r.state === "open" && scanned.has(r.repo) && !ghKeys.has(r.key)) report.openOnlyInD1.push(r.key)

const chunks = chunk(stmts)
chunks.forEach((c, i) => writeFileSync(join(out, `backfill-${i + 1}.sql`), c.join("\n") + "\n"))
writeFileSync(join(out, "report.json"), JSON.stringify({ perRepo, skipped, moved, ...report }, null, 1))
const ex = (l: string[]) => l.slice(0, 8).map((s) => `    ${s}`)
const summary = [
  `GitHub の ${all ? "issue と PR（全状態）" : "開いた issue"}: ${gh.length}（開いた issue のある repo ${Object.keys(perRepo).length}、読んだ repo ${scanned.size}）`,
  `GitHub の内訳: ${JSON.stringify(gh.reduce<Record<string, number>>((m, g) => ((m[`${kindOf(g.issue)}/${stateOf(g.issue)}`] = (m[`${kindOf(g.issue)}/${stateOf(g.issue)}`] ?? 0) + 1), m), {}))}`,
  `D1 の${all ? "" : " issue の"}行: ${rows.length}（open ${rows.filter((r) => r.state === "open").length}）`,
  `一覧の repo と URL が違うので足さない: ${moved.length}`,
  ...ex(moved),
  `items に足す: ${report.newItems.length}`,
  ...ex(report.newItems),
  `item_meta だけ足す: ${report.newMeta.length}`,
  ...ex(report.newMeta),
  `書かない食い違い: 状態か種類が違う ${report.stateDiffers.length}、D1 の updated_at が古い ${report.staleInD1.length}、D1 だけ open ${report.openOnlyInD1.length}`,
  ...ex([...report.stateDiffers, ...report.staleInD1, ...report.openOnlyInD1.map((k) => `${k} D1 だけ open`)]),
  `流す文: ${stmts.length}（${chunks.length} 回に分ける）`,
].join("\n")
writeFileSync(join(out, "summary.txt"), summary + "\n")
console.log(summary)

if (apply) {
  if (stmts.length === 0) console.log("流す文が無い")
  else {
    const r = chunks.flatMap((c) => d1(remote, c.join("\n")))
    const changes = r.reduce((a: number, x: any) => a + (x.meta?.changes ?? 0), 0)
    writeFileSync(join(out, "apply.json"), JSON.stringify(r.map((x: any) => ({ success: x.success, changes: x.meta?.changes })), null, 0))
    console.log(`流した: 文 ${r.length}、入った行 ${changes}`)
  }
}
console.log(`証拠: ${out}`)
