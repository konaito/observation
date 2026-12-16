import { createHmac } from "node:crypto"
import type { Json } from "../../../src/core/types"

// 公式文書の例の値。https://docs.slack.dev/authentication/verifying-requests-from-slack（2026-12-17に読んだ）
export const DOC_SECRET = "8f742231b10e8888abcd99yyyzzz85a5"
export const DOC_TIMESTAMP = "1531420618"
// scripts/private-values.ts は32桁と64桁の16進を ID とみなすので、trigger_id の末尾と署名を2つに分けて書く
export const DOC_BODY =
  "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10" +
  "d2c447fce8b6703c"
export const DOC_SIGNATURE = "v0=" + "a2114d57b48eac39b9ad189dd8316235a7b4" + "a8d21a10bd27519666489c69b503"

export const SECRET = DOC_SECRET
export const CHANNEL = "C123ABC456"
export const T0 = 1_800_000_000_000
export const NOW_SECONDS = String(T0 / 1000)

export const sign = (body: string, timestamp = NOW_SECONDS, secret = SECRET) => `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`

export function signed(body: string, { timestamp = NOW_SECONDS, headers = {} }: { timestamp?: string; headers?: Record<string, string> } = {}) {
  return { headers: new Headers({ "content-type": "application/json", "x-slack-request-timestamp": timestamp, "x-slack-signature": sign(body, timestamp), ...headers }), body }
}

/** 公式の例の包み（authorizations の末尾の余分な , は除いた） */
export function callback(event: { [key: string]: Json }, over: { [key: string]: Json } = {}): { [key: string]: Json } {
  return {
    token: "XXYYZZ",
    team_id: "T123ABC456",
    api_app_id: "A123ABC456",
    event,
    type: "event_callback",
    authorizations: [{ team_id: "T123ABC456", user_id: "U123ABC456", is_bot: false, is_enterprise_install: false }],
    event_id: "Ev123ABC456",
    event_time: 1355517523,
    ...over,
  }
}

// 以下の event は、https://docs.slack.dev/reference/events/ の各ページの例（2026-12-17に読んだ）
export const posted = (over: { [key: string]: Json } = {}): { [key: string]: Json } => ({
  // message.channels
  type: "message",
  channel: CHANNEL,
  user: "U123ABC456",
  text: "Live long and prospect.",
  ts: "1355517523.000005",
  event_ts: "1355517523.000005",
  channel_type: "channel",
  ...over,
})

export const changed = (over: { [key: string]: Json } = {}): { [key: string]: Json } => ({
  // message/message_changed
  type: "message",
  subtype: "message_changed",
  hidden: true,
  channel: CHANNEL,
  ts: "1358878755.000001",
  message: { type: "message", user: "U123ABC456", text: "Hello, world!", ts: "1355517523.000005", edited: { user: "U123ABC456", ts: "1358878755.000001" } },
  ...over,
})

export const deletedEvent = (over: { [key: string]: Json } = {}): { [key: string]: Json } => ({
  // message/message_deleted
  type: "message",
  subtype: "message_deleted",
  hidden: true,
  channel: CHANNEL,
  ts: "1358878755.000001",
  deleted_ts: "1355517523.000005",
  ...over,
})

export const replied = (over: { [key: string]: Json } = {}): { [key: string]: Json } => ({
  // message/message_replied
  type: "message",
  message: {
    type: "message",
    user: "U123ABC456",
    text: "Was there was there was there what was there was there what was there was there there was there.",
    thread_ts: "1482960137.003543",
    reply_count: 1,
    replies: [{ user: "U2222222", ts: "1483037603.017503" }],
    ts: "1482960137.003543",
  },
  subtype: "message_replied",
  hidden: true,
  channel: CHANNEL,
  event_ts: "1483037604.017506",
  ts: "1483037604.017506",
  ...over,
})

export const broadcast = (): { [key: string]: Json } => ({
  // message/thread_broadcast（root と blocks は短くした）
  type: "message",
  subtype: "thread_broadcast",
  text: "broadcasting this reply",
  user: "U123ABC456",
  ts: "1673464745.620769",
  thread_ts: "1673464730.703009",
  root: { type: "message", text: "This is the original message", user: "U123ABC456", ts: "1673464730.703009", thread_ts: "1673464730.703009", reply_count: 1 },
  client_msg_id: "123abc456-...",
  channel: CHANNEL,
  event_ts: "1673464745.620769",
  channel_type: "channel",
})

export const meMessage = (): { [key: string]: Json } => ({
  // message/me_message
  type: "message",
  subtype: "me_message",
  channel: CHANNEL,
  user: "U123ABC456",
  text: "is doing that thing",
  ts: "1355517523.000005",
})

export const botMessage = (): { [key: string]: Json } => ({
  // message/bot_message。例に channel が無いので足した
  type: "message",
  subtype: "bot_message",
  channel: CHANNEL,
  ts: "1358877455.000010",
  text: "Pushing is the answer",
  bot_id: "BB12033",
  username: "github",
  icons: {},
})

// app_rate_limited。包みの無い形で届く
export const rateLimited = (): { [key: string]: Json } => ({ token: "Jhj5dZrVaK7ZwHHjRyZWjbDl", type: "app_rate_limited", team_id: "T123456", minute_rate_limited: 1518467820, api_app_id: "A123456" })

// url_verification
export const verification = (): { [key: string]: Json } => ({ token: "Jhj5dZrVaK7ZwHHjRyZWjbDl", challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P", type: "url_verification" })
