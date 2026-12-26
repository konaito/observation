// action-local.sh の判定。偽の action が受けた要求（LOG）、D1 の action_requests、/item の HTML を、場合ごとの期待と突き合わせる。
// label は設定したラベルの名前。action でなければ、action という名前のラベル（default）が何も起こさないことも見る。
// 使い方: bun action-check.ts <RUN> <OUT> <log.jsonl> [label] [run のブランチの接頭辞]
import { readFileSync } from "node:fs"

const [run, out, log, label = "action", branchPrefix = "action"] = process.argv.slice(2)
const custom = label !== "action"
const rowsOf = (file: string): any[] => {
  const d = JSON.parse(readFileSync(`${out}/${file}`, "utf8"))
  // void db execute --json は [{"results":[行…]}] を返す
  return Array.isArray(d) && Array.isArray(d[0]?.results) ? d[0].results : d
}
const rows = rowsOf("d1-action-after.json")
const before = rowsOf("d1-action.json")
const calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
const posts = (mode: string) => calls.filter((c) => c.method === "POST" && c.body?.repo === `example/yb-${run}-${mode}`)
const row = (suffix: string) => rows.find((r) => r.delivery_id === `${run}-${suffix}`)
const rowBefore = (suffix: string) => before.find((r) => r.delivery_id === `${run}-${suffix}`)
const html = (mode: string) => readFileSync(`${out}/item-${mode}.html`, "utf8")

let failed = 0
function check(name: string, ok: boolean, detail: unknown) {
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${ok ? "" : JSON.stringify(detail)}`)
  if (!ok) failed++
}

type Want = { outcome: string | null; status?: number | null; attempts?: number; posts: number }
const cases: Record<string, Want> = {
  accept: { outcome: "accepted", status: 202, attempts: 1, posts: 1 },
  sender: { outcome: "skipped", posts: 0 },
  label: { outcome: null, posts: 0 },
  upper: { outcome: "accepted", status: 202, attempts: 1, posts: 1 },
  ...(custom ? { default: { outcome: null, posts: 0 } } : {}),
  closed: { outcome: "skipped", posts: 0 },
  foreign: { outcome: null, posts: 0 },
  s401: { outcome: "rejected", status: 401, attempts: 1, posts: 1 },
  s409: { outcome: "rejected", status: 409, attempts: 1, posts: 1 },
  s422: { outcome: "rejected", status: 422, attempts: 1, posts: 1 },
  s429: { outcome: "limited", status: 429, attempts: 1, posts: 1 },
  s500: { outcome: "failed", status: 500, attempts: 3, posts: 3 },
  s503: { outcome: "failed", status: 503, attempts: 3, posts: 3 },
  hang: { outcome: "failed", status: null, attempts: 3, posts: 3 },
  flaky: { outcome: "accepted", status: 202, attempts: 2, posts: 2 },
  done: { outcome: "accepted", status: 202, attempts: 1, posts: 1 },
}
for (const [mode, w] of Object.entries(cases)) {
  const r = rowBefore(mode)
  if (w.outcome === null) check(`${mode}: 行が無い`, !r, r)
  else {
    check(`${mode}: outcome=${w.outcome}`, r?.outcome === w.outcome, r)
    if (w.status !== undefined) check(`${mode}: http_status=${w.status}`, r?.http_status === w.status, r)
    if (w.attempts !== undefined) check(`${mode}: attempts=${w.attempts}`, r?.attempts === w.attempts, r)
    if (r?.outcome !== "accepted" && r?.outcome !== undefined) check(`${mode}: 理由がある`, typeof r?.reason === "string" && r.reason.length > 0, r)
  }
  check(`${mode}: 偽の action が受けた POST=${w.posts}`, posts(mode).length === w.posts, posts(mode).length)
  if (mode !== "label" && mode !== "default" && mode !== "foreign") {
    const outcomeAttr = w.outcome ? `data-outcome="${w.outcome}"` : null
    if (outcomeAttr) check(`${mode}: /item に ${outcomeAttr}`, html(mode).includes(outcomeAttr), "")
  }
}
check("label: /item に action の表が無い", !html("label").includes('data-testid="action-requests"'), "")
if (custom) check(`default: ラベル名が ${label} の設定では、action ラベルで /item に action の表が無い`, !html("default").includes('data-testid="action-requests"'), "")
// 設定した名前のラベルを送った場合（別のラベル、大文字、action のままの場合を除く）が、どれもその名前で送られている
const sentLabels = [...new Set(Object.keys(cases).filter((mode) => !["label", "upper", "default"].includes(mode)).map((mode) => JSON.parse(readFileSync(`${out}/payload-${mode === "sender" ? "other-sender" : mode}.json`, "utf8")).label.name))]
check(`送ったラベルは ${label}`, sentLabels.length === 1 && sentLabels[0] === label, sentLabels)

// 送った中身: Idempotency-Key は delivery、source は observation、Access と Bearer のヘッダがある
const a = posts("accept")[0]
check("accept: Idempotency-Key は delivery", a?.key === `${run}-accept`, a?.key)
check("accept: 本文", a?.body?.source === "observation" && a?.body?.issue > 0 && Object.keys(a?.body ?? {}).sort().join(",") === "issue,repo,source", a?.body)
check("accept: Access と Bearer", a?.hasAccessId && a?.hasAccessSecret && a?.bearer, a)
check("POST も GET も accept-language: ja", calls.some((c) => c.method === "GET") && calls.every((c) => c.lang === "ja"), calls.map((c) => [c.method, c.lang]))
// 断られた理由は日本語の文と code で残り、/item に出る
const reasons: Record<string, string> = {
  s401: "API トークンの形が違います（api_token_malformed）",
  s409: "は閉じた issue です（issue_closed）",
  s422: "GitHub のトークンがありません（github_token_missing）",
  s429: "順番待ちが上限（20件）に届いています（queue_full）",
  s503: "コンテナを止めている途中です（container_stopping）",
}
for (const [mode, text] of Object.entries(reasons)) {
  check(`${mode}: D1 の理由が日本語の文と code`, !!rowBefore(mode)?.reason?.endsWith(text), rowBefore(mode)?.reason)
  check(`${mode}: /item に同じ理由`, html(mode).includes(text), "")
}
// 同じ Key で送り直している（一時的な失敗）
check("s500: 3回とも同じ Key", posts("s500").every((c) => c.key === `${run}-s500`), posts("s500").map((c) => c.key))
// 間隔を伸ばしている（1秒、3秒）
const gaps = posts("s500").map((c, i, xs) => (i ? c.at - xs[i - 1].at : 0)).slice(1)
check("s500: 間隔 ≥1秒、≥3秒", gaps[0] >= 1000 && gaps[1] >= 3000 && gaps[1] > gaps[0], gaps)

// 付け直し: 新しい delivery で新しい Key。動いている間は 409 と今の run が返り、active として同じ run を結ぶ
const rl = posts("relabel")
check("relabel: POST 2回、Key が別", rl.length === 2 && rl[0].key === `${run}-relabel-1` && rl[1].key === `${run}-relabel-2`, rl.map((c) => c.key))
const r1 = row("relabel-1")
const r2 = row("relabel-2")
check("relabel: 1回目 accepted、2回目 active で同じ run", r1?.outcome === "accepted" && r2?.outcome === "active" && r2?.http_status === 409 && r1?.run_id && r1.run_id === r2?.run_id, { r1, r2 })
check("relabel: /item に2行", (html("relabel").match(/data-delivery=/g) ?? []).length === 2, "")

// PR の webhook で run に PR が結ばれ、画面にリンクが出る
check(`accept: run のブランチが ${branchPrefix}/ で始まる`, rowBefore("accept")?.branch?.startsWith(`${branchPrefix}/`) === true, rowBefore("accept")?.branch)
check("accept: PR #501 が結ばれた", row("accept")?.pr_number === 501, row("accept"))
check("accept: /item に PR のリンク", /data-testid="action-pr"><a href="https:\/\/github.com\/example\/yb-[^"]+\/pull\/501">/.test(html("accept")), "")
// done: 画面を開いたときに GET /api/runs/:id で読み直し、状態と PR を書き戻す
check("done: run_state=done と PR #99 を書き戻した", row("done")?.run_state === "done" && row("done")?.pr_number === 99, row("done"))
check("done: /item に data-run-state=done", html("done").includes('data-run-state="done"'), "")
check("done: GET /api/runs/:id を読んだ", calls.some((c) => c.method === "GET" && c.path === `/api/runs/${row("done")?.run_id}`), "")

console.log(failed ? `${failed} FAIL` : "ALL PASS")
process.exit(failed ? 1 : 0)
