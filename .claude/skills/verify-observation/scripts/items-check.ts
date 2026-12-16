// /api/items と item_meta、issues.transferred、番号だけの参照を読まない repo の links を、手元の開発サーバーに署名つき webhook を送って確かめる。
// 使い方: bun items-check.ts <BASE> <SECRET> <OUT_DIR>。1件でも外れたら終了コード1。結果は <OUT_DIR>/items.txt に残す。
import { appendFileSync } from "node:fs"
import { join } from "node:path"
import { signBody } from "../../../../src/server/github"

const [base, secret, out] = process.argv.slice(2)
if (!base || !secret || !out) throw new Error("usage: bun items-check.ts <BASE> <SECRET> <OUT_DIR>")
const log = join(out, "items.txt")
const RUN = `${Date.now().toString(36)}-${process.pid.toString(36)}`
const REPO = `example/obs-items-${RUN}`
const MOVED = `example/obs-moved-${RUN}`
let failed = 0

function note(s: string) {
  appendFileSync(log, s + "\n")
  console.log(s)
}
function check(name: string, ok: boolean, detail: unknown) {
  if (!ok) failed++
  note(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` ${JSON.stringify(detail).slice(0, 600)}`}`)
}

async function send(event: string, payload: object) {
  const body = JSON.stringify(payload)
  const res = await fetch(`${base}/webhook/github`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-github-event": event, "x-github-delivery": crypto.randomUUID(), "x-hub-signature-256": await signBody(secret, body) },
    body,
  })
  const text = await res.text()
  note(`POST ${event}.${(payload as any).action} ${res.status} ${text}`)
  if (res.status !== 200) failed++
}
async function get(path: string): Promise<{ status: number; json: any }> {
  const res = await fetch(base + path)
  const text = await res.text()
  note(`GET ${path} ${res.status} ${text.slice(0, 400)}`)
  try {
    return { status: res.status, json: JSON.parse(text) }
  } catch {
    return { status: res.status, json: null }
  }
}

const repoObj = (full: string) => ({ full_name: full, owner: { login: full.split("/")[0] } })
const issue = (repo: string, n: number, updated: string, extra: object = {}) => ({
  number: n,
  title: `items の確認 ${n}`,
  state: "open",
  updated_at: updated,
  created_at: "2026-12-15T00:00:00Z",
  closed_at: null,
  html_url: `https://github.com/${repo}/issues/${n}`,
  user: { login: "example" },
  labels: [],
  assignees: [],
  body: `本文 ${n}`,
  ...extra,
})
const hook = (action: string, repo: string, iss: object, more: object = {}) => ({
  action,
  installation: { id: 1 },
  repository: repoObj(repo),
  sender: { login: "example" },
  issue: iss,
  ...more,
})
const keys = (j: any) => (j?.items ?? []).map((i: any) => `${i.repo}#${i.number}`)

// 1. ラベルと assignee 付きの opened。label と assignee で絞れる
await send("issues", hook("opened", REPO, issue(REPO, 1, "2026-12-15T01:00:00Z", { labels: [{ name: "wait" }, { name: "docs" }], assignees: [{ login: "example" }] })))
await send("issues", hook("opened", REPO, issue(REPO, 2, "2026-12-15T01:00:00Z", { labels: [{ name: "check-due" }] })))
let r = await get(`/api/items?repo=${REPO}&label=wait`)
check("label=wait が #1 だけを返す", r.status === 200 && JSON.stringify(keys(r.json)) === JSON.stringify([`${REPO}#1`]), r.json)
check("labels と assignees が配列で返る", JSON.stringify(r.json?.items?.[0]?.labels) === '["wait","docs"]' && JSON.stringify(r.json?.items?.[0]?.assignees) === '["example"]', r.json)
check("body は既定で返さない", r.json?.items?.[0] && !("body" in r.json.items[0]), r.json)
r = await get(`/api/items?repo=${REPO}&label=wait&label=docs&assignee=example&body=1`)
check("label を2つと assignee で絞り、body=1 で本文を返す", keys(r.json).length === 1 && r.json.items[0].body === "本文 1", r.json)
r = await get(`/api/items?repo=${REPO}&assignee=someone-else`)
check("assignee が違えば0件", r.json?.count === 0, r.json)

// 2. unlabeled（新しい updated_at）で wait が外れる。古い delivery（wait 付き）が遅れて届いても戻らない
await send("issues", hook("unlabeled", REPO, issue(REPO, 1, "2026-12-15T02:00:00Z", { labels: [{ name: "docs" }] })))
await send("issues", hook("labeled", REPO, issue(REPO, 1, "2026-12-15T01:30:00Z", { labels: [{ name: "wait" }, { name: "docs" }] })))
r = await get(`/api/items?repo=${REPO}&label=wait`)
check("unlabeled の後は wait で出ず、遅れた古い labeled でも戻らない", r.json?.count === 0, r.json)

// 3. transferred: 元の行は transferred、移し先の行は open。同じ updated_at の遅れた delivery でも元の行は open に戻らない
const before = issue(REPO, 2, "2026-12-15T03:00:00Z", { labels: [{ name: "check-due" }] })
const moved = issue(MOVED, 7, "2026-12-15T03:00:02Z", { labels: [{ name: "check-due" }], assignees: [{ login: "example" }] })
await send("issues", hook("transferred", REPO, before, { changes: { new_repository: repoObj(MOVED), new_issue: moved } }))
await send("issues", hook("status_changed", REPO, before))
r = await get(`/api/items?repo=${REPO}&state=open`)
check("移した元の #2 は state=open に出ない", !keys(r.json).includes(`${REPO}#2`), r.json)
r = await get(`/api/items?repo=${REPO}&state=transferred`)
check("移した元の #2 は state=transferred に出る", JSON.stringify(keys(r.json)) === JSON.stringify([`${REPO}#2`]), r.json)
r = await get(`/api/items?repo=${MOVED}&label=check-due&assignee=example`)
check("移し先の #7 が open で、ラベルと assignee 付きで出る", JSON.stringify(keys(r.json)) === JSON.stringify([`${MOVED}#7`]) && r.json.items[0].state === "open", r.json)

// 4. 複数の repo、state=all、kind、limit と truncated
r = await get(`/api/items?repo=${REPO},${MOVED}&state=all&limit=2`)
check("repo をカンマで2つ、state=all、limit=2 で truncated", r.json?.count === 2 && r.json?.truncated === true, r.json)
r = await get(`/api/items?repo=${REPO}&kind=pr`)
check("kind=pr は0件", r.json?.count === 0, r.json)

// 5. 改名した repo。example/new-name で届いた issue を、repo=example/old-name でも example/new-name でも引け、名前は example/new-name で返る
const N = 900000 + Math.floor(Math.random() * 99999)
await send("issues", hook("opened", "example/new-name", issue("example/new-name", N, "2026-12-15T04:00:00Z", { labels: [{ name: `obs-${RUN}` }] })))
const a = await get(`/api/items?repo=example/new-name&label=obs-${RUN}`)
const b = await get(`/api/items?repo=example/old-name&label=obs-${RUN}`)
check("改名した repo は新旧どちらの名前でも同じ1件で、example/new-name の名前で返る", a.json?.count === 1 && JSON.stringify(a.json) === JSON.stringify(b.json) && a.json.items[0].repo === "example/new-name", [a.json, b.json])

// 6. BARE_REF_REPOS に無い repo の PR の Closes #N は同じ repo の issue を指す
await send("pull_request", {
  action: "opened",
  installation: { id: 1 },
  repository: repoObj(REPO),
  sender: { login: "example" },
  pull_request: { number: 3, title: "直す", state: "open", updated_at: "2026-12-15T05:00:00Z", created_at: "2026-12-15T05:00:00Z", html_url: `https://github.com/${REPO}/pull/3`, user: { login: "example" }, labels: [], body: "Closes #1\nRefs example/new-name#12" },
})
r = await get(`/api/links?issue=1&repo=${REPO}`)
check("別の repo の PR の Closes #1 が同じ repo の issue #1 を指す", r.json?.prs?.length === 1 && r.json.prs[0].kind === "closes" && r.json.prs[0].number === 3, r.json)
r = await get(`/api/links?pr=${REPO}%233`)
// 並びは保存名（example/old-name）の順
check("その PR が example/new-name#12 も refs で指す", JSON.stringify(r.json?.issues) === JSON.stringify([{ repo: REPO, number: 1, kind: "closes" }, { repo: "example/new-name", number: 12, kind: "refs" }]), r.json)

// 7. 参照の多い PR。D1 の1文の束縛パラメータは100までなので、links を1文で入れると17行以上で落ちる
await send("pull_request", {
  action: "opened",
  installation: { id: 1 },
  repository: repoObj(REPO),
  sender: { login: "example" },
  pull_request: { number: 4, title: "参照の多い PR", state: "open", updated_at: "2026-12-15T06:00:00Z", created_at: "2026-12-15T06:00:00Z", html_url: `https://github.com/${REPO}/pull/4`, user: { login: "example" }, labels: [], body: Array.from({ length: 40 }, (_, i) => `Refs #${100 + i}`).join("\n") },
})
r = await get(`/api/links?pr=${REPO}%234`)
check("参照が40件の PR の links が40行入る", r.json?.issues?.length === 40, r.json?.issues?.length)

// 8. 引数の誤りは 400
for (const p of ["state=nope", "kind=x", "limit=0", "limit=3000", "repo=nope"]) {
  r = await get(`/api/items?${p}`)
  check(`${p} は 400`, r.status === 400, r.json)
}

note(failed === 0 ? `PASS items ${RUN}` : `FAIL items ${failed} 件`)
process.exit(failed === 0 ? 0 : 1)
