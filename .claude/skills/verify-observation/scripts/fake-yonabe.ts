// 偽の Yonabe（POST /api/runs と GET /api/runs/:id）。yonabe-local.sh が手元の開発サーバーの YONABE_URL に向ける。
// 応え方は送られた repo の名前の最後の「-」の後で決める（example/yb-<RUN>-s429 なら 429）。受けた要求は1行1件の JSON で LOG に追記する。
// 使い方: bun fake-yonabe.ts <port> <log.jsonl>
import { appendFileSync } from "node:fs"

const [portArg, log] = process.argv.slice(2)
if (!portArg || !log) {
  console.error("usage: bun fake-yonabe.ts <port> <log.jsonl>")
  process.exit(2)
}
const byKey = new Map<string, any>()
const byIssue = new Map<string, any>()
const runs = new Map<string, any>()
let seq = 0

function newRun(repo: string, issue: number) {
  seq++
  const id = `r_fake${String(seq).padStart(4, "0")}`
  const run = { id, repo, issue, state: "queued", branch: `yonabe/issue-${issue}-${id.slice(-6)}`, threadUrl: `http://fake.invalid/threads/x/${id}`, prNumber: null, prUrl: null, error: null }
  runs.set(id, run)
  return run
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

Bun.serve({
  port: Number(portArg),
  hostname: "127.0.0.1",
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url)
    const text = req.method === "POST" ? await req.text() : ""
    let body: any = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {}
    const entry = {
      at: Date.now(),
      method: req.method,
      path: url.pathname,
      key: req.headers.get("idempotency-key"),
      hasAccessId: !!req.headers.get("cf-access-client-id"),
      hasAccessSecret: !!req.headers.get("cf-access-client-secret"),
      bearer: (req.headers.get("authorization") ?? "").startsWith("Bearer yon_"),
      lang: req.headers.get("accept-language"),
      body,
    }
    appendFileSync(log, JSON.stringify(entry) + "\n")
    const refuse = (status: number, code: string, en: string, ja: string, extra = {}) => json(status, { error: entry.lang === "ja" ? ja : en, code, ...extra })

    const m = /^\/api\/runs\/(r_[A-Za-z0-9]+)$/.exec(url.pathname)
    if (req.method === "GET" && m) {
      const run = runs.get(m[1])
      // done で終わる repo の run は、読んだときに終わって PR が出ている
      if (run && run.repo.endsWith("-done")) Object.assign(run, { state: "done", prNumber: 99, prUrl: `https://github.com/${run.repo}/pull/99` })
      return run ? json(200, { run }) : json(404, { error: "no run" })
    }
    if (req.method !== "POST" || url.pathname !== "/api/runs") return json(404, { error: "no route" })
    if (!entry.hasAccessId || !entry.hasAccessSecret) return new Response("", { status: 302, headers: { location: "https://fake.cloudflareaccess.invalid/login" } })
    if (!entry.bearer) return refuse(401, "api_token_missing", "API token required", "API トークンがありません")
    const repo: string = body?.repo ?? ""
    const issue: number = body?.issue
    const mode = repo.split("-").pop() ?? ""
    const issueKey = `${repo}#${issue}`
    // 同じ Idempotency-Key の2回目は前の run を返す（本物と同じ）
    if (entry.key && byKey.has(entry.key)) return json(200, { run: byKey.get(entry.key) })
    switch (mode) {
      case "s401":
        return refuse(401, "api_token_malformed", "The API token is not in the right format", "API トークンの形が違います")
      case "s422":
        return refuse(422, "github_token_missing", "No GitHub token for example", "「example」に使う GitHub のトークンがありません")
      case "s429":
        return refuse(429, "queue_full", "The queue is full (20 runs)", "順番待ちが上限（20件）に届いています")
      case "s409":
        return refuse(409, "issue_closed", `#${issue} is closed`, `#${issue} は閉じた issue です`)
      case "s500":
        return json(500, { error: "internal" })
      case "s503":
        return refuse(503, "container_stopping", "The container is stopping", "コンテナを止めている途中です")
      case "flaky": {
        // 1回目だけ 502、2回目で受け付ける
        const n = (byIssue.get(`flaky:${issueKey}`) ?? 0) + 1
        byIssue.set(`flaky:${issueKey}`, n)
        if (n === 1) return json(502, { error: "bad gateway" })
        break
      }
      case "hang":
        // 応えずに待つ（Worker の1回の上限 7 秒より長く）
        await Bun.sleep(9_000)
        return json(504, { error: "late" })
    }
    // 動いている run がある issue は 409 と run（本物と同じ）
    const active = byIssue.get(issueKey)
    if (active && active.state !== "done") return refuse(409, "run_exists", `${repo}#${issue} already has a run in progress (${active.id})`, `${repo} の #${issue} はもう動いています（${active.id}）`, { run: active })
    const run = newRun(repo, issue)
    byIssue.set(issueKey, run)
    if (entry.key) byKey.set(entry.key, run)
    return json(202, { run })
  },
})
console.log(`fake yonabe on ${portArg}`)
