import { resourceId } from "../../core/ids"
import type { EventDraft, Json, Observation, Rejection, ResourceDraft, SourceAdapter } from "../../core/types"
import type { Credential } from "../credentials"
import type { SLACK_KEYS, SlackSource } from "./settings"

export type SlackDeps = {
  /** 無ければ 503 で断る */
  credential: Credential<(typeof SLACK_KEYS)[number]>
  /** 本文の URL が観測している Resource を指すなら、その id */
  resourceIdFromUrl: (url: string) => string | null
  /** 署名の時刻のずれを見る。accept は受けた時刻を受け取らない */
  now: () => number
}

export type SlackAccepted = { payload: { [key: string]: Json } }

// https://docs.slack.dev/authentication/verifying-requests-from-slack の例が、これを超えてずれた要求を捨てる
export const CLOCK_SKEW_SECONDS = 5 * 60
// chat.postMessage が text を切る長さ（https://docs.slack.dev/reference/methods/chat.postMessage）
export const TEXT_MAX = 40_000
export const MENTIONS_MAX = 50

const TIMESTAMP = /^\d{1,15}$/
const SIGNATURE = /^v0=([0-9a-f]{64})$/
const TS = /^(\d{1,12})\.(\d{6})$/
const SLACK_ID = /^[A-Z0-9]{2,40}$/
const EVENT_ID = /^Ev[A-Za-z0-9]{1,40}$/
const URL_IN_TEXT = /https?:\/\/[^\s<>|]+/g

const RECEIVED = new Set([undefined, "thread_broadcast", "file_share", "me_message", "bot_message"])
const DIRECT = new Set(["im", "mpim"])

const encoder = new TextEncoder()

type Message = { [key: string]: Json }

const reject = (status: number, error: string): { ok: false; rejection: Rejection } => ({ ok: false, rejection: { status, body: { error } } })

const isObject = (value: unknown): value is Message => typeof value === "object" && value !== null && !Array.isArray(value)

/** JSON.parse の例外は文に本文の一部を含むので、外へ出さない */
function parseObject(text: string): Message | null {
  try {
    const value: unknown = JSON.parse(text)
    return isObject(value) ? value : null
  } catch {
    return null
  }
}

function hexBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

/** 本文は受けたままの文字列を使う。JSON として読み直して書くと、空白や \u の書き方が変わり、署名が合わなくなる */
async function isSigned(secret: string, timestamp: string, body: string, header: string | null): Promise<boolean> {
  const hex = SIGNATURE.exec(header ?? "")?.[1]
  if (hex === undefined) return false
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"])
  // verify は、合わない位置で早く抜けずに比べる
  return crypto.subtle.verify("HMAC", key, hexBytes(hex), encoder.encode(`v0:${timestamp}:${body}`))
}

const nothing = (): Observation => ({ events: [], resources: [] })

const ts = (value: Json | undefined): string | null => (typeof value === "string" && TS.test(value) ? value : null)
const slackId = (value: Json | undefined): string | null => (typeof value === "string" && SLACK_ID.test(value) ? value : null)

function tsMs(value: string): number {
  const [, seconds, fraction] = TS.exec(value)!
  return Number(seconds) * 1000 + Number(fraction.slice(0, 3))
}

const isBot = (message: Message): boolean => message.subtype === "bot_message" || (typeof message.bot_id === "string" && message.bot_id !== "")

const textOf = (message: Message): string => (typeof message.text === "string" ? message.text.slice(0, TEXT_MAX) : "")

type Delivery = { channel: string; eventId: string | null; eventTime: number | null }

export function slackAdapter(source: SlackSource, deps: SlackDeps): SourceAdapter<unknown, SlackAccepted> {
  const { id, workspace, includeBots } = source
  const channels = new Set(source.channels)

  const messageUrl = (channel: string, at: string) => `https://${workspace}.slack.com/archives/${channel}/p${at.replace(".", "")}`

  function mentioned(text: string): { toId: string; type: string }[] {
    const found = new Set<string>()
    for (const [url] of text.matchAll(URL_IN_TEXT)) {
      const to = deps.resourceIdFromUrl(url)
      if (to !== null) found.add(to)
      if (found.size >= MENTIONS_MAX) break
    }
    return [...found].map((toId) => ({ toId, type: "mentions" }))
  }

  function threadOf(channel: string, at: string, threadTs: string | null) {
    return { origin: "slack.thread", relations: threadTs === null || threadTs === at ? [] : [{ toId: resourceId(id, `${channel}/${threadTs}`), type: "reply_to" }] }
  }

  function observed(
    { channel, eventId, eventTime }: Delivery,
    change: { at: string; message: Message; subtype: string | null; type: string; dedupKey: string; state: string; occurredAt: number; actor: string | null; text: string | null },
  ): Observation {
    const { at, message, text } = change
    const threadTs = ts(message.thread_ts)
    const user = slackId(message.user)
    const botId = slackId(message.bot_id)
    const externalId = `${channel}/${at}`
    const event: EventDraft = {
      type: change.type,
      dedupKey: change.dedupKey,
      resourceExternalId: externalId,
      actor: change.actor,
      occurredAt: change.occurredAt,
      before: null,
      after: { state: change.state },
      payload: JSON.stringify({ channel, ts: at, threadTs, subtype: change.subtype, eventId, eventTime, user, botId, ...(text !== null && { text }) }),
    }
    const resource: ResourceDraft = {
      type: "message",
      externalId,
      title: null,
      url: messageUrl(channel, at),
      state: change.state,
      data: text === null ? {} : { text },
      createdAt: tsMs(at),
      updatedAt: change.occurredAt,
      relationSets:
        text === null
          ? // 消した本文から作った関連を残さない。スレッドの親子は本文によらないので触らない
            [{ origin: "slack.links", relations: [] }]
          : [threadOf(channel, at, threadTs), { origin: "slack.links", relations: mentioned(text) }],
    }
    return { events: [event], resources: [resource] }
  }

  function received(delivery: Delivery, event: Message): Observation {
    const at = ts(event.ts)
    if (at === null || (isBot(event) && !includeBots)) return nothing()
    const changedAt = ts(event.event_ts) ?? at
    const subtype = typeof event.subtype === "string" ? event.subtype : null
    return observed(delivery, {
      at,
      message: event,
      subtype,
      type: "slack.message.received",
      dedupKey: `${delivery.channel}/${at}:received`,
      state: "posted",
      occurredAt: tsMs(changedAt),
      actor: slackId(event.user) ?? slackId(event.bot_id),
      text: textOf(event),
    })
  }

  // message_changed の外側の ts は編集した時刻で、メッセージの ts は message.ts にある
  function edited(delivery: Delivery, event: Message): Observation {
    const message = event.message
    if (!isObject(message) || (isBot(message) && !includeBots)) return nothing()
    const at = ts(message.ts)
    // 編集の印が無い変化（リンクの展開、返信の数）は、重複の鍵を作る値が無い
    const editedAt = isObject(message.edited) ? ts(message.edited.ts) : null
    if (at === null || editedAt === null) return nothing()
    return observed(delivery, {
      at,
      message,
      subtype: "message_changed",
      type: "slack.message.edited",
      dedupKey: `${delivery.channel}/${at}:edited:${editedAt}`,
      state: "edited",
      occurredAt: tsMs(editedAt),
      actor: (isObject(message.edited) ? slackId(message.edited.user) : null) ?? slackId(message.user) ?? slackId(message.bot_id),
      text: textOf(message),
    })
  }

  function deleted(delivery: Delivery, event: Message): Observation {
    // previous_message は公式の例（https://docs.slack.dev/reference/events/message/message_deleted）に無い。無ければ bot の削除も書く
    const previous = isObject(event.previous_message) ? event.previous_message : {}
    if (isBot(previous) && !includeBots) return nothing()
    const at = ts(event.deleted_ts)
    // deleted_ts は元の投稿の時刻なので、updatedAt に使うと、遅れて届いた元の投稿が本文を戻す
    const deletedAt = ts(event.event_ts) ?? ts(event.ts)
    if (at === null || deletedAt === null) return nothing()
    return observed(delivery, {
      at,
      message: previous,
      subtype: "message_deleted",
      type: "slack.message.deleted",
      dedupKey: `${delivery.channel}/${at}:deleted`,
      state: "deleted",
      occurredAt: tsMs(deletedAt),
      // 消した人は書かれていない。previous_message の作者とは限らない
      actor: null,
      text: null,
    })
  }

  function rateLimited(payload: Message): Observation {
    const minute = payload.minute_rate_limited
    if (typeof minute !== "number" || !Number.isSafeInteger(minute) || minute <= 0) return nothing()
    return {
      events: [{ type: "slack.delivery.rate_limited", dedupKey: `rate_limited:${minute}`, resourceExternalId: null, actor: null, occurredAt: minute * 1000, before: null, after: null, payload: null }],
      resources: [],
    }
  }

  return {
    id,
    async accept(request) {
      if (!deps.credential.ok) return reject(503, "signing secret is not set")
      const timestamp = request.headers.get("x-slack-request-timestamp") ?? ""
      if (!TIMESTAMP.test(timestamp) || Math.abs(deps.now() / 1000 - Number(timestamp)) > CLOCK_SKEW_SECONDS) return reject(401, "missing or stale timestamp")
      if (!(await isSigned(deps.credential.value.signingSecret, timestamp, request.body, request.headers.get("x-slack-signature")))) return reject(401, "bad signature")
      const payload = parseObject(request.body)
      if (payload === null) return reject(400, "bad json")
      // ingest は Rejection をそのまま応答にするので、何も書かずに challenge を返せる
      if (payload.type === "url_verification") return typeof payload.challenge === "string" ? { ok: false, rejection: { status: 200, body: { challenge: payload.challenge } } } : reject(400, "missing challenge")
      return { ok: true, value: { payload } }
    },
    // 署名の後に投げると 500 になり、Slack の送り直しと、購読を止める失敗の数に入る。知らない形は何も書かない
    normalize({ payload }) {
      if (payload.type === "app_rate_limited") return rateLimited(payload)
      const event = payload.event
      if (payload.type !== "event_callback" || !isObject(event) || event.type !== "message") return nothing()
      const channel = event.channel
      if (typeof channel !== "string" || !channels.has(channel) || DIRECT.has(event.channel_type as string)) return nothing()
      const eventTime = payload.event_time
      const delivery: Delivery = {
        channel,
        eventId: typeof payload.event_id === "string" && EVENT_ID.test(payload.event_id) ? payload.event_id : null,
        eventTime: typeof eventTime === "number" && Number.isSafeInteger(eventTime) ? eventTime : null,
      }
      const subtype = event.subtype
      if (subtype === "message_changed") return edited(delivery, event)
      if (subtype === "message_deleted") return deleted(delivery, event)
      // message_replied は Events API で subtype が欠けて届く（https://docs.slack.dev/reference/events/message/message_replied）。外側の ts が返信と同じなので、返信の鍵を先に取らせない
      if (event.hidden === true || isObject(event.message)) return nothing()
      if (!RECEIVED.has(subtype as string | undefined)) return nothing()
      return received(delivery, event)
    },
  }
}
