// 偽の Google（トークン、Gmail、Calendar）と偽の freee（トークン、会計）を1つのポートで受ける。sources-local.sh が DEV_SOURCE_ORIGIN をここへ向ける。
// 開発サーバーは https://<host><path>?<query> への要求を /<host><path>?<query> に送ってくる。最初の段の host で振り分け、版の test/sources/ の偽物に渡す。
// 受けた要求は1行1件の JSON で LOG に追記する。POST /__control は台本が偽物の状態を変える口で、LOG に書かない。
// 使い方: bun fake-sources.ts <port> <log.jsonl> <版の dir>
import { appendFileSync } from "node:fs"

const [port, log, app] = process.argv.slice(2)
if (!port || !log || !app) {
  console.error("usage: bun fake-sources.ts <port> <log.jsonl> <版の dir>")
  process.exit(2)
}

const gmailFake = await import(`${app}/test/sources/gmail/fake.ts`)
const calendarFake = await import(`${app}/test/sources/gcal/fake-calendar.ts`)
const freeeFake = await import(`${app}/test/sources/freee/fake-freee.ts`)

const CALENDAR = "owner@example.com"

const gmail = new gmailFake.FakeGmail()
const calendar = new calendarFake.FakeCalendar()
const google = new calendarFake.FakeGoogle({ [CALENDAR]: calendar })
const freee = new freeeFake.FakeFreee()
const revoked = new Set<string>()
const issued = new Set<string>([gmailFake.TOKEN])

type Rule = { host: string; path: string; status: number; headers?: Record<string, string>; body: unknown; times: number }
const rules: Rule[] = []

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => Response.json(body, { status, headers })

// https://developers.google.com/identity/protocols/oauth2/web-server の Errors にある形
function googleToken(form: URLSearchParams): Response {
  const refreshToken = form.get("refresh_token") ?? ""
  if (form.get("grant_type") !== "refresh_token" || refreshToken === "") return json(400, { error: "invalid_request" })
  if (revoked.has(refreshToken)) return json(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." })
  return json(200, { access_token: gmailFake.TOKEN, expires_in: 3599, scope: "https://www.googleapis.com/auth/gmail.readonly", token_type: "Bearer" })
}

async function calendarApi(url: string, init: RequestInit): Promise<Response> {
  if (new Headers(init.headers).get("authorization") !== `Bearer ${gmailFake.TOKEN}`) return calendarFake.googleError(401, "authError", "global", "Invalid Credentials")
  return google.fetch(url, init)
}

async function service(host: string, url: string, init: RequestInit, form: URLSearchParams): Promise<Response | null> {
  switch (host) {
    case "oauth2.googleapis.com":
      return googleToken(form)
    case "gmail.googleapis.com":
      gmail.now = Date.now()
      return gmail.fetch(url, init)
    case "www.googleapis.com":
      return calendarApi(url, init)
    case "accounts.secure.freee.co.jp":
    case "api.freee.co.jp": {
      const answer = await freee.fetch(url, init)
      if (freee.accessToken) issued.add(freee.accessToken)
      return answer
    }
    default:
      return null
  }
}

const base64url = (text: string) => Buffer.from(text, "utf8").toString("base64url")

/** 台本が送る操作。返す値は台本が facts に書く */
function control(order: Record<string, any>): unknown {
  switch (order.do) {
    case "gmail.deliver": {
      const part = order.text === undefined ? undefined : { mimeType: "text/plain", body: { size: order.text.length, data: base64url(order.text) } }
      const mail = gmail.deliver({ thread: order.thread, labels: order.labels, at: order.at ?? Date.now(), from: order.from, subject: order.subject, part })
      return { id: mail.id, threadId: mail.threadId, historyId: gmail.historyId }
    }
    case "gmail.expireHistory":
      gmail.oldest = gmail.historyId
      return { oldest: gmail.oldest }
    case "calendar.put":
      calendar.put(order.raw)
      return {}
    case "calendar.expire":
      calendar.expireTokens()
      return {}
    case "freee.deals":
      freee.put(...order.deals.map((d: Record<string, any>) => freeeFake.deal(d.id, d)))
      return {}
    case "freee.settle":
      for (const id of order.ids) freee.put({ ...freee.deals.get(id), ...freeeFake.paid(order.date) })
      return {}
    case "freee.txn":
      freee.txns.push(freeeFake.txn(order.id, order.changed))
      return {}
    case "freee.authorize":
      return { refreshToken: freee.authorize() }
    case "google.revoke":
      revoked.add(order.refreshToken)
      return {}
    case "fail":
      rules.push({ host: order.host, path: order.path, status: order.status, headers: order.headers, body: order.body, times: order.times ?? 1 })
      return {}
    case "state":
      return { issued: [...issued], refreshes: freee.refreshes, freeeRefreshToken: freee.refreshToken, rules: rules.filter((r) => r.times > 0).length }
    default:
      throw new Error(`知らない操作: ${order.do}`)
  }
}

function injected(host: string, path: string): Response | null {
  const rule = rules.find((r) => r.times > 0 && r.host === host && path.startsWith(r.path))
  if (!rule) return null
  rule.times--
  return json(rule.status, rule.body, rule.headers)
}

Bun.serve({
  port: Number(port),
  hostname: "127.0.0.1",
  async fetch(request) {
    const { pathname, search } = new URL(request.url)
    if (pathname === "/__ping") return new Response("ok")
    if (pathname === "/__control") {
      try {
        return json(200, control(await request.json()))
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : String(error) })
      }
    }
    // pathname は decode しない。カレンダーの id は %40 のまま届き、偽物が decode する
    const [, host = "", ...rest] = pathname.split("/")
    const path = `/${rest.join("/")}`
    const raw = request.method === "GET" || request.method === "HEAD" ? undefined : await request.text()
    const form = new URLSearchParams(raw ?? "")
    const init: RequestInit = { method: request.method, headers: request.headers, body: raw }
    let answer: Response | null
    let note: string | null = null
    try {
      answer = injected(host, path)
      if (answer) note = "injected"
      else answer = await service(host, `https://${host}${path}${search}`, init, form)
    } catch (error) {
      answer = json(500, { error: error instanceof Error ? error.message : String(error) })
      note = "threw"
    }
    if (!answer) {
      answer = json(502, { error: `偽物に無い host: ${host}` })
      note = "unknown host"
    }
    const refreshToken = form.get("refresh_token")
    appendFileSync(log, `${JSON.stringify({ at: Date.now(), method: request.method, host, path, search, status: answer.status, note, refreshToken })}\n`)
    return answer
  },
})
console.log(`fake sources on ${port}`)
