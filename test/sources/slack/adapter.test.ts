import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ingest } from "../../../src/core/intake"
import { planRecord } from "../../../src/core/store"
import type { IncomingRequest, Json, Statement } from "../../../src/core/types"
import { githubIdFromUrl } from "../../../src/sources/github/url"
import { CLOCK_SKEW_SECONDS, MENTIONS_MAX, slackAdapter, TEXT_MAX, type SlackDeps } from "../../../src/sources/slack/adapter"
import { slackRules } from "../../../src/sources/slack/boundary"
import type { SlackSource } from "../../../src/sources/slack/settings"
import { repoNames } from "../../../src/server/repos"
import { migratedExecutor } from "../../helpers/sqlite"
import { designRules, writtenPaths } from "../gmail/fake"
import {
  botMessage,
  broadcast,
  callback,
  changed,
  CHANNEL,
  DOC_BODY,
  DOC_SECRET,
  DOC_SIGNATURE,
  DOC_TIMESTAMP,
  deletedEvent,
  meMessage,
  NOW_SECONDS,
  posted,
  rateLimited,
  replied,
  SECRET,
  sign,
  signed,
  T0,
  verification,
} from "./fake-slack"

const source = (over: Partial<SlackSource> = {}): SlackSource => ({ id: "slack", kind: "slack", credential: "default", retentionDays: 90, expose: [], workspace: "example", channels: [CHANNEL], includeBots: false, ...over })
const resourceIdFromUrl = (url: string) => githubIdFromUrl(url, { names: repoNames(""), allowed: new Set(["example"]) })
const githubId = (url: string) => resourceIdFromUrl(url)!
const deps = (over: Partial<SlackDeps> = {}): SlackDeps => ({ credential: { ok: true, value: { signingSecret: SECRET } }, resourceIdFromUrl, now: () => T0, ...over })

type EventRow = { type: string; dedup_key: string; resource_id: string | null; actor: string | null; occurred_at: number; before: string | null; after: string | null; payload: string | null }
type ResourceRow = { id: string; type: string; external_id: string; title: string | null; url: string | null; state: string | null; data: string; created_at: number | null; updated_at: number }

function setup(over: Partial<SlackSource> = {}, depsOver: Partial<SlackDeps> = {}) {
  const { db, exec } = migratedExecutor()
  const adapter = slackAdapter(source(over), deps(depsOver))
  const batches: Statement[][] = []
  const counted = { batch: (statements: Statement[]) => (batches.push(statements), exec.batch(statements)) }
  const send = (request: IncomingRequest) => ingest(adapter, request, undefined, counted, T0)
  const deliver = (body: { [key: string]: Json }, headers: Record<string, string> = {}) => send(signed(JSON.stringify(body), { headers }))
  return {
    adapter,
    batches,
    send,
    deliver,
    events: () => db.query("SELECT type, dedup_key, resource_id, actor, occurred_at, before, after, payload FROM observation_events ORDER BY id").all() as EventRow[],
    resources: () => db.query("SELECT id, type, external_id, title, url, state, data, created_at, updated_at FROM resources ORDER BY id").all() as ResourceRow[],
    relations: () => db.query("SELECT from_id, origin, to_id, type FROM resource_relations ORDER BY rowid").all() as { from_id: string; origin: string; to_id: string; type: string }[],
  }
}

const stored = { status: 200, body: { ok: true, stored: true } }
const skipped = { status: 200, body: { ok: true, stored: false } }

describe("署名", () => {
  test("公式文書の例の鍵、時刻、本文で通る。例の本文は JSON でないので、署名の後の 400 になる", async () => {
    expect(sign(DOC_BODY, DOC_TIMESTAMP, DOC_SECRET)).toBe(DOC_SIGNATURE)
    const { send, events } = setup({}, { now: () => Number(DOC_TIMESTAMP) * 1000, credential: { ok: true, value: { signingSecret: DOC_SECRET } } })
    const headers = new Headers({ "X-Slack-Request-Timestamp": DOC_TIMESTAMP, "X-Slack-Signature": DOC_SIGNATURE })
    expect(await send({ headers, body: DOC_BODY })).toEqual({ status: 400, body: { error: "bad json" } })
    expect(await send({ headers, body: `${DOC_BODY} ` })).toEqual({ status: 401, body: { error: "bad signature" } })
    expect(events()).toEqual([])
  })

  test("7.4の順番で断り、断った要求は何も書かない", async () => {
    const body = JSON.stringify(callback(posted()))
    const good = signed(body)
    const without = (name: string) => {
      const headers = new Headers(good.headers)
      headers.delete(name)
      return { headers, body }
    }
    const withHeader = (name: string, value: string) => {
      const headers = new Headers(good.headers)
      headers.set(name, value)
      return { headers, body }
    }
    const at = (seconds: number) => signed(body, { timestamp: String(T0 / 1000 + seconds) })
    const hex = good.headers.get("x-slack-signature")!.slice(3)
    const flipped = hex.slice(0, -1) + (hex.endsWith("0") ? "1" : "0")
    const cases: [string, IncomingRequest, Partial<SlackDeps>, number, string][] = [
      ["鍵が無い", { headers: new Headers(), body: "x" }, { credential: { ok: false, error: "SOURCE_SLACK が無い" } }, 503, "signing secret is not set"],
      ["時刻が無い", without("x-slack-request-timestamp"), {}, 401, "missing or stale timestamp"],
      ["時刻が数でない", withHeader("x-slack-request-timestamp", "1800000000.5"), {}, 401, "missing or stale timestamp"],
      ["時刻が301秒前", at(-CLOCK_SKEW_SECONDS - 1), {}, 401, "missing or stale timestamp"],
      ["時刻が301秒後", at(CLOCK_SKEW_SECONDS + 1), {}, 401, "missing or stale timestamp"],
      ["署名が無い", without("x-slack-signature"), {}, 401, "bad signature"],
      ["v0= が無い", withHeader("x-slack-signature", hex), {}, 401, "bad signature"],
      ["v1=", withHeader("x-slack-signature", `v1=${hex}`), {}, 401, "bad signature"],
      ["V0= と大文字", withHeader("x-slack-signature", `V0=${hex.toUpperCase()}`), {}, 401, "bad signature"],
      ["16進が短い", withHeader("x-slack-signature", `v0=${hex.slice(2)}`), {}, 401, "bad signature"],
      ["16進の最後の1字が違う", withHeader("x-slack-signature", `v0=${flipped}`), {}, 401, "bad signature"],
      ["ほかの時刻の署名", withHeader("x-slack-signature", sign(body, String(T0 / 1000 - 1))), {}, 401, "bad signature"],
      ["ほかの鍵の署名", withHeader("x-slack-signature", sign(body, NOW_SECONDS, "another-signing-secret")), {}, 401, "bad signature"],
      ["本文の1字が違う", { headers: good.headers, body: body.replace("prospect", "prospecT") }, {}, 401, "bad signature"],
      ["署名は合うが JSON でない", signed("{"), {}, 400, "bad json"],
      ["署名は合うが配列", signed("[]"), {}, 400, "bad json"],
    ]
    for (const [name, request, over, status, error] of cases) {
      const { send, events, resources } = setup({}, over)
      expect([name, await send(request)]).toEqual([name, { status, body: { error } }])
      expect([name, events().length, resources().length]).toEqual([name, 0, 0])
    }
    for (const seconds of [-CLOCK_SKEW_SECONDS, CLOCK_SKEW_SECONDS]) expect(await setup().send(at(seconds))).toEqual(stored)
  })

  test("本文を読み直さずに確かめる。書き方の違う JSON でも署名が通り、読み直した本文の署名では通らない", async () => {
    const body = '{ "type" : "event_callback",\n "event_id":"Ev123ABC456", "event": {"type":"message","channel":"C123ABC456","channel_type":"channel","user":"U123ABC456",\t"ts":"1355517523.000005","text":"\\u3042 \\/ 😀 \\"q\\""} }'
    const rewritten = JSON.stringify(JSON.parse(body))
    expect(rewritten).not.toBe(body)
    const { send, events } = setup()
    expect(await send({ headers: signed(rewritten).headers, body })).toEqual({ status: 401, body: { error: "bad signature" } })
    expect(await send(signed(body))).toEqual(stored)
    expect(JSON.parse(events()[0].payload!).text).toBe('あ / 😀 "q"')
  })

  test("署名を確かめる前に本文を JSON として読まない", async () => {
    const { adapter } = setup()
    const parse = JSON.parse
    let parsed = 0
    JSON.parse = ((...args: Parameters<typeof parse>) => (parsed++, parse(...args))) as typeof parse
    try {
      const body = JSON.stringify(verification())
      await adapter.accept({ headers: new Headers({ "x-slack-request-timestamp": NOW_SECONDS, "x-slack-signature": sign(`${body} `) }), body }, undefined)
      await adapter.accept({ headers: new Headers({ "x-slack-request-timestamp": NOW_SECONDS }), body }, undefined)
      await adapter.accept({ ...signed(body, { timestamp: String(T0 / 1000 - 3600) }) }, undefined)
      expect(parsed).toBe(0)
      await adapter.accept(signed(body), undefined)
      expect(parsed).toBe(1)
    } finally {
      JSON.parse = parse
    }
  })

  test("断った応答に、鍵と本文の断片が入らない", async () => {
    const marker = "body-marker-7f3e"
    const body = JSON.stringify(callback(posted({ text: marker })))
    const requests: [IncomingRequest, Partial<SlackDeps>][] = [
      [{ headers: new Headers(), body }, { credential: { ok: false, error: "SOURCE_SLACK に default が無い" } }],
      [{ headers: new Headers({ "x-slack-request-timestamp": "0" }), body }, {}],
      [{ headers: new Headers({ "x-slack-request-timestamp": NOW_SECONDS, "x-slack-signature": "v0=00" }), body }, {}],
      [signed(`{"text":"${marker}"`), {}],
    ]
    for (const [request, over] of requests) {
      const reply = JSON.stringify(await setup({}, over).send(request))
      for (const leaked of [SECRET, marker, "SOURCE_SLACK", "default"]) expect([reply, reply.includes(leaked)]).toEqual([reply, false])
    }
  })
})

describe("url_verification", () => {
  test("署名が合ったときだけ challenge を返し、何も書かない", async () => {
    const body = JSON.stringify(verification())
    const { send, events, resources, batches } = setup()
    expect(await send(signed(body))).toEqual({ status: 200, body: { challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P" } })
    for (const request of [
      { headers: new Headers({ "x-slack-request-timestamp": NOW_SECONDS }), body },
      { headers: new Headers({ "x-slack-request-timestamp": NOW_SECONDS, "x-slack-signature": sign(body, NOW_SECONDS, "another-signing-secret") }), body },
      signed(body, { timestamp: String(T0 / 1000 - CLOCK_SKEW_SECONDS - 1) }),
    ]) {
      const reply = await send(request)
      expect(reply.status).toBe(401)
      expect(JSON.stringify(reply)).not.toContain("3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P")
    }
    expect(await send(signed(JSON.stringify({ type: "url_verification" })))).toEqual({ status: 400, body: { error: "missing challenge" } })
    expect([events(), resources(), batches]).toEqual([[], [], []])
  })
})

describe("送り直し", () => {
  test("x-slack-retry-num の付いた送り直しは、event_id と時刻が違っても 200 で、Event も Resource も増えない", async () => {
    const { deliver, send, events, resources } = setup()
    expect(await deliver(callback(posted()))).toEqual(stored)
    const again = JSON.stringify(callback(posted(), { event_id: "Ev999XYZ999", event_time: 1355517524 }))
    for (const retry of ["1", "2", "3"]) {
      const request = signed(again, { timestamp: String(T0 / 1000 + Number(retry) * 60), headers: { "x-slack-retry-num": retry, "x-slack-retry-reason": "http_timeout" } })
      expect(await send(request)).toEqual({ status: 200, body: { ok: true, stored: false, reason: "duplicate" } })
    }
    expect(events().map((e) => e.dedup_key)).toEqual([`${CHANNEL}/1355517523.000005:received`])
    expect(resources()).toHaveLength(1)
  })

  test("編集と削除と上限の知らせも、送り直しで二重にならない", async () => {
    const { deliver, events, resources } = setup()
    for (const body of [callback(changed()), callback(deletedEvent()), rateLimited()]) {
      expect(await deliver(body)).toEqual(stored)
      expect(await deliver({ ...body, event_id: "Ev999XYZ999" }, { "x-slack-retry-num": "1" })).toEqual({ status: 200, body: { ok: true, stored: false, reason: "duplicate" } })
    }
    expect(events().map((e) => e.type)).toEqual(["slack.message.edited", "slack.message.deleted", "slack.delivery.rate_limited"])
    expect(resources()).toHaveLength(1)
  })
})

describe("範囲", () => {
  test("設定のチャンネルの外と DM は、200 を返して書かない", async () => {
    const { deliver, events, resources } = setup({ channels: [CHANNEL, "G0123456789"] })
    const outside = [
      callback(posted({ channel: "C999ZZZ999" })),
      callback(changed({ channel: "C999ZZZ999" })),
      callback(deletedEvent({ channel: "C999ZZZ999" })),
      callback(posted({ channel: "D0123456789", channel_type: "im" })),
      callback(posted({ channel: CHANNEL, channel_type: "im" })),
      callback(posted({ channel: "G0123456789", channel_type: "mpim" })),
      callback(posted({ channel: undefined as never })),
      callback(posted({ channel: [CHANNEL] })),
    ]
    for (const body of outside) expect(await deliver(body)).toEqual(skipped)
    expect([events(), resources()]).toEqual([[], []])
    expect(await deliver(callback(posted({ channel: "G0123456789", channel_type: "group" })))).toEqual(stored)
  })

  test("bot の投稿、編集、削除は、includeBots が無ければ書かない", async () => {
    const bots = [
      callback(botMessage()),
      callback(posted({ bot_id: "B0123456789", bot_profile: { name: "hook" } })),
      callback(changed({ message: { type: "message", bot_id: "B0123456789", text: "x", ts: "1355517523.000005", edited: { user: "U0", ts: "1358878755.000001" } } })),
      callback(changed({ message: { type: "message", subtype: "bot_message", text: "x", ts: "1355517523.000005", edited: { user: "U0", ts: "1358878756.000001" } } })),
      callback(deletedEvent({ previous_message: { type: "message", bot_id: "B0123456789", text: "x", ts: "1355517523.000005" } })),
    ]
    const off = setup()
    for (const body of bots) expect(await off.deliver(body)).toEqual(skipped)
    expect(off.events()).toEqual([])
    // previous_message の無い削除は、誰のメッセージか分からないので書く
    expect(await off.deliver(callback(deletedEvent({ deleted_ts: "1358877455.000010" })))).toEqual(stored)
    const on = setup({ includeBots: true })
    for (const body of bots) expect(await on.deliver(body)).toEqual(stored)
    expect(on.events().map((e) => [e.type, e.actor])).toEqual([
      ["slack.message.received", "BB12033"],
      ["slack.message.received", "U123ABC456"],
      ["slack.message.edited", "U0"],
      ["slack.message.edited", "U0"],
      ["slack.message.deleted", null],
    ])
  })

  test("message のほかの event と、知らない形の本文は書かない", async () => {
    const { deliver, events } = setup()
    for (const body of [
      callback({ type: "app_mention", channel: CHANNEL, user: "U123ABC456", text: "hi", ts: "1355517523.000005" }),
      callback({ type: "reaction_added", user: "U123ABC456", reaction: "+1", item: { type: "message", channel: CHANNEL, ts: "1355517523.000005" } }),
      callback("message" as never),
      { type: "event_callback" },
      { type: "something_new", event: posted() },
      {},
      { ...rateLimited(), minute_rate_limited: "1518467820" },
      { ...rateLimited(), minute_rate_limited: 1.5 },
    ])
      expect(await deliver(body)).toEqual(skipped)
    expect(events()).toEqual([])
  })
})

describe("subtype の表", () => {
  test("subtype が無い投稿、thread_broadcast、file_share、me_message を received にする", async () => {
    const { deliver, events, resources } = setup()
    const file = posted({ subtype: "file_share", ts: "1355517524.000001", event_ts: "1355517524.000001", text: "", files: [{ id: "F0123456789", name: "secret.pdf", url_private: "https://files.slack.com/x" }] })
    for (const event of [posted(), broadcast(), file]) expect(await deliver(callback(event))).toEqual(stored)
    expect(events().map((e) => [e.type, e.dedup_key, e.resource_id, e.actor, e.occurred_at, JSON.parse(e.after!), e.before])).toEqual([
      ["slack.message.received", `${CHANNEL}/1355517523.000005:received`, `slack:${CHANNEL}/1355517523.000005`, "U123ABC456", 1355517523000, { state: "posted" }, null],
      ["slack.message.received", `${CHANNEL}/1673464745.620769:received`, `slack:${CHANNEL}/1673464745.620769`, "U123ABC456", 1673464745620, { state: "posted" }, null],
      ["slack.message.received", `${CHANNEL}/1355517524.000001:received`, `slack:${CHANNEL}/1355517524.000001`, "U123ABC456", 1355517524000, { state: "posted" }, null],
    ])
    expect(JSON.parse(events()[0].payload!)).toEqual({
      channel: CHANNEL,
      ts: "1355517523.000005",
      threadTs: null,
      subtype: null,
      eventId: "Ev123ABC456",
      eventTime: 1355517523,
      user: "U123ABC456",
      botId: null,
      text: "Live long and prospect.",
    })
    expect(JSON.parse(events()[1].payload!)).toMatchObject({ subtype: "thread_broadcast", threadTs: "1673464730.703009", text: "broadcasting this reply" })
    expect(events()[2].payload).not.toContain("secret.pdf")
    expect(resources().find((r) => r.external_id === `${CHANNEL}/1355517523.000005`)).toEqual({
      id: `slack:${CHANNEL}/1355517523.000005`,
      type: "message",
      external_id: `${CHANNEL}/1355517523.000005`,
      title: null,
      url: `https://example.slack.com/archives/${CHANNEL}/p1355517523000005`,
      state: "posted",
      data: JSON.stringify({ text: "Live long and prospect." }),
      created_at: 1355517523000,
      updated_at: 1355517523000,
    })
    const me = setup()
    expect(await me.deliver(callback(meMessage()))).toEqual(stored)
    expect(JSON.parse(me.events()[0].payload!)).toMatchObject({ subtype: "me_message", text: "is doing that thing" })
  })

  test("message_changed は edited の印があるときだけ edited にし、Resource の本文を直す", async () => {
    const { deliver, events, resources } = setup()
    await deliver(callback(posted()))
    expect(await deliver(callback(changed({ message: { type: "message", user: "U123ABC456", text: "unfurled", ts: "1355517523.000005", attachments: [{ title: "x" }] } })))).toEqual(skipped)
    expect(await deliver(callback(changed()))).toEqual(stored)
    const edited = events()[1]
    expect([edited.type, edited.dedup_key, edited.actor, edited.occurred_at, JSON.parse(edited.after!)]).toEqual([
      "slack.message.edited",
      `${CHANNEL}/1355517523.000005:edited:1358878755.000001`,
      "U123ABC456",
      1358878755000,
      { state: "edited" },
    ])
    expect(JSON.parse(edited.payload!)).toMatchObject({ ts: "1355517523.000005", subtype: "message_changed", text: "Hello, world!" })
    expect(resources()).toMatchObject([{ state: "edited", data: JSON.stringify({ text: "Hello, world!" }), created_at: 1355517523000, updated_at: 1358878755000 }])
    expect(await deliver(callback(changed({ message: { type: "message", text: "x", ts: "bad", edited: { ts: "1358878755.000001" } } })))).toEqual(skipped)
    expect(await deliver(callback(changed({ message: "x" })))).toEqual(skipped)
  })

  test("message_deleted は deleted にし、Resource の本文を消す。Event に元の本文と消した人を残さない", async () => {
    const { deliver, events, resources } = setup()
    await deliver(callback(posted({ text: "消す前の本文" })))
    const removed = deletedEvent({ previous_message: { type: "message", user: "U123ABC456", text: "消す前の本文", ts: "1355517523.000005" } })
    expect(await deliver(callback(removed))).toEqual(stored)
    const event = events()[1]
    expect([event.type, event.dedup_key, event.actor, event.occurred_at, JSON.parse(event.after!)]).toEqual(["slack.message.deleted", `${CHANNEL}/1355517523.000005:deleted`, null, 1358878755000, { state: "deleted" }])
    expect(event.payload).not.toContain("消す前の本文")
    expect(JSON.parse(event.payload!)).toEqual({ channel: CHANNEL, ts: "1355517523.000005", threadTs: null, subtype: "message_deleted", eventId: "Ev123ABC456", eventTime: 1355517523, user: "U123ABC456", botId: null })
    expect(resources()).toMatchObject([{ state: "deleted", data: "{}", updated_at: 1358878755000 }])
    expect(await deliver(callback(deletedEvent({ deleted_ts: undefined as never })))).toEqual(skipped)
  })

  test("channel_join などほかの subtype と、message_replied は書かない。subtype が欠けた message_replied も書かず、後の返信を先取りしない", async () => {
    const { deliver, events } = setup()
    for (const subtype of ["channel_join", "channel_leave", "channel_topic", "message_replied", "reply_broadcast", "pinned_item"]) expect(await deliver(callback(posted({ subtype })))).toEqual(skipped)
    expect(await deliver(callback(replied()))).toEqual(skipped)
    const { subtype: _, ...withoutSubtype } = replied()
    expect(await deliver(callback(withoutSubtype))).toEqual(skipped)
    expect(await deliver(callback({ ...withoutSubtype, hidden: false }))).toEqual(skipped)
    const reply = posted({ text: "the real reply", ts: "1483037604.017506", event_ts: "1483037604.017506", thread_ts: "1482960137.003543" })
    expect(await deliver(callback(reply))).toEqual(stored)
    expect(events().map((e) => [e.dedup_key, JSON.parse(e.payload!).text])).toEqual([[`${CHANNEL}/1483037604.017506:received`, "the real reply"]])
  })

  test("app_rate_limited を、分を鍵にした slack.delivery.rate_limited にする", async () => {
    const { deliver, events, resources } = setup()
    expect(await deliver(rateLimited())).toEqual(stored)
    expect(events()).toEqual([
      { type: "slack.delivery.rate_limited", dedup_key: "rate_limited:1518467820", resource_id: null, actor: null, occurred_at: 1518467820000, before: null, after: null, payload: null },
    ])
    expect(resources()).toEqual([])
  })
})

describe("順番", () => {
  test("削除の後に届いた元の投稿と編集の送り直しで、本文が戻らない", async () => {
    const { deliver, resources, events } = setup()
    await deliver(callback(posted()))
    await deliver(callback(changed({ ts: "1355517600.000001", message: { type: "message", user: "U123ABC456", text: "edited", ts: "1355517523.000005", edited: { user: "U123ABC456", ts: "1355517600.000001" } } })))
    await deliver(callback(deletedEvent({ ts: "1355517700.000001", event_ts: "1355517700.000001" })))
    await deliver(callback(posted(), { event_id: "Ev2" }), { "x-slack-retry-num": "3" })
    await deliver(callback(changed({ ts: "1355517600.000001", message: { type: "message", user: "U123ABC456", text: "edited", ts: "1355517523.000005", edited: { user: "U123ABC456", ts: "1355517600.000001" } } })), { "x-slack-retry-num": "2" })
    expect(resources()).toMatchObject([{ state: "deleted", data: "{}", updated_at: 1355517700000 }])
    expect(events().map((e) => e.type)).toEqual(["slack.message.received", "slack.message.edited", "slack.message.deleted"])
  })

  test("編集が元の投稿より先に届いても、Resource は編集の後の本文のまま", async () => {
    const { deliver, resources } = setup()
    await deliver(callback(changed()))
    await deliver(callback(posted()))
    expect(resources()).toMatchObject([{ state: "edited", data: JSON.stringify({ text: "Hello, world!" }) }])
  })
})

describe("関連", () => {
  test("スレッドの返信は親を reply_to で指し、親自身は指さない", async () => {
    const { deliver, relations } = setup()
    await deliver(callback(posted({ ts: "1482960137.003543", event_ts: "1482960137.003543", thread_ts: "1482960137.003543" })))
    await deliver(callback(posted({ ts: "1483037604.017506", event_ts: "1483037604.017506", thread_ts: "1482960137.003543" })))
    expect(relations()).toEqual([{ from_id: `slack:${CHANNEL}/1483037604.017506`, origin: "slack.thread", to_id: `slack:${CHANNEL}/1482960137.003543`, type: "reply_to" }])
  })

  test("本文の GitHub の URL を mentions で指す。編集で消えた URL と、削除した本文の URL の関連は外し、スレッドの親は残す", async () => {
    const { deliver, relations } = setup()
    const text = "see <https://github.com/example/repo/issues/12|#12> and <https://github.com/example/repo/pull/34/files> and https://github.com/other/repo/issues/1 <https://example.com/x>"
    await deliver(callback(posted({ text, thread_ts: "1355517000.000001" })))
    expect(relations().map((r) => [r.origin, r.to_id, r.type])).toEqual([
      ["slack.thread", `slack:${CHANNEL}/1355517000.000001`, "reply_to"],
      ["slack.links", githubId("https://github.com/example/repo/issues/12"), "mentions"],
      ["slack.links", githubId("https://github.com/example/repo/pull/34"), "mentions"],
    ])
    await deliver(
      callback(changed({ message: { type: "message", user: "U123ABC456", text: "see <https://github.com/example/repo/issues/12>", ts: "1355517523.000005", thread_ts: "1355517000.000001", edited: { user: "U123ABC456", ts: "1358878755.000001" } } })),
    )
    expect(relations().map((r) => [r.origin, r.to_id])).toEqual([
      ["slack.thread", `slack:${CHANNEL}/1355517000.000001`],
      ["slack.links", githubId("https://github.com/example/repo/issues/12")],
    ])
    await deliver(callback(deletedEvent({ ts: "1358878800.000001" })))
    expect(relations().map((r) => r.origin)).toEqual(["slack.thread"])
  })

  test(`URL が多くても関連は ${MENTIONS_MAX} 件までで、文は D1 の上限に収まる`, async () => {
    const { deliver, relations, batches } = setup()
    const text = Array.from({ length: 1000 }, (_, i) => `<https://github.com/example/repo/issues/${i + 1}>`).join(" ")
    expect(await deliver(callback(posted({ text })))).toEqual(stored)
    expect(relations()).toHaveLength(MENTIONS_MAX)
    expect(batches).toHaveLength(1)
    expect(batches[0].length).toBeLessThanOrEqual(10)
  })
})

describe("大きな本文", () => {
  test("大量の blocks、添付、ファイルを残さず、本文は Slack が切る長さまでにする", async () => {
    const { deliver, events, resources, batches } = setup()
    const blocks = Array.from({ length: 5000 }, (_, i) => ({ type: "section", block_id: `b${i}`, text: { type: "mrkdwn", text: `block-${i}` } }))
    const event = posted({ text: "あ".repeat(TEXT_MAX + 10), blocks, attachments: [{ text: "attachment-text" }], files: [{ id: "F0123456789", name: "file-name" }] })
    const body = JSON.stringify(callback(event))
    expect(body.length).toBeGreaterThan(300_000)
    const started = performance.now()
    expect(await deliver(callback(event))).toEqual(stored)
    expect(performance.now() - started).toBeLessThan(1000)
    const saved = JSON.stringify([events(), resources()])
    for (const dropped of ["block-1", "attachment-text", "file-name"]) expect(saved).not.toContain(dropped)
    expect(JSON.parse(events()[0].payload!).text).toHaveLength(TEXT_MAX)
    expect(JSON.parse(resources()[0].data).text).toHaveLength(TEXT_MAX)
    expect(batches).toHaveLength(1)
  })

  test("形の合わない id と時刻は、出す値に写さない", async () => {
    const { deliver, events, resources } = setup()
    await deliver(callback(posted({ user: "<script>", thread_ts: "javascript:x", bot_id: 5 as never }), { event_id: "not an id", event_time: "now" }))
    expect(JSON.parse(events()[0].payload!)).toMatchObject({ threadTs: null, user: null, botId: null, eventId: null, eventTime: null })
    expect(events()[0].actor).toBeNull()
    for (const ts of ["1355517523", "1355517523.5", "x.000005", "../../1.000001"]) expect(await deliver(callback(posted({ ts, event_ts: ts })))).toEqual(skipped)
    expect(resources()).toHaveLength(1)
  })
})

describe("境界", () => {
  test("7.4の表と boundary.ts が同じで、書いた値は表の path だけ", async () => {
    const design = designRules(readFileSync(join(import.meta.dir, "../../../docs/design/phase-4-sources.md"), "utf8"), "7.4 Slack")
    const byPath = <T extends { path: string }>(rules: readonly T[]) => [...rules].sort((a, b) => a.path.localeCompare(b.path))
    expect(byPath(design)).toEqual(byPath(slackRules))
    const { deliver, events, resources } = setup({ includeBots: true })
    for (const body of [callback(posted({ user_profile: { real_name: "Alice" }, username: "alice" })), callback(botMessage()), callback(changed()), callback(deletedEvent({ ts: "1358878800.000001" })), rateLimited()])
      expect(await deliver(body)).toEqual(stored)
    const paths = [...writtenPaths(events() as never, resources() as never)].sort()
    expect(paths).toEqual(slackRules.map((r) => r.path).sort())
    expect(JSON.stringify([events(), resources()])).not.toContain("Alice")
  })

  test("planRecord に渡す Observation の Resource は、url を設定のワークスペースとチャンネルから作る", () => {
    const adapter = slackAdapter(source({ workspace: "acme" }), deps())
    const observation = adapter.normalize({ payload: callback(posted()) }, undefined, T0)
    expect(observation.resources.map((r) => r.url)).toEqual([`https://acme.slack.com/archives/${CHANNEL}/p1355517523000005`])
    expect(planRecord(adapter, observation, T0).length).toBeGreaterThan(0)
  })
})

describe("manifest", () => {
  test("メッセージを読む権限と、チャンネルのメッセージの event だけを求め、DM と書く権限を求めない", () => {
    const manifest = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../../../docs/sources/slack-manifest.yml"), "utf8")) as {
      oauth_config: { scopes: { bot: string[]; user?: string[] } }
      settings: { event_subscriptions: { request_url: string; bot_events: string[]; user_events?: string[] }; socket_mode_enabled: boolean }
    }
    expect(manifest.oauth_config.scopes).toEqual({ bot: ["channels:history", "groups:history"] })
    expect(manifest.settings.event_subscriptions).toEqual({ request_url: "https://observation.example.com/webhook/slack", bot_events: ["message.channels", "message.groups"] })
    expect(manifest.settings.socket_mode_enabled).toBe(false)
  })
})
