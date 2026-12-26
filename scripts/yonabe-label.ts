// Yonabe に PR を頼むきっかけのラベルを repo に作る台本と、作る候補の一覧。ラベルは repo ごとに要る。
// ラベルの名前は、設定（observation.config.json）の yonabe.label で、無ければ yonabe。
//
//   bun scripts/yonabe-label.ts --list [--limit N]     候補: App が見えている repo のうち、アーカイブされておらず issue が使えるもの。
//                                                     push の新しい順に N 件（既定 30）。ラベルが既にあるかも出す。何も書かない
//   bun scripts/yonabe-label.ts <owner/repo> ...       ラベルを作る。既にある repo は上書きせずに飛ばす
//
// 一覧は GitHub App の installation token（scripts/lib/github-app.ts の環境変数）で読む。App には書き込みの権限が無いので、ラベルは自分の gh の認証で作る。
// Yonabe の API は repo の owner ごとに GitHub のトークンが要る。Yonabe の画面でその owner のトークンを足すまで 422 で断られる。
import { allowedAccounts, yonabeLabel } from "./lib/config"
import { appJwt, ghList, installationToken, installations } from "./lib/github-app"

const COLOR = "5319e7"
const DESCRIPTION = "付けると Yonabe が PR を出す（observation）"

const args = process.argv.slice(2)
const listing = args[0] === "--list"
const targets = args.filter((a) => !a.startsWith("--"))
if (!listing && (targets.length === 0 || targets.some((t) => !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(t)))) {
  console.error("usage: bun scripts/yonabe-label.ts --list [--limit N] | <owner/repo> ...")
  process.exit(2)
}
const LABEL = yonabeLabel()
const LABEL_PATH = encodeURIComponent(LABEL)

if (listing) {
  const limitIdx = args.indexOf("--limit")
  const limit = limitIdx >= 0 ? Number(args[limitIdx + 1]) : 30
  const allowed = allowedAccounts()
  const jwt = await appJwt()
  type Repo = { full_name: string; private: boolean; archived: boolean; has_issues: boolean; pushed_at: string | null; open_issues_count: number }
  const repos: { repo: Repo; token: string }[] = []
  for (const inst of await installations(jwt)) {
    if (!allowed.has(inst.account.login.toLowerCase())) continue
    const token = await installationToken(jwt, inst.id)
    const list = await ghList<Repo>(token, "https://api.github.com/installation/repositories?per_page=100", (p) => p.repositories)
    for (const r of list) if (!r.archived && r.has_issues) repos.push({ repo: r, token })
  }
  repos.sort((a, b) => (b.repo.pushed_at ?? "").localeCompare(a.repo.pushed_at ?? ""))
  console.log(`候補 ${repos.length} 件のうち push の新しい ${Math.min(limit, repos.length)} 件`)
  console.log(["repo", "公開", "最後の push", "open の issue と PR", `${LABEL} ラベル`].join("\t"))
  for (const { repo, token } of repos.slice(0, limit)) {
    const res = await fetch(`https://api.github.com/repos/${repo.full_name}/labels/${LABEL_PATH}`, {
      headers: { accept: "application/vnd.github+json", authorization: `token ${token}`, "user-agent": "observation" },
    })
    const has = res.status === 200 ? "あり" : res.status === 404 ? "なし" : `不明(${res.status})`
    console.log([repo.full_name, repo.private ? "private" : "public", repo.pushed_at ?? "", String(repo.open_issues_count), has].join("\t"))
  }
  process.exit(0)
}

let failed = 0
for (const repo of targets) {
  const seen = Bun.spawnSync(["gh", "api", `repos/${repo}/labels/${LABEL_PATH}`, "--silent"])
  if (seen.exitCode === 0) {
    console.log(`${repo}: ${LABEL} は既にある。上書きしない`)
    continue
  }
  const made = Bun.spawnSync(["gh", "label", "create", LABEL, "-R", repo, "--color", COLOR, "--description", DESCRIPTION])
  if (made.exitCode === 0) console.log(`${repo}: ${LABEL} を作った`)
  else {
    failed++
    console.error(`${repo}: ${LABEL} を作れない: ${made.stderr.toString().trim()}`)
  }
}
process.exit(failed ? 1 : 0)
