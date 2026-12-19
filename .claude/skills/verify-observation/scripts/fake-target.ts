// Hook と watch の偽の宛先。hooks-local.sh、executions-local.sh、screens-local.sh が HOOK_TARGETS や YONABE_URL に向ける。受けた要求は、header と本文を受けたまま1行1件の JSON で LOG に追記する。
// 応え方は path の最後の区切りで決める。.json で終わる path には DIR の同じ名前のファイルを返す。
// 使い方: bun fake-target.ts <port> <log.jsonl> <dir>
import { appendFileSync } from "node:fs"
import { basename } from "node:path"

const [port, log, dir] = process.argv.slice(2)
if (!port || !log || !dir) {
  console.error("usage: bun fake-target.ts <port> <log.jsonl> <dir>")
  process.exit(2)
}

const seen = new Map<string, number>()
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => Response.json(body, { status, headers })

// Yonabe の POST /api/runs は、受け付けると 202 と run を返す。run の無い 202 を、いまの経路は失敗として記録する
function answerRuns(raw: string, nth: number): Response {
  const { repo, issue } = JSON.parse(raw)
  if (repo.endsWith("-s409")) return json(409, { error: "closed", code: "issue_closed" })
  return json(202, { run: { id: `r_fake${nth}`, repo, issue, state: "queued", branch: `yonabe/issue-${issue}-fake${nth}` } })
}

async function answer(mode: string, nth: number, authorization: string | null, raw: string, url: string): Promise<Response> {
  switch (mode) {
    case "s201":
      return json(201, { nth })
    case "s401-thrice":
      return nth <= 3 ? json(401, { error: "no" }) : json(202, { nth })
    case "echo":
      return new Response(raw, { headers: { "content-type": "application/json" } })
    // 応答に入った URL から、path に入れた秘密の値が伏せられるかを見る
    case "echo-url":
      return json(200, { nth, url })
    case "limit-once":
      return nth === 1 ? json(429, { error: "busy" }, { "retry-after": "600" }) : json(202, { nth })
    case "s401":
      return json(401, { error: "no" })
    case "s502":
      return json(502, { error: "bad gateway" })
    case "s429":
      return json(429, { error: "busy" })
    case "redirect":
      return new Response(null, { status: 302, headers: { location: "/landed/ok" } })
    case "hang-once":
      if (nth === 1) await Bun.sleep(120_000)
      return json(202, { nth })
    case "late":
      await Bun.sleep(15_000)
      return json(202, { nth })
    default:
      // executions に残る応答から秘密の値が伏せられるかを見るため、受けた値を返す
      return json(202, { nth, received: authorization })
  }
}

Bun.serve({
  port: Number(port),
  hostname: "127.0.0.1",
  idleTimeout: 200,
  async fetch(request) {
    const { pathname, search } = new URL(request.url)
    const raw = await request.text()
    const nth = (seen.get(pathname) ?? 0) + 1
    seen.set(pathname, nth)
    appendFileSync(log, `${JSON.stringify({ at: Date.now(), method: request.method, path: pathname + search, headers: Object.fromEntries(request.headers), raw })}\n`)
    if (pathname.endsWith(".json")) return new Response(Bun.file(`${dir}/${basename(pathname)}`), { headers: { "content-type": "application/json" } })
    return pathname === "/api/runs" ? answerRuns(raw, nth) : answer(basename(pathname), nth, request.headers.get("authorization"), raw, request.url)
  },
})
console.log(`fake target on ${port}`)
