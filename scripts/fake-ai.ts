// 偽の AI。Anthropic の POST /v1/messages の形で答える。設定の ai.baseUrl を http://127.0.0.1:<port> に向けて使う（docs/design/phase-5-ai.md の6.1）。
// 答え方は、user の文の <question> に書いた印 [fake:<名前>] か [fake:<名前>=<値>] で決める。Hook の問いに印を書けば、Worker を通しても選べる。
//   印なし                   match が false の答え
//   [fake:yes] / [fake:no]   match が true / false の答え
//   [fake:if=<語>]           <data> に語があれば true、無ければ false の答え
//   [fake:refusal]           stop_reason が refusal
//   [fake:max-tokens]        stop_reason が max_tokens で、JSON が途中で切れている
//   [fake:stop=<理由>]       形どおりで match が true の答えを、その stop_reason で返す
//   [fake:not-json] [fake:missing-key] [fake:extra-key] [fake:wrong-type]   形の違う答え
//   [fake:bad-body]          200 で、本文が JSON でない
//   [fake:not-message]       200 で、本文が Message の形でない
//   [fake:status=<数>]       その status と Anthropic のエラーの本文。[fake:retry-after=<値>] で retry-after の header を付ける
//   [fake:hang]              header を返さずに止まる。[fake:hang-body] は header と本文の頭だけを返して止まる。どちらも相手が切るか60秒で終わる
//   [fake:echo-key]          受けた鍵を、エラーの message と request-id に入れて 400 を返す
//   [fake:echo-key-answer]   受けた鍵を reason に入れて、match が true の答えを返す
// 鍵は x-api-key か Authorization の Bearer で受ける（@anthropic-ai/sdk 1.22.0 は Bearer で送る）。鍵は記録しない。FAKE_AI_KEY があれば、違う鍵を 401 で断る。記録の apiKey は match、other、missing のどれかにする。
// 使い方: FAKE_AI_KEY=<偽の鍵> bun scripts/fake-ai.ts <port> <log.jsonl>
import { appendFileSync } from "node:fs"

export type FakeAiRequest = { at: number; method: string; path: string; apiKey: "match" | "other" | "missing"; headers: Record<string, string>; body: unknown }
export type FakeAi = { url: string; requests: FakeAiRequest[]; stop: () => Promise<void> }
export type FakeAiOptions = { port?: number; key?: string; log?: string }

/** 偽の AI が答えるトークン数。どの答えでも同じ */
export const FAKE_USAGE = { input_tokens: 500, output_tokens: 40 }

const HANG_MS = 60_000
const HIDDEN_HEADERS = ["x-api-key", "authorization"]
const ERROR_TYPES: Record<number, string> = { 400: "invalid_request_error", 401: "authentication_error", 402: "billing_error", 403: "permission_error", 404: "not_found_error", 413: "request_too_large", 429: "rate_limit_error", 500: "api_error", 504: "timeout_error", 529: "overloaded_error" }

const between = (text: string, open: string, close: string) => {
  const start = text.indexOf(open)
  const end = text.lastIndexOf(close)
  return start === -1 || end < start ? "" : text.slice(start + open.length, end)
}

function directives(question: string): Map<string, string> {
  return new Map([...question.matchAll(/\[fake:([a-z-]+)(?:=([^\]]*))?\]/g)].map((m) => [m[1], m[2] ?? ""]))
}

const message = (stopReason: string, text: string | null) =>
  Response.json({
    id: "msg_fake",
    type: "message",
    role: "assistant",
    model: "fake",
    content: text === null ? [] : [{ type: "text", text }],
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { ...FAKE_USAGE, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  })

const answer = (match: unknown, reason: unknown) => message("end_turn", JSON.stringify({ match, reason }))

function apiError(status: number, text: string, headers: Record<string, string> = {}): Response {
  const type = ERROR_TYPES[status] ?? "api_error"
  return Response.json({ type: "error", error: { type, message: text }, request_id: "req_fake" }, { status, headers: { "request-id": "req_fake", ...headers } })
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, HANG_MS)
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true })
  })
}

function hangingBody(signal: AbortSignal): Response {
  const stream = new ReadableStream({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode('{"id":"msg_fake","type":"message",'))
      await waitForAbort(signal)
      controller.close()
    },
  })
  return new Response(stream, { headers: { "content-type": "application/json" } })
}

async function reply(request: Request, body: unknown, key: string): Promise<Response> {
  const messages = (body as { messages?: { role?: string; content?: unknown }[] } | null)?.messages
  const content = Array.isArray(messages) && typeof messages[0]?.content === "string" ? messages[0].content : null
  if (content === null) return apiError(400, "fake: messages[0].content must be a string")
  const question = between(content, "<question>", "</question>")
  const data = between(content, "<data>", "</data>")
  const d = directives(question)
  const status = Number(d.get("status"))
  if (d.has("status") && Number.isInteger(status) && status >= 200 && status <= 599) {
    const retryAfter = d.get("retry-after")
    return apiError(status, `fake: status ${status}`, retryAfter === undefined ? {} : { "retry-after": retryAfter })
  }
  if (d.has("hang")) {
    await waitForAbort(request.signal)
    return answer(false, "hang")
  }
  if (d.has("hang-body")) return hangingBody(request.signal)
  if (d.has("echo-key")) return apiError(400, `fake: invalid key ${key}`, { "request-id": `req_${key}` })
  if (d.has("echo-key-answer")) return answer(true, `the key is ${key}`)
  if (d.has("refusal")) return message("refusal", null)
  if (d.has("max-tokens")) return message("max_tokens", '{"match": tr')
  if (d.get("stop")) return message(d.get("stop") ?? "", JSON.stringify({ match: true, reason: "fake: stop" }))
  if (d.has("not-json")) return message("end_turn", "yes")
  if (d.has("missing-key")) return message("end_turn", JSON.stringify({ match: true }))
  if (d.has("extra-key")) return message("end_turn", JSON.stringify({ match: true, reason: "r", approve: true }))
  if (d.has("wrong-type")) return answer("true", "r")
  if (d.has("bad-body")) return new Response("not json", { headers: { "content-type": "application/json" } })
  if (d.has("not-message")) return Response.json({ hello: "world" })
  if (d.has("yes")) return answer(true, "fake: yes")
  if (d.has("no")) return answer(false, "fake: no")
  const word = d.get("if")
  if (word) return data.includes(word) ? answer(true, `fake: data has ${word}`) : answer(false, `fake: data lacks ${word}`)
  return answer(false, "fake: no directive")
}

export function startFakeAi(options: FakeAiOptions = {}): FakeAi {
  const requests: FakeAiRequest[] = []
  const server = Bun.serve({
    port: options.port ?? 0,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      const raw = await request.text()
      let body: unknown = null
      try {
        body = JSON.parse(raw)
      } catch {}
      const bearer = request.headers.get("authorization")
      const key = request.headers.get("x-api-key") ?? (bearer?.startsWith("Bearer ") ? bearer.slice("Bearer ".length) : null)
      const apiKey = key === null ? "missing" : options.key === undefined || key === options.key ? "match" : "other"
      const headers: Record<string, string> = {}
      request.headers.forEach((value, name) => {
        if (!HIDDEN_HEADERS.includes(name)) headers[name] = value
      })
      const seen: FakeAiRequest = { at: Date.now(), method: request.method, path: pathname, apiKey, headers, body }
      requests.push(seen)
      if (options.log) appendFileSync(options.log, `${JSON.stringify(seen)}\n`)
      if (request.method !== "POST" || pathname !== "/v1/messages") return apiError(404, "fake: only POST /v1/messages")
      if (apiKey !== "match") return apiError(401, "fake: invalid api key")
      return reply(request, body, key ?? "")
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) }
}

if (import.meta.main) {
  const [port, log] = process.argv.slice(2)
  if (!port || !log) {
    console.error("usage: FAKE_AI_KEY=<偽の鍵> bun scripts/fake-ai.ts <port> <log.jsonl>")
    process.exit(2)
  }
  const fake = startFakeAi({ port: Number(port), key: process.env.FAKE_AI_KEY || undefined, log })
  console.log(`fake ai on ${fake.url}`)
}
