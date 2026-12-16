import type { Observation, Rejection, SourceAdapter } from "../../../src/core/types"

export type ChatSource = { id: string; kind: "chat"; credential: string; retentionDays: number; expose: string[]; workspace: string }

/** src/sources/credentials.ts の readCredential が返す形と同じ */
export type ChatCredential = { ok: true; value: { signingSecret: string } } | { ok: false; error: string }

/** registry.ts が全部の種類に同じ値を渡す */
export type ChatShared = { resourceIdFromUrl: (url: string) => string | null; now: () => number }

export type ChatMessage = { id: string; channel: string; author: string; text: string; postedAt: number }
export type ChatAccepted = { message: ChatMessage }

export const CHAT_TIMESTAMP_HEADER = "x-chat-timestamp"
export const CHAT_SIGNATURE_HEADER = "x-chat-signature"
// 署名を写して後から送り直す要求を断る幅
export const CHAT_CLOCK_SKEW_SECONDS = 5 * 60
export const CHAT_MENTIONS_MAX = 50

const TIMESTAMP = /^\d{1,15}$/
const SIGNATURE = /^v1=([0-9a-f]{64})$/
const ID = /^[A-Za-z0-9_-]{1,64}$/
const URL_IN_TEXT = /https?:\/\/[^\s<>]+/g

const encoder = new TextEncoder()

const reject = (status: number, error: string): { ok: false; rejection: Rejection } => ({ ok: false, rejection: { status, body: { error } } })

function hexBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

/** 本文は受けたままの文字列で確かめる。JSON として読み直して書くと、空白や \u の書き方が変わり、署名が合わなくなる */
async function isSigned(secret: string, timestamp: string, body: string, header: string | null): Promise<boolean> {
  const hex = SIGNATURE.exec(header ?? "")?.[1]
  if (hex === undefined) return false
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"])
  // verify は、合わない位置で早く抜けずに比べる
  return crypto.subtle.verify("HMAC", key, hexBytes(hex), encoder.encode(`${timestamp}.${body}`))
}

/** JSON.parse の例外は文に本文の一部を含むので、外へ出さない */
function messageIn(body: string): ChatMessage | null {
  let value: Partial<ChatMessage>
  try {
    value = JSON.parse(body) as Partial<ChatMessage>
  } catch {
    return null
  }
  const { id, channel, author, text, postedAt } = value ?? {}
  const isMessage = typeof id === "string" && ID.test(id) && typeof channel === "string" && ID.test(channel) && typeof author === "string" && ID.test(author) && typeof text === "string" && Number.isSafeInteger(postedAt)
  return isMessage ? { id, channel, author, text, postedAt: postedAt! } : null
}

/** registry.ts の WEBHOOKS の表から (source, credential, shared) で呼ぶ。受け口は POST /webhook/<source.id> */
export function chatAdapter(source: ChatSource, credential: ChatCredential, shared: ChatShared): SourceAdapter<unknown, ChatAccepted> {
  function mentioned(text: string): { toId: string; type: string }[] {
    const found = new Set<string>()
    for (const [url] of text.matchAll(URL_IN_TEXT)) {
      const to = shared.resourceIdFromUrl(url)
      if (to !== null) found.add(to)
      if (found.size >= CHAT_MENTIONS_MAX) break
    }
    return [...found].map((toId) => ({ toId, type: "mentions" }))
  }

  return {
    id: source.id,
    async accept(request) {
      if (!credential.ok) return reject(503, "signing secret is not set")
      const timestamp = request.headers.get(CHAT_TIMESTAMP_HEADER) ?? ""
      if (!TIMESTAMP.test(timestamp) || Math.abs(shared.now() / 1000 - Number(timestamp)) > CHAT_CLOCK_SKEW_SECONDS) return reject(401, "bad timestamp")
      if (!(await isSigned(credential.value.signingSecret, timestamp, request.body, request.headers.get(CHAT_SIGNATURE_HEADER)))) return reject(401, "bad signature")
      const message = messageIn(request.body)
      return message === null ? reject(400, "bad body") : { ok: true, value: { message } }
    },
    normalize({ message }): Observation {
      const externalId = `${message.channel}/${message.id}`
      return {
        events: [
          {
            type: "chat.message.posted",
            dedupKey: `${externalId}:posted`,
            resourceExternalId: externalId,
            actor: message.author,
            occurredAt: message.postedAt,
            before: null,
            after: null,
            payload: JSON.stringify({ id: message.id, channel: message.channel, author: message.author, text: message.text }),
          },
        ],
        resources: [
          {
            type: "message",
            externalId,
            title: null,
            url: `https://${source.workspace}.chat.example.com/${message.channel}/${message.id}`,
            state: "posted",
            data: { text: message.text },
            createdAt: message.postedAt,
            updatedAt: message.postedAt,
            relationSets: [{ origin: "chat.links", relations: mentioned(message.text) }],
          },
        ],
      }
    },
  }
}
