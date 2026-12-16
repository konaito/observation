import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Hono } from "hono"
import { POST, WEBHOOK_MAX_BYTES } from "../routes/webhook/[source]"
import { callback, CHANNEL, posted, sign, signed, T0, verification } from "./sources/slack/fake-slack"
import { migratedDatabase, sqliteD1 } from "./helpers/sqlite"

const SECRET = "8f742231b10e8888abcd99yyyzzz85a5"
const slack = (id: string, channels = [CHANNEL]) => ({ id, kind: "slack", credential: "default", workspace: "example", channels, includeBots: false, retentionDays: 90, expose: [] })
const SOURCES = JSON.stringify([slack("slack"), { id: "gmail", kind: "gmail", credential: "default", labels: ["INBOX"], everyMinutes: 5, retentionDays: 90, expose: [] }])
const SOURCE_SLACK = JSON.stringify({ default: { signingSecret: SECRET } })

const spies: { mockRestore: () => void }[] = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

function world(vars: Record<string, string> = { SOURCES, SOURCE_SLACK }) {
  spies.push(spyOn(Date, "now").mockImplementation(() => T0))
  const db = migratedDatabase()
  const { binding, batches } = sqliteD1(db)
  const app = new Hono()
  app.post("/webhook/:source", async (c) => (await POST(c as never)) as Response)
  const send = async (path: string, request: { headers: Headers; body: string }) => {
    const res = await app.request(new Request(`http://localhost${path}`, { method: "POST", headers: request.headers, body: request.body }), undefined, { DB: binding, ...vars })
    return { status: res.status, body: await res.json() }
  }
  const events = () => db.query("SELECT source, type, dedup_key FROM observation_events ORDER BY id").all()
  return { send, events, batches }
}

const message = (over = {}) => JSON.stringify(callback(posted(over)))

describe("POST /webhook/<id>", () => {
  test("署名の合う要求を、sources の実体の source で積む。送り直しは1つになる", async () => {
    const { send, events } = world()
    const body = message()
    expect(await send("/webhook/slack", signed(body))).toEqual({ status: 200, body: { ok: true, stored: true } })
    // Slack は送り直しで event_id を変えることがある
    const again = JSON.stringify(callback(posted(), { event_id: "Ev999XYZ999", event_time: 1355517590 }))
    expect((await send("/webhook/slack", signed(again))).body).toEqual({ ok: true, stored: false, reason: "duplicate" })
    expect(events()).toEqual([{ source: "slack", type: "slack.message.received", dedup_key: `${CHANNEL}/1355517523.000005:received` }])
  })

  test("署名が合わない、時刻が古い、secret が無い要求は、D1 に1回も触らずに断る", async () => {
    const body = message()
    const cases: [string, Record<string, string>, { headers: Headers; body: string }, number][] = [
      ["署名が違う", { SOURCES, SOURCE_SLACK }, { headers: new Headers({ "content-type": "application/json", "x-slack-request-timestamp": String(T0 / 1000), "x-slack-signature": sign(body, String(T0 / 1000), "x".repeat(32)) }), body }, 401],
      ["本文を変えた", { SOURCES, SOURCE_SLACK }, { ...signed(body), body: body.replace("prospect", "prosper") }, 401],
      ["時刻が古い", { SOURCES, SOURCE_SLACK }, signed(body, { timestamp: String(T0 / 1000 - 10 * 60) }), 401],
      ["secret が無い", { SOURCES }, signed(body), 503],
    ]
    for (const [name, vars, request, status] of cases) {
      const { send, batches } = world(vars)
      expect({ name, status: (await send("/webhook/slack", request)).status, batches: batches.length }).toEqual({ name, status, batches: 0 })
    }
  })

  test("url_verification には、署名が合ったときだけ challenge を返し、何も書かない", async () => {
    const { send, batches } = world()
    const body = JSON.stringify(verification())
    expect(await send("/webhook/slack", signed(body))).toEqual({ status: 200, body: { challenge: verification().challenge } })
    expect((await send("/webhook/slack", { ...signed(body), body: `${body} ` })).status).toBe(401)
    expect(batches.length).toBe(0)
  })

  test(`本文が ${WEBHOOK_MAX_BYTES} バイトを超えたら、読み切らずに 413 で断る`, async () => {
    const { send, batches } = world()
    const big = JSON.stringify(callback(posted({ text: "a".repeat(WEBHOOK_MAX_BYTES) })))
    expect(await send("/webhook/slack", signed(big))).toEqual({ status: 413, body: { error: "too large" } })
    const limit = "x".repeat(WEBHOOK_MAX_BYTES)
    expect((await send("/webhook/slack", signed(limit))).status).not.toBe(413)
    expect(batches.length).toBe(0)
  })

  test("sources に無い id、Polling の種類、sources の無い導入先、書き方を変えた path は 404", async () => {
    const body = message()
    for (const path of ["/webhook/nothing", "/webhook/gmail", "/webhook/sl%61ck", "/webhook/SLACK"]) {
      const { send, batches } = world()
      expect({ path, ...(await send(path, signed(body))), batches: batches.length }).toEqual({ path, status: 404, body: { error: "not found" }, batches: 0 })
    }
    for (const vars of [{ SOURCE_SLACK }, { SOURCES: "[]", SOURCE_SLACK }] as Record<string, string>[]) {
      const { send } = world(vars)
      expect((await send("/webhook/slack", signed(body))).status).toBe(404)
    }
  })

  test("channels の外のメッセージは書かない", async () => {
    const { send, events } = world({ SOURCES: JSON.stringify([slack("slack", ["C0OTHER000"])]), SOURCE_SLACK })
    expect((await send("/webhook/slack", signed(message()))).status).toBe(200)
    expect(events()).toEqual([])
  })
})
