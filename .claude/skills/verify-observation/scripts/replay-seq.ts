export const SECRET = "replay-secret"

export const CONFIG = {
  name: "observation",
  allowedAccounts: ["example"],
  yonabe: { url: "https://yonabe.example.com", senders: ["example"] },
  repoAliases: [{ stored: "example/old-name", shown: "example/new-name" }],
  links: { defaultIssueRepo: "example/new-name", bareRefRepos: ["example/new-name"], ignoredPrefixes: ["oldtracker"] },
}

// 元の版（f89be27）は、設定の節 yonabe、yonabe という名前のラベル、yonabe/ で始まる run のブランチしか読まない。2つの版に同じ列を送るので、列はこの名前で作る。
// ラベルの名前を設定で変えられる版は、既定の名前が元の版と違う。その版には、列が送る名前を設定の label に書いて渡す
export const LABEL = "yonabe"
export const RUN_BRANCH_PREFIX = "yonabe"
export const configFor = (readsLabel: boolean) => (readsLabel ? { ...CONFIG, yonabe: { ...CONFIG.yonabe, label: LABEL } } : CONFIG)

export type Signing = "ok" | "bad" | "none" | "no-prefix"

export type Step = {
  name: string
  event?: string
  delivery?: string
  body: string
  sign: Signing
  chunked?: boolean
  waitAction?: boolean
  expect: { status: number; body?: string }
}

type Obj = Record<string, unknown>

const MIN = 60_000
const PAYLOAD_MAX_BYTES = 900 * 1024
const BODY_MAX_BYTES = 5 * 1024 * 1024

export function fixtureBase(startMs: number): number {
  return Math.floor((startMs - 70 * MIN) / MIN) * MIN
}

export function buildSteps(base: number): Step[] {
  const at = (h: number) => new Date(base + Math.round(h * 5 * MIN)).toISOString().replace(/\.\d{3}Z$/, "Z")
  const repository = (full: string) => ({ full_name: full, name: full.split("/")[1], owner: { login: full.split("/")[0] }, html_url: `https://github.com/${full}` })
  const inst = { id: 1 }
  const user = (login: string) => ({ login })

  type IssueOpt = { title: string; state?: string; updated: number; created?: number; closed?: number | null; labels?: string[]; assignees?: string[]; body?: string | null; author?: string; extra?: Obj }
  const issue = (full: string, n: number, o: IssueOpt) => ({
    number: n,
    title: o.title,
    state: o.state ?? "open",
    html_url: `https://github.com/${full}/issues/${n}`,
    user: user(o.author ?? "example"),
    labels: (o.labels ?? []).map((name) => ({ name })),
    assignees: (o.assignees ?? []).map((login) => ({ login })),
    body: o.body === undefined ? "本文" : o.body,
    created_at: at(o.created ?? 0),
    updated_at: at(o.updated),
    closed_at: o.closed === undefined || o.closed === null ? null : at(o.closed),
    ...o.extra,
  })

  type PrOpt = { title: string; state?: string; updated: number; created?: number; body: string | null; merged?: number; closed?: number; head?: string }
  const pr = (full: string, n: number, o: PrOpt) => ({
    number: n,
    title: o.title,
    state: o.state ?? "open",
    html_url: `https://github.com/${full}/pull/${n}`,
    user: user("example"),
    labels: [],
    assignees: [],
    body: o.body,
    created_at: at(o.created ?? 0),
    updated_at: at(o.updated),
    closed_at: o.closed === undefined ? null : at(o.closed),
    merged_at: o.merged === undefined ? null : at(o.merged),
    merged: o.merged !== undefined,
    head: { ref: o.head ?? `feature/${n}` },
    base: { ref: "main" },
  })

  const steps: Step[] = []
  let seq = 0
  const id = () => `rp-${String(++seq).padStart(2, "0")}`
  const add = (name: string, event: string | undefined, payload: Obj | string, expect: Step["expect"], opt: Partial<Step> = {}) => {
    const delivery = "delivery" in opt ? opt.delivery : id()
    if ("delivery" in opt) seq++
    steps.push({ name, event, delivery, body: typeof payload === "string" ? payload : JSON.stringify(payload), sign: "ok", expect, ...opt })
  }
  const stored = { status: 200, body: '"stored":true' }
  const foreign = { status: 202, body: '"reason":"account not allowed"' }
  const duplicate = { status: 200, body: '"reason":"duplicate delivery"' }
  const issues = (full: string, action: string, i: Obj, extra: Obj = {}, sender = "example") => ({
    action,
    installation: inst,
    repository: repository(full),
    sender: user(sender),
    issue: i,
    ...extra,
  })
  const pulls = (full: string, action: string, p: Obj, extra: Obj = {}) => ({ action, installation: inst, repository: repository(full), sender: user("example"), pull_request: p, ...extra })

  add("ping", "ping", { zen: "Keep it logically awesome.", hook_id: 1, hook: { type: "App", events: ["issues", "pull_request"] } }, stored)
  add("installation-example", "installation", { action: "created", installation: { id: 1, account: user("example") }, sender: user("example"), repositories: [{ full_name: "example/obs-replay" }] }, stored)
  add("installation-stranger", "installation", { action: "created", installation: { id: 9, account: user("stranger") }, sender: user("stranger"), repositories: [{ full_name: "stranger/obs-replay" }] }, foreign)
  add("installation-repositories-stranger", "installation_repositories", { action: "added", installation: { id: 9, account: user("stranger") }, sender: user("stranger"), repositories_added: [{ full_name: "stranger/other" }] }, foreign)
  add("issue-stranger", "issues", { action: "opened", installation: { id: 9 }, repository: repository("stranger/obs-replay"), sender: user("stranger"), issue: issue("stranger/obs-replay", 1, { title: "外の issue", updated: 1 }) }, foreign)
  add("no-account-not-ping", "meta", { action: "deleted", hook_id: 1, hook: { type: "App" } }, foreign)

  const R = "example/obs-replay"
  const title1 = '題 <b>esc</b> & "quote"'
  add("issue-opened", "issues", issues(R, "opened", issue(R, 1, { title: title1, updated: 1, created: 1, labels: ["bug"] })), stored)
  add("issue-labeled", "issues", issues(R, "labeled", issue(R, 1, { title: title1, updated: 2, created: 1, labels: ["bug", "wait"] }), { label: { name: "wait" } }), stored)
  add("issue-assigned", "issues", issues(R, "assigned", issue(R, 1, { title: title1, updated: 3, created: 1, labels: ["bug", "wait"], assignees: ["example"] }), { assignee: user("example") }), stored)
  add("issue-unlabeled", "issues", issues(R, "unlabeled", issue(R, 1, { title: title1, updated: 4, created: 1, labels: ["wait"], assignees: ["example"] }), { label: { name: "bug" } }), stored)
  add("issue-unassigned", "issues", issues(R, "unassigned", issue(R, 1, { title: title1, updated: 5, created: 1, labels: ["wait"] }), { assignee: user("example") }), stored)
  add("issue-labeled-late", "issues", issues(R, "labeled", issue(R, 1, { title: title1, updated: 2.5, created: 1, labels: ["bug", "wait", "late"], assignees: ["example"] }), { label: { name: "late" } }), stored)
  add("issue-comment", "issue_comment", issues(R, "created", issue(R, 1, { title: title1, updated: 6, created: 1, labels: ["wait"] }), { comment: { body: "コメント", user: user("example") } }), stored)
  add("issue-closed", "issues", issues(R, "closed", issue(R, 1, { title: title1, state: "closed", updated: 7, created: 1, closed: 7, labels: ["wait"] })), stored)
  add("issue-reopened", "issues", issues(R, "reopened", issue(R, 1, { title: title1, updated: 8, created: 1, closed: null, labels: ["wait"] })), stored)
  add("issue-edited", "issues", issues(R, "edited", issue(R, 1, { title: "題を変えた", updated: 9, created: 1, labels: ["wait"] }), { changes: { title: { from: title1 } } }), stored)

  const M = "example/obs-moved"
  add("transfer-source-opened", "issues", issues(R, "opened", issue(R, 2, { title: "移す issue", updated: 1, created: 1 })), stored)
  add(
    "transferred",
    "issues",
    issues(R, "transferred", issue(R, 2, { title: "移す issue", updated: 10, created: 1 }), {
      changes: { new_repository: repository(M), new_issue: issue(M, 7, { title: "移す issue", updated: 10, created: 1, labels: ["moved"] }) },
    }),
    stored,
  )
  add("closed-same-time-as-transfer", "issues", issues(R, "closed", issue(R, 2, { title: "移す issue", state: "closed", updated: 10, created: 1, closed: 10 })), stored)
  add("transfer-target-opened-late", "issues", issues(M, "opened", issue(M, 7, { title: "移した先の古い題", updated: 9.9, created: 1 })), stored)

  add("delete-source-opened", "issues", issues(R, "opened", issue(R, 3, { title: "消す issue", updated: 2, created: 2 })), stored)
  add("issue-deleted", "issues", issues(R, "deleted", issue(R, 3, { title: "消す issue", updated: 11, created: 2 })), stored)

  const OLD = "example/old-name"
  const NEW = "example/new-name"
  const openedBody = "Closes #4\r\nRefs example/other#9\r\nsee example/old-name#4"
  const bareRefs = "Closes example/new-name#4\nFixes #10\n#11\n- #16\noldtracker #12\nPR #13 と #14 の話\nhttps://github.com/example/new-name/issues/15"
  const prOpened = pulls(OLD, "opened", pr(OLD, 5, { title: "改名をまたぐ PR", updated: 2, created: 2, body: openedBody, head: "feature/rename" }))
  add("renamed-issue-opened", "issues", issues(OLD, "opened", issue(OLD, 4, { title: "改名前の issue", updated: 1, created: 1 })), stored)
  add("renamed-pr-opened", "pull_request", prOpened, stored)
  add(
    "renamed-pr-edited-add-refs",
    "pull_request",
    pulls(NEW, "edited", pr(NEW, 5, { title: "改名をまたぐ PR v2", updated: 3, created: 2, body: bareRefs, head: "feature/rename" }), {
      changes: { title: { from: "改名をまたぐ PR" }, body: { from: openedBody } },
    }),
    stored,
  )
  add("renamed-pr-edited-remove-refs", "pull_request", pulls(NEW, "edited", pr(NEW, 5, { title: "改名をまたぐ PR v2", updated: 4, created: 2, body: "参照を消した", head: "feature/rename" }), { changes: { body: { from: "Closes example/new-name#4" } } }), stored)
  add("renamed-pr-opened-late", "pull_request", prOpened, stored)
  add("renamed-pr-edited-closes", "pull_request", pulls(NEW, "edited", pr(NEW, 5, { title: "改名をまたぐ PR v2", updated: 5, created: 2, body: "Closes #4", head: "feature/rename" }), { changes: { body: { from: "参照を消した" } } }), stored)
  add(
    "review",
    "pull_request_review",
    pulls(NEW, "submitted", pr(NEW, 5, { title: "改名をまたぐ PR v2", updated: 6, created: 2, body: "Closes #4", head: "feature/rename" }), { review: { state: "approved", body: "LGTM", user: user("reviewer") } }),
    stored,
  )
  add(
    "review-comment",
    "pull_request_review_comment",
    pulls(NEW, "created", pr(NEW, 5, { title: "改名をまたぐ PR v2", updated: 6.5, created: 2, body: "Closes #4", head: "feature/rename" }), { comment: { body: "ここ", path: "a.ts", user: user("reviewer") } }),
    stored,
  )
  add(
    "pr-comment",
    "issue_comment",
    issues(NEW, "created", issue(NEW, 5, { title: "改名をまたぐ PR v2", updated: 7, created: 2, body: "Closes #4", extra: { pull_request: { url: `https://api.github.com/repos/${NEW}/pulls/5`, merged_at: null } } }), {
      comment: { body: "PR へのコメント", user: user("reviewer") },
    }),
    stored,
  )
  add("pr-merged", "pull_request", pulls(NEW, "closed", pr(NEW, 5, { title: "改名をまたぐ PR v2", state: "closed", updated: 8, created: 2, body: "Closes #4", merged: 8, closed: 8, head: "feature/rename" })), stored)
  add("renamed-issue-closed", "issues", issues(NEW, "closed", issue(NEW, 4, { title: "改名前の issue", state: "closed", updated: 8, created: 1, closed: 8 })), stored)
  add("renamed-pr-bare-refs", "pull_request", pulls(NEW, "opened", pr(NEW, 6, { title: "番号だけの参照", updated: 9, created: 9, body: bareRefs })), stored)

  const refs = (from: number, n: number) => Array.from({ length: n }, (_, i) => `Fixes ${R}#${from + i}`).join("\n")
  add("pr-20-refs", "pull_request", pulls(R, "opened", pr(R, 20, { title: "参照の多い PR", updated: 3, created: 3, body: refs(101, 20) })), stored)
  add("pr-17-refs", "pull_request", pulls(R, "edited", pr(R, 20, { title: "参照の多い PR", updated: 4, created: 3, body: `${refs(101, 17)}\n文の途中の ${R}#200 も` })), stored)
  add("pr-null-body", "pull_request", pulls(R, "opened", pr(R, 21, { title: "本文の無い PR", updated: 5, created: 5, body: null })), stored)
  add("pr-closed-unmerged", "pull_request", pulls(R, "closed", pr(R, 21, { title: "本文の無い PR", state: "closed", updated: 6, created: 5, body: null, closed: 6 })), stored)
  add("bot-issue-opened", "issues", issues(R, "opened", issue(R, 22, { title: "bot の issue", updated: 7, created: 7, author: "dependabot[bot]" }), {}, "dependabot[bot]"), stored)

  const resent = steps.find((s) => s.name === "issue-opened")!
  add("duplicate", resent.event, resent.body, duplicate, { delivery: resent.delivery })
  add("duplicate-other-body", "issues", issues(R, "edited", issue(R, 1, { title: "再送で違う本文", updated: 12, created: 1 })), duplicate, { delivery: resent.delivery })
  const probe = (n: number) => JSON.stringify(issues(R, "opened", issue(R, n, { title: `断られる ${n}`, updated: 1, created: 1 })))
  add("bad-signature", "issues", probe(40), { status: 401, body: '"error":"bad signature"' }, { sign: "bad" })
  add("unsigned", "issues", probe(40), { status: 401, body: '"error":"bad signature"' }, { sign: "none" })
  add("signature-without-prefix", "issues", probe(40), { status: 401, body: '"error":"bad signature"' }, { sign: "no-prefix" })
  add("unsigned-without-delivery", "issues", probe(40), { status: 401, body: '"error":"bad signature"' }, { sign: "none", delivery: undefined })
  add("no-delivery-header", "issues", probe(40), { status: 400, body: '"error":"missing delivery or event header"' }, { delivery: undefined })
  add("no-event-header", undefined, probe(40), { status: 400, body: '"error":"missing delivery or event header"' })
  add("not-json", "issues", "not json", { status: 400, body: '"error":"bad json"' })
  add("not-json-without-delivery", "issues", "not json", { status: 400, body: '"error":"missing delivery or event header"' }, { delivery: undefined })
  add("stranger-with-stored-delivery", "issues", { action: "opened", installation: { id: 9 }, repository: repository("stranger/obs-replay"), sender: user("stranger"), issue: issue("stranger/obs-replay", 2, { title: "x", updated: 1 }) }, foreign, {
    delivery: resent.delivery,
  })
  // content-length が5MBを超える要求には、手元の開発サーバーが 413 でなく 500（fetch failed と一時ディレクトリのパスつきのスタック）を返す。本文を読んだ後の上限で見るため chunked で送る
  add("over-5mb", "issues", padded(R, 43, BODY_MAX_BYTES + 1, at), { status: 413, body: '"error":"too large"' }, { chunked: true })
  add("over-5mb-unsigned", "issues", padded(R, 43, BODY_MAX_BYTES + 1, at), { status: 413, body: '"error":"too large"' }, { chunked: true, sign: "none" })
  add("payload-900kb", "issues", padded(R, 41, PAYLOAD_MAX_BYTES, at), stored)
  add("payload-over-900kb", "issues", padded(R, 42, PAYLOAD_MAX_BYTES + 1, at), stored)

  const Y = "example/rp-action"
  const labeled = (full: string, n: number, o: { label: string; labels: string[]; state?: string; updated: number; sender?: string; extra?: Obj }) =>
    issues(full, "labeled", issue(full, n, { title: `action ${n}`, updated: o.updated, created: 1, state: o.state, labels: o.labels, extra: o.extra }), { label: { name: o.label } }, o.sender ?? "example")
  add("action-issue-opened", "issues", issues(Y, "opened", issue(Y, 30, { title: "action 30", updated: 1, created: 1 })), stored)
  add("action-labeled", "issues", labeled(Y, 30, { label: LABEL, labels: [LABEL], updated: 2 }), stored, { waitAction: true })
  const actionLabeled = steps[steps.length - 1]
  add("action-labeled-resend", actionLabeled.event, actionLabeled.body, duplicate, { delivery: actionLabeled.delivery })
  add("action-other-sender", "issues", labeled(Y, 31, { label: LABEL, labels: [LABEL], updated: 2, sender: "someone" }), stored)
  add("action-closed-issue", "issues", labeled(Y, 32, { label: LABEL, labels: [LABEL], updated: 2, state: "closed" }), stored)
  add("action-on-pr", "issues", labeled(Y, 36, { label: LABEL, labels: [LABEL], updated: 2, extra: { pull_request: { url: `https://api.github.com/repos/${Y}/pulls/36` } } }), stored)
  add("action-other-label", "issues", labeled(Y, 30, { label: "bug", labels: [LABEL, "bug"], updated: 3 }), stored)
  add("action-rejected", "issues", labeled("example/rp-s422", 33, { label: LABEL, labels: [LABEL], updated: 2 }), stored, { waitAction: true })
  add("action-done", "issues", labeled("example/rp-done", 34, { label: LABEL, labels: [LABEL], updated: 2 }), stored, { waitAction: true })
  add("action-pr-opened", "pull_request", pulls(Y, "opened", pr(Y, 35, { title: "action の PR", updated: 4, created: 4, body: "Closes #30", head: FIRST_FAKE_RUN_BRANCH(30) })), stored)
  return steps
}

export const FIRST_FAKE_RUN_BRANCH = (issue: number) => `${RUN_BRANCH_PREFIX}/issue-${issue}-ke0001`

function padded(full: string, n: number, bytes: number, at: (h: number) => string): string {
  const make = (pad: string) =>
    JSON.stringify({
      action: "opened",
      installation: { id: 1 },
      repository: { full_name: full, name: full.split("/")[1], owner: { login: full.split("/")[0] } },
      sender: { login: "example" },
      issue: { number: n, title: `大きい本文 ${bytes}`, state: "open", html_url: `https://github.com/${full}/issues/${n}`, user: { login: "example" }, labels: [], assignees: [], body: pad, created_at: at(1), updated_at: at(1), closed_at: null },
    })
  const fill = bytes - Buffer.byteLength(make(""))
  if (fill < 0) throw new Error(`padded: ${bytes} は骨組みより小さい`)
  const out = make("x".repeat(fill))
  if (Buffer.byteLength(out) !== bytes) throw new Error(`padded: ${Buffer.byteLength(out)} != ${bytes}`)
  return out
}

export const GETS = [
  "/",
  "/?state=open",
  "/?state=all",
  "/?state=bogus",
  "/item?repo=example/obs-replay&number=1",
  "/item?repo=example/obs-replay&number=2",
  "/item?repo=example/obs-moved&number=7",
  "/item?repo=example/obs-replay&number=3",
  "/item?repo=example/new-name&number=4",
  "/item?repo=example/new-name&number=5",
  "/item?repo=example/old-name&number=5",
  "/item?repo=example/new-name&number=6",
  "/item?repo=example/obs-replay&number=20",
  "/item?repo=example/obs-replay&number=21",
  "/item?repo=example/obs-replay&number=22",
  "/item?repo=example/obs-replay&number=42",
  "/item?repo=example/rp-action&number=30",
  "/item?repo=example/rp-action&number=31",
  "/item?repo=example/rp-action&number=32",
  "/item?repo=example/rp-action&number=36",
  "/item?repo=example/rp-s422&number=33",
  "/item?repo=example/rp-done&number=34",
  "/item?repo=example/rp-done&number=34",
  "/item?repo=stranger/obs-replay&number=1",
  "/item?repo=example/obs-replay&number=0",
  "/item",
  "/stats",
  "/stats?repo=example/obs-replay",
  "/stats?repo=example/new-name",
  "/stats?repo=example/none",
  "/api/items",
  "/api/items?kind=all&state=all",
  "/api/items?kind=all&state=all&body=1",
  "/api/items?label=wait",
  "/api/items?label=bug&label=wait",
  "/api/items?assignee=example&state=all",
  "/api/items?state=transferred",
  "/api/items?state=deleted",
  "/api/items?kind=pr&state=merged",
  "/api/items?repo=example/old-name&kind=all&state=all",
  "/api/items?repo=example/new-name,example/obs-moved&kind=all&state=all",
  "/api/items?kind=all&state=all&limit=2",
  "/api/items?state=bad",
  "/api/items?kind=bad",
  "/api/items?limit=0",
  "/api/items?repo=bad",
  "/api/links?issue=4",
  "/api/links?issue=4&repo=example/old-name",
  "/api/links?issue=10",
  "/api/links?issue=11",
  "/api/links?issue=12",
  "/api/links?issue=13",
  "/api/links?issue=14",
  "/api/links?issue=15",
  "/api/links?issue=16",
  "/api/links?issue=9&repo=example/other",
  "/api/links?issue=101&repo=example/obs-replay",
  "/api/links?issue=118&repo=example/obs-replay",
  "/api/links?issue=200&repo=example/obs-replay",
  "/api/links?issue=30&repo=example/rp-action",
  "/api/links?pr=example/new-name%235",
  "/api/links?pr=example/old-name%235",
  "/api/links?pr=example/new-name%236",
  "/api/links?pr=example/obs-replay%2320",
  "/api/links?pr=example/obs-replay%2321",
  "/api/links?issue=abc",
  "/api/links?pr=bad",
  "/api/links",
  "/webhook/github",
  "/nope",
]

/** formerName は、名前を変える前の表の名前。元の版の D1 にはこの名前である */
export const TABLES: { name: string; order: string; formerName?: string }[] = [
  { name: "events", order: "id" },
  { name: "items", order: "key" },
  { name: "item_meta", order: "key" },
  { name: "links", order: "pr_repo, pr_number, issue_repo, issue_number" },
  { name: "foreign_installations", order: "id" },
  { name: "action_requests", order: "delivery_id", formerName: "yonabe_requests" },
]

export function d1Checks(steps: Step[]): { name: string; sql: string; expect: unknown[] }[] {
  const d = (name: string) => {
    const s = steps.find((x) => x.name === name)
    if (!s?.delivery) throw new Error(`d1Checks: ${name} の delivery が無い`)
    return s.delivery
  }
  const list = (names: string[]) => names.map((n) => `'${d(n)}'`).join(",")
  return [
    {
      name: "900KB ちょうどは本文を残し、超えると null",
      sql: "SELECT delivery_id, payload IS NOT NULL AS kept, payload_bytes FROM events WHERE payload_bytes > 900000 ORDER BY id",
      expect: [
        { delivery_id: d("payload-900kb"), kept: 1, payload_bytes: 921600 },
        { delivery_id: d("payload-over-900kb"), kept: 0, payload_bytes: 921601 },
      ],
    },
    {
      name: "断った webhook は events に無い",
      sql: `SELECT count(*) AS n FROM events WHERE delivery_id IN (${list(["installation-stranger", "installation-repositories-stranger", "issue-stranger", "no-account-not-ping", "bad-signature", "unsigned", "signature-without-prefix", "no-event-header", "not-json", "over-5mb", "over-5mb-unsigned"])})`,
      expect: [{ n: 0 }],
    },
    {
      name: "許可していないアカウントは installation だけ foreign_installations に残る",
      sql: "SELECT delivery_id, event, action, account_login, installation_id FROM foreign_installations ORDER BY id",
      expect: [
        { delivery_id: d("installation-stranger"), event: "installation", action: "created", account_login: "stranger", installation_id: 9 },
        { delivery_id: d("installation-repositories-stranger"), event: "installation_repositories", action: "added", account_login: "stranger", installation_id: 9 },
      ],
    },
    {
      name: "参照17件の PR は links が17行",
      sql: "SELECT count(*) AS n, min(issue_number) AS lo, max(issue_number) AS hi FROM links WHERE pr_repo = 'example/obs-replay' AND pr_number = 20 AND kind = 'closes'",
      expect: [{ n: 17, lo: 101, hi: 117 }],
    },
    {
      name: "改名した repo の PR は旧名で1行",
      sql: "SELECT pr_repo, pr_number, issue_repo, issue_number, kind FROM links WHERE pr_number = 5 ORDER BY issue_repo, issue_number",
      expect: [{ pr_repo: "example/old-name", pr_number: 5, issue_repo: "example/old-name", issue_number: 4, kind: "closes" }],
    },
    {
      name: "番号だけの参照は bareRefRepos の repo で読み、ignoredPrefixes と PR の後の番号は読まない",
      sql: "SELECT issue_repo, issue_number, kind FROM links WHERE pr_repo = 'example/old-name' AND pr_number = 6 ORDER BY issue_number",
      expect: [
        { issue_repo: "example/old-name", issue_number: 4, kind: "closes" },
        { issue_repo: "example/old-name", issue_number: 10, kind: "closes" },
        { issue_repo: "example/old-name", issue_number: 11, kind: "refs" },
        { issue_repo: "example/old-name", issue_number: 14, kind: "mention" },
        { issue_repo: "example/old-name", issue_number: 15, kind: "mention" },
        { issue_repo: "example/old-name", issue_number: 16, kind: "refs" },
      ],
    },
    {
      name: "transferred と同じ時刻の closed は transferred のまま、遅れた opened は移し先を上書きしない",
      sql: "SELECT key, state, title FROM items WHERE key IN ('example/obs-replay#2', 'example/obs-moved#7') ORDER BY key",
      expect: [
        { key: "example/obs-moved#7", state: "open", title: "移す issue" },
        { key: "example/obs-replay#2", state: "transferred", title: "移す issue" },
      ],
    },
    {
      name: "遅れた labeled は item_meta を戻さない",
      sql: "SELECT i.state, i.title, m.labels, m.assignees FROM items i JOIN item_meta m ON m.key = i.key WHERE i.key = 'example/obs-replay#1'",
      expect: [{ state: "open", title: "題を変えた", labels: '["wait"]', assignees: "[]" }],
    },
    {
      name: "merged と deleted",
      sql: "SELECT key, state FROM items WHERE key IN ('example/old-name#5', 'example/obs-replay#3', 'example/obs-replay#21') ORDER BY key",
      expect: [
        { key: "example/obs-replay#21", state: "closed" },
        { key: "example/obs-replay#3", state: "deleted" },
        { key: "example/old-name#5", state: "merged" },
      ],
    },
    {
      name: "action ラベル",
      sql: "SELECT delivery_id, repo, number, outcome, http_status, attempts, run_id, run_state, branch, pr_number FROM action_requests ORDER BY delivery_id",
      expect: [
        { delivery_id: d("action-labeled"), repo: "example/rp-action", number: 30, outcome: "accepted", http_status: 202, attempts: 1, run_id: "r_fake0001", run_state: "queued", branch: FIRST_FAKE_RUN_BRANCH(30), pr_number: 35 },
        { delivery_id: d("action-other-sender"), repo: "example/rp-action", number: 31, outcome: "skipped", http_status: null, attempts: 0, run_id: null, run_state: null, branch: null, pr_number: null },
        { delivery_id: d("action-closed-issue"), repo: "example/rp-action", number: 32, outcome: "skipped", http_status: null, attempts: 0, run_id: null, run_state: null, branch: null, pr_number: null },
        { delivery_id: d("action-on-pr"), repo: "example/rp-action", number: 36, outcome: "skipped", http_status: null, attempts: 0, run_id: null, run_state: null, branch: null, pr_number: null },
        { delivery_id: d("action-rejected"), repo: "example/rp-s422", number: 33, outcome: "rejected", http_status: 422, attempts: 1, run_id: null, run_state: null, branch: null, pr_number: null },
        { delivery_id: d("action-done"), repo: "example/rp-done", number: 34, outcome: "accepted", http_status: 202, attempts: 1, run_id: "r_fake0002", run_state: "done", branch: `${RUN_BRANCH_PREFIX}/issue-34-ke0002`, pr_number: 99 },
      ],
    },
  ]
}
