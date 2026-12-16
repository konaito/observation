// /stats の確かめ用に、1つの repo（毎回違う名前）へ issue と PR の webhook を送り、期待する数字を JSON で出す。
// 期待値は下の表から手で数えた値で、src/server/stats.ts を使わない（同じ計算で答え合わせをしない）。
// 使い方: WEBHOOK_SECRET=... bun stats-fixtures.ts <webhook URL> <repo> <out.json> [--only pre|post]
//   --only pre は #1、#2、#5 だけ、--only post は残りだけを送る（マイグレーション前後に分けて送るとき）
import { signBody } from "../../../../src/server/github"

const [url, repo, out, flag, only] = process.argv.slice(2)
if (!url || !repo || !out || (flag && flag !== "--only") || (only && only !== "pre" && only !== "post")) {
  console.error("usage: bun stats-fixtures.ts <webhook URL> <repo> <out.json> [--only pre|post]")
  process.exit(2)
}
const secret = process.env.WEBHOOK_SECRET ?? ""
if (!secret) {
  console.error("WEBHOOK_SECRET が空")
  process.exit(2)
}

const MIN = 60_000
const now = Date.now()
// fixture の時刻は now の40日前から now までに置く。JST で日をまたぐと「今日」の行の期待値が割れるので、0:00〜1:30 は断る
const jstNow = new Date(now + 9 * 3600_000)
if (jstNow.getUTCHours() === 0 || (jstNow.getUTCHours() === 1 && jstNow.getUTCMinutes() < 30)) {
  console.error("JST 0:00〜1:30 は fixture が日をまたぐので走らせない")
  process.exit(3)
}
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z")
const at = (minAgo: number) => iso(now - minAgo * MIN)
const HUMAN = "obs-stats-human"
const BOT = "obs-stats-bot[bot]"

type Item = { n: number; kind: "issue" | "pr"; created: number; title: string }
type Delivery = { item: number; event: string; action: string; actor: string; body: Record<string, unknown> }

function target(it: Item, s: { state: string; updated: number; closed?: number; merged?: number }) {
  const common = {
    number: it.n,
    title: it.title,
    state: s.state,
    created_at: at(it.created),
    updated_at: at(s.updated),
    closed_at: s.closed === undefined ? null : at(s.closed),
    html_url: `https://github.com/${repo}/${it.kind === "pr" ? "pull" : "issues"}/${it.n}`,
    user: { login: HUMAN },
  }
  if (it.kind === "pr") return { ...common, merged: s.merged !== undefined, merged_at: s.merged === undefined ? null : at(s.merged) }
  return common
}
function delivery(it: Item, event: string, action: string, actor: string, s: Parameters<typeof target>[1]): Delivery {
  const base = { action, installation: { id: 1 }, repository: { full_name: repo, owner: { login: repo.split("/")[0] } }, sender: { login: actor } }
  const t = target(it, s)
  if (event === "pull_request") return { item: it.n, event, action, actor, body: { ...base, pull_request: t } }
  if (event === "issue_comment" && it.kind === "pr") {
    // PR へのコメントは issue の形で来て、merged_at は issue.pull_request に入る
    const { merged: _m, merged_at, ...rest } = t as Record<string, unknown>
    return { item: it.n, event, action, actor, body: { ...base, issue: { ...rest, pull_request: { url: "x", merged_at } }, comment: { body: "c" } } }
  }
  return { item: it.n, event, action, actor, body: { ...base, issue: t } }
}

// 分は now から何分前か。#1 は /stats の窓（最大30日）より前の40日前に作られ、今日 close された issue。
// 窓の中に置くと、手元 D1 の集計開始が古いときだけ「作成」に数えられて期待値が割れる
const OLD_MIN = 40 * 24 * 60
const I = (n: number, kind: Item["kind"], created: number): Item => ({ n, kind, created, title: `stats fixture ${n}` })
const it1 = I(1, "issue", OLD_MIN), it2 = I(2, "issue", 60), it3 = I(3, "issue", 50), it4 = I(4, "issue", 40)
const pr5 = I(5, "pr", 45), pr6 = I(6, "pr", 35), pr7 = I(7, "pr", 25)
const all: Delivery[] = [
  delivery(it1, "issues", "labeled", HUMAN, { state: "open", updated: 12 }),
  delivery(it1, "issues", "closed", HUMAN, { state: "closed", updated: 10, closed: 10 }),
  delivery(it2, "issues", "opened", HUMAN, { state: "open", updated: 60 }),
  delivery(it2, "issues", "closed", HUMAN, { state: "closed", updated: 30, closed: 30 }),
  delivery(it3, "issues", "opened", HUMAN, { state: "open", updated: 50 }),
  delivery(it4, "issues", "opened", HUMAN, { state: "open", updated: 40 }),
  delivery(it4, "issues", "closed", BOT, { state: "closed", updated: 20, closed: 20 }),
  delivery(pr5, "pull_request", "opened", HUMAN, { state: "open", updated: 45 }),
  delivery(pr5, "pull_request", "closed", HUMAN, { state: "closed", updated: 15, closed: 15, merged: 15 }),
  delivery(pr6, "pull_request", "opened", HUMAN, { state: "open", updated: 35 }),
  delivery(pr6, "pull_request", "closed", HUMAN, { state: "closed", updated: 5, closed: 5 }),
  delivery(pr7, "pull_request", "opened", HUMAN, { state: "open", updated: 25 }),
  delivery(pr7, "issue_comment", "created", BOT, { state: "open", updated: 3 }),
]
const PRE = new Set([1, 2, 5])
const send = all.filter((d) => (only === "pre" ? PRE.has(d.item) : only === "post" ? !PRE.has(d.item) : true))

for (const d of send) {
  const raw = JSON.stringify(d.body)
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": d.event,
      "x-github-delivery": crypto.randomUUID(),
      "x-hub-signature-256": await signBody(secret, raw),
    },
    body: raw,
  })
  const text = await res.text()
  console.log(res.status, d.event, d.action, `#${d.item}`, text)
  if (res.status !== 200 || !text.includes('"stored":true')) {
    console.error("FAIL: 積まれなかった")
    process.exit(1)
  }
}

// 期待値（repo で絞った /stats）。今日の JST の日付の行と、close までの時間（秒）
const today = jstNow.toISOString().slice(0, 10)
const expected = {
  repo,
  today,
  daily: { issue: { opened: 3, closed: 3 }, pr: { opened: 3, merged: 1, closed: 1 } },
  // issue: #1 は 40日-10分、#2 は 30分、#4 は 20分。中央値 30分、p90（3件の nearest rank は3番目）は #1
  duration: { issue: { n: 3, medianSec: 30 * 60, p90Sec: (OLD_MIN - 10) * 60 }, pr: { n: 1, medianSec: 30 * 60, p90Sec: 30 * 60 } },
  // 今日の終わり（いま）に open: issue #3、PR #7
  openToday: { issue: 1, pr: 1 },
  actors: { [HUMAN]: 11, [BOT]: 2 },
  repoRow: { events: 13, issueOpened: 3, issueClosed: 3, prOpened: 3, prMerged: 1, prClosed: 1, openIssue: 1, openPr: 1 },
}
await Bun.write(out, JSON.stringify(expected, null, 2))
console.log(`sent ${send.length} deliveries; expected -> ${out}`)
