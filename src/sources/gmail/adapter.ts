import { PollError, type PollContext, type Poller, type PollResult } from "../../core/poll"
import type { EventDraft, Observation, ResourceDraft } from "../../core/types"
import type { AccessToken } from "../google/oauth"
import { ADDRESSES_MAX, gmailApi, headerText, senderAddress, SUBJECT_MAX, type Found, type GmailApi, type MessageHead } from "./api"
import type { GmailSource } from "./settings"

const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const SENT = "SENT"
const DRAFT = "DRAFT"

export const PENDING_MAX = 500
export const PAGE_SIZE = 100
export const MESSAGES_PER_POLL = 10
// 取り合いの持ち時間（60秒）のうちに結果を書けるよう、要求1回の上限（10秒）を残して読むのをやめる
export const READ_FOR_MS = 40_000
// ctx.previous が1回で引ける数
const PREVIOUS_MAX = 100
// internalDate は受けた時刻で、履歴に載るのはその後になる
const LATE_MS = HOUR
const HEADERS = ["From", "To", "Cc", "Subject", "Date", "Message-ID", "In-Reply-To", "List-Id"]

type Waiting = {
  threadId: string
  /** SENT だけで見つけた。観測済みのスレッドへの返信でなければ、読まずに捨てる */
  sent: boolean
  /** これより前に届いたメールから Event を作らない */
  notBefore: number
}
/** 同じ historyId から、流れごとに続きを読んでいる途中。pages の値は次のページで、最後まで読んだら null */
type Round = { startedAt: number; historyId: string; pages: Map<string, string | null> }
type Position = {
  /** 観測を始めた時刻 */
  since: number
  /** historyId までを読み終えた poll の時刻 */
  readAt: number
  historyId: string
  round: Round | null
  pending: Map<string, Waiting>
}

const empty = (): Observation => ({ events: [], resources: [] })

const writePosition = ({ round, pending, ...rest }: Position): string =>
  JSON.stringify({
    ...rest,
    round: round && { ...round, pages: [...round.pages] },
    pending: [...pending].map(([id, w]) => [id, w.threadId, w.sent ? 1 : 0, w.notBefore]),
  })

function readPosition(position: string, id: string): Position {
  try {
    const p = JSON.parse(position)
    const pending = new Map<string, Waiting>(p.pending.map(([id, threadId, sent, notBefore]: [string, string, number, number]) => [id, { threadId, sent: sent === 1, notBefore }]))
    if (Number.isSafeInteger(p.since) && Number.isSafeInteger(p.readAt) && /^\d+$/.test(p.historyId)) return { ...p, round: p.round && { ...p.round, pages: new Map(p.round.pages) }, pending }
  } catch {}
  // 初めてとして読み直すと、その間のメールが黙って落ちる
  throw new Error(`${id} の前回の位置が読めない`)
}

const older = (a: string, b: string) => (BigInt(a) < BigInt(b) ? a : b)

function wait(pending: Map<string, Waiting>, found: Found[], sent: boolean, notBefore: number): number {
  const before = pending.size
  for (const { id, threadId } of found) {
    const known = pending.get(id)
    if (!known) pending.set(id, { threadId, sent, notBefore })
    else if (known.sent && !sent) pending.set(id, { ...known, sent })
  }
  return pending.size - before
}

/**
 * 流れごとに1ページずつ読む。historyId が古くて使えなければ false。
 * 次の historyId は、この回に受けた値の最小にする。後の応答の値にすると、先に読んだラベルへその間に届いたメールが落ちる
 */
async function readHistory(api: GmailApi, at: Position, labels: string[], streams: string[], now: number): Promise<boolean> {
  const round = at.round ?? { startedAt: now, historyId: "", pages: new Map<string, string | null>() }
  at.round = round
  const isDone = (label: string) => round.pages.get(label) === null
  for (const label of streams) {
    if (isDone(label)) continue
    const sent = !labels.includes(label)
    // 返信の元のメールを先に pending に入れ、観測済みのスレッドとして扱えるようにする
    if (sent && !labels.every(isDone)) continue
    const page = await api.history({ startHistoryId: at.historyId, labelId: label, maxResults: PAGE_SIZE, pageToken: round.pages.get(label) ?? null })
    if (page === null) return false
    round.historyId = round.historyId === "" ? page.historyId : older(round.historyId, page.historyId)
    // 履歴の1件は複数のメールを持てる。入りきらないページは、pending が減ってから読み直す
    if (at.pending.size > 0 && at.pending.size + page.added.length > PENDING_MAX) continue
    wait(at.pending, page.added, sent, 0)
    round.pages.set(label, page.nextPageToken)
  }
  if (streams.every(isDone)) Object.assign(at, { historyId: round.historyId, readAt: round.startedAt, round: null } satisfies Partial<Position>)
  return true
}

/** 位置が使えなくなったときに、検索で埋めて新しい位置から続ける */
async function resync(api: GmailApi, at: Position, labels: string[], streams: string[], now: number): Promise<EventDraft> {
  // 検索より先に取る。逆にすると、間に届いたメールが検索にも履歴にも出ない
  const historyId = await api.currentHistoryId()
  const days = Math.max(1, Math.ceil((now - at.readAt) / DAY)) + 1
  const notBefore = Math.max(at.since, at.readAt - LATE_MS)
  let added = 0
  let truncated = false
  for (const label of streams) {
    const page = await api.search({ q: `newer_than:${days}d`, labelId: label, maxResults: PAGE_SIZE })
    if (page === null) throw labels.includes(label) ? new PollError("config", `Gmail の labels の ${label} が使えない`) : new Error("Gmail の送信済みを検索できない")
    added += wait(at.pending, [...page.messages].reverse(), !labels.includes(label), notBefore)
    truncated ||= page.nextPageToken !== null
  }
  const reset: EventDraft = {
    type: "gmail.sync.reset",
    dedupKey: `reset:${at.historyId}`,
    resourceExternalId: null,
    actor: null,
    occurredAt: now,
    before: null,
    after: { oldHistoryId: at.historyId, newHistoryId: historyId, added, truncated },
    payload: null,
  }
  Object.assign(at, { historyId, readAt: now, round: null } satisfies Partial<Position>)
  return reset
}

function observe(id: string, threadId: string, message: MessageHead, receivedAt: number): { event: EventDraft; resource: ResourceDraft } {
  const direction = message.labelIds.includes(SENT) ? "sent" : "received"
  const line = (name: string, max = ADDRESSES_MAX) => headerText(message.header(name), max)
  const subject = line("Subject", SUBJECT_MAX)
  const from = line("From")
  const { labelIds } = message
  return {
    event: {
      type: `gmail.thread.${direction}`,
      dedupKey: `${id}:${direction}`,
      resourceExternalId: threadId,
      actor: senderAddress(message.header("From")),
      occurredAt: receivedAt,
      before: null,
      after: { subject, from, direction },
      payload: JSON.stringify({
        messageId: id,
        threadId,
        labelIds,
        internalDate: receivedAt,
        direction,
        subject,
        from,
        to: line("To"),
        cc: line("Cc"),
        rfc822MessageId: line("Message-ID"),
        inReplyTo: line("In-Reply-To"),
        listId: line("List-Id"),
      }),
    },
    resource: {
      type: "thread",
      externalId: threadId,
      title: subject,
      url: `https://mail.google.com/mail/#all/${threadId}`,
      state: direction,
      data: { lastMessageId: id, labelIds },
      createdAt: null,
      // 順番どおりに読めなくても、スレッドの今の状態は最後に届いたメールで決まる
      updatedAt: receivedAt,
    },
  }
}

async function readPending(api: GmailApi, ctx: PollContext, pending: Map<string, Waiting>, startedAt: number, now: number): Promise<Observation> {
  const replied = new Set([...pending.values()].filter((w) => w.sent).map((w) => w.threadId))
  const asked = new Set([...replied].slice(0, PREVIOUS_MAX))
  const observed = new Set(asked.size > 0 ? (await ctx.previous([...asked])).keys() : [])
  const observation = empty()
  let reads = 0
  for (const [id, { threadId, sent, notBefore }] of [...pending]) {
    if (sent && !observed.has(threadId)) {
      if (!asked.has(threadId)) break
      pending.delete(id)
      continue
    }
    if (reads === MESSAGES_PER_POLL || (reads > 0 && Date.now() - startedAt > READ_FOR_MS)) break
    reads++
    const message = await api.head(id, HEADERS)
    pending.delete(id)
    if (message === null || message.labelIds.includes(DRAFT)) continue
    const receivedAt = message.internalDate ?? now
    if (receivedAt < notBefore) continue
    const { event, resource } = observe(id, threadId, message, receivedAt)
    observation.events.push(event)
    observation.resources.push(resource)
    observed.add(threadId)
  }
  return observation
}

export function gmailPoller(source: GmailSource, deps: { accessToken: AccessToken }): Poller {
  const { id, labels, everyMinutes } = source
  const streams = [...new Set([...labels, SENT])]
  return {
    name: id,
    everyMinutes,
    adapter: { id },
    cost: { queries: 1, requests: 1 + 4 + MESSAGES_PER_POLL },
    async poll(position, now, ctx): Promise<PollResult> {
      const startedAt = Date.now()
      const at = position === null ? null : readPosition(position, id)
      const api = await gmailApi(ctx, deps.accessToken, now)
      if (at === null) {
        const historyId = await api.currentHistoryId()
        return { observation: empty(), position: writePosition({ since: now, readAt: now, historyId, round: null, pending: new Map() }) }
      }
      const hasRoom = at.pending.size + PAGE_SIZE * streams.length <= PENDING_MAX
      // 取り直しで埋めた分を読み終える前に戻ると、404 が続いたときに、取り直すだけで1通も読まない
      const isCatchingUp = [...at.pending.values()].some((w) => w.notBefore > 0)
      if (hasRoom && !isCatchingUp && !(await readHistory(api, at, labels, streams, now))) {
        const reset = await resync(api, at, labels, streams, now)
        return { observation: { events: [reset], resources: [] }, position: writePosition(at), more: at.pending.size > 0 }
      }
      const observation = await readPending(api, ctx, at.pending, startedAt, now)
      return { observation, position: writePosition(at), more: at.round !== null || at.pending.size > 0 }
    },
  }
}
