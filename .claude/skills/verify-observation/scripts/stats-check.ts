// stats-extract.js で読んだ /stats の数字を、stats-fixtures.ts の期待値と突き合わせる。合わなければ終了コード1
// 使い方: bun stats-check.ts <expected.json> <browser-stats.json>
const [expFile, gotFile] = process.argv.slice(2)
if (!expFile || !gotFile) {
  console.error("usage: bun stats-check.ts <expected.json> <browser-stats.json>")
  process.exit(2)
}
const exp = await Bun.file(expFile).json()
// agent-browser eval は文字列を JSON の文字列として出すので、2回読む
let got: any = JSON.parse(await Bun.file(gotFile).text())
if (typeof got === "string") got = JSON.parse(got)

const fails: string[] = []
const eq = (label: string, a: unknown, b: unknown) => {
  const ok = JSON.stringify(a) === JSON.stringify(b)
  console.log(`${ok ? "ok  " : "FAIL"} ${label}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`)
  if (!ok) fails.push(label)
}

eq("絞り込みの repo", got.filter, exp.repo)
const d = got.daily.find((r: any) => r.day === exp.today)
eq("日ごと（今日）", d && { io: d["issue-opened"], ic: d["issue-closed"], po: d["pr-opened"], pm: d["pr-merged"], pc: d["pr-closed"] }, {
  io: exp.daily.issue.opened, ic: exp.daily.issue.closed, po: exp.daily.pr.opened, pm: exp.daily.pr.merged, pc: exp.daily.pr.closed,
})
for (const k of ["issue", "pr"] as const) {
  const r = got.durations.find((x: any) => x.kind === k)
  eq(`close までの時間（${k}）`, r && { n: r.n, medianSec: r.medianSec, p90Sec: r.p90Sec }, exp.duration[k])
  eq(`少ない印（${k}）`, r?.few, "true")
}
const o = got.open.find((r: any) => r.day === exp.today)
eq("open の残り（今日）", o && { issue: o.issue, pr: o.pr }, exp.openToday)
const rr = got.repos.find((r: any) => r.repo === exp.repo)
const e = exp.repoRow
eq("repo の行", rr && { events: rr.events, io: rr["issue-opened"], ic: rr["issue-closed"], po: rr["pr-opened"], pm: rr["pr-merged"], pc: rr["pr-closed"], oi: rr["open-issue"], op: rr["open-pr"] }, {
  events: e.events, io: e.issueOpened, ic: e.issueClosed, po: e.prOpened, pm: e.prMerged, pc: e.prClosed, oi: e.openIssue, op: e.openPr,
})
for (const [actor, n] of Object.entries(exp.actors)) {
  const a = got.actors.find((x: any) => x.actor === actor)
  eq(`actor ${actor} の計`, a?.total, n)
  eq(`actor ${actor} の bot 印`, a?.bot, actor.endsWith("[bot]") ? "true" : "false")
}
if (fails.length) {
  console.log(`FAIL: ${fails.join("、")}`)
  process.exit(1)
}
console.log("PASS stats")
