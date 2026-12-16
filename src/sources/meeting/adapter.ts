import type { Poller, PollResult } from "../../core/poll"
import type { EventDraft, Observation, ResourceDraft } from "../../core/types"
import { ADDRESSES_MAX, gmailApi, headerText, senderAddress, SUBJECT_MAX, type GmailApi, type MessageHead } from "../gmail/api"
import type { AccessToken } from "../google/oauth"
import { mailText, type MailText } from "./body"
import type { MeetingSource } from "./settings"

const DAY = 24 * 60 * 60_000

export const SEEN_MAX = 500
export const SEARCH_SIZE = 50
export const SEARCH_DAYS = 2
export const SEARCH_DAYS_MAX = 30
export const READS_PER_POLL = 5
export const MENTIONS_MAX = 50
// 取り合いの持ち時間（60秒）のうちに結果を書けるよう、要求2回の上限（20秒）を残して読むのをやめる
export const READ_FOR_MS = 30_000

// 文書の id の長さは公式に書かれていない。公開した文書の URL の /document/d/e/<id> を id と読まないよう、短いものを外す
const DOCUMENT = /^https:\/\/docs\.google\.com\/document\/d\/([A-Za-z0-9_-]{20,128})(?:[/?#]|$)/

export type MeetingDeps = {
  accessToken: AccessToken
  /** 本文の URL が観測している Resource を指すなら、その id */
  resourceIdFromUrl: (url: string) => string | null
}

/** 検索の結果を、新しいほうから1ページずつ読んでいる途中。days を変えると、次のページの番号が使えない */
type Scan = {
  startedAt: number
  days: number
  pageToken: string | null
  /** 全部見たページがあっても、その先へ進む。途中でやめた検索の後は、見ていないメールがその先に残りうる */
  isDeep: boolean
}
type Position = {
  /** 観測を始めた時刻 */
  since: number
  /** 最後に読み終えた検索を始めた時刻 */
  readAt: number
  scan: Scan | null
  /** 見たメールの id と、届いた時刻 */
  seen: Map<string, number>
}

const UNREADABLE: MailText = { text: "", truncated: true, urls: [] }

const writePosition = (at: Position): string => JSON.stringify({ ...at, seen: [...at.seen] })

function readPosition(position: string, id: string): Position {
  try {
    const p = JSON.parse(position)
    if (Number.isSafeInteger(p.since) && Number.isSafeInteger(p.readAt)) return { ...p, seen: new Map(p.seen) }
  } catch {}
  // 初めてとして読み直すと、その間の議事録が黙って落ちる
  throw new Error(`${id} の前回の位置が読めない`)
}

function searchDays(readAt: number, now: number): number {
  const stopped = Math.ceil((now - readAt) / DAY)
  return stopped < SEARCH_DAYS ? SEARCH_DAYS : Math.min(stopped + 1, SEARCH_DAYS_MAX)
}

/** 検索に当たりうる id だけを、新しいほうから残す。newer_than の境目が時刻か日付かは書かれていないので、1日の余りを持つ */
function forget(seen: Map<string, number>, days: number, now: number): Map<string, number> {
  const oldest = now - (days + 1) * DAY
  return new Map([...seen].filter(([, at]) => at > oldest).sort((a, b) => b[1] - a[1]).slice(0, SEEN_MAX))
}

/** Gmail の from: は表示名にも当たるので、検索の結果を設定と照らす */
function isInScope({ senders, subjectIncludes }: MeetingSource, head: MessageHead): boolean {
  const address = senderAddress(head.header("From"))?.toLowerCase()
  if (address === undefined || !senders.some((s) => s.toLowerCase() === address)) return false
  return subjectIncludes === undefined || (head.header("Subject") ?? "").toLowerCase().includes(subjectIncludes.toLowerCase())
}

function observe(id: string, threadId: string, head: MessageHead, mail: MailText, receivedAt: number, deps: MeetingDeps): { event: EventDraft; resource: ResourceDraft } {
  const subject = headerText(head.header("Subject"), SUBJECT_MAX)
  const documentId = mail.urls.map((url) => DOCUMENT.exec(url)?.[1]).find((found) => found !== undefined) ?? null
  // 既定で Hook に出す値なので、本文にある URL を写さず、id から作る
  const documentUrl = documentId && `https://docs.google.com/document/d/${documentId}`
  const externalId = documentId ? `doc/${documentId}` : `mail/${id}`
  const mentioned = new Set(mail.urls.flatMap((url) => deps.resourceIdFromUrl(url) ?? []))
  return {
    event: {
      type: "meeting.transcript.ready",
      dedupKey: id,
      resourceExternalId: externalId,
      actor: senderAddress(head.header("From")),
      occurredAt: receivedAt,
      before: null,
      after: { title: subject },
      payload: JSON.stringify({
        messageId: id,
        threadId,
        receivedAt: new Date(receivedAt).toISOString(),
        documentId,
        documentUrl,
        truncated: mail.truncated,
        subject,
        from: headerText(head.header("From"), ADDRESSES_MAX),
        text: mail.text,
      }),
    },
    resource: {
      type: "transcript",
      externalId,
      title: subject,
      url: documentUrl ?? `https://mail.google.com/mail/#all/${threadId}`,
      state: "ready",
      data: {},
      createdAt: null,
      updatedAt: receivedAt,
      relationSets: [{ origin: "meeting.links", relations: [...mentioned].slice(0, MENTIONS_MAX).map((toId) => ({ toId, type: "mentions" })) }],
    },
  }
}

export function meetingPoller(source: MeetingSource, deps: MeetingDeps): Poller {
  const { id: sourceId, senders, everyMinutes } = source
  const search = (api: GmailApi, { days, pageToken }: Pick<Scan, "days" | "pageToken">) =>
    api.search({ q: `from:(${senders.join(" OR ")}) newer_than:${days}d`, maxResults: SEARCH_SIZE, pageToken })

  return {
    name: sourceId,
    everyMinutes,
    adapter: { id: sourceId },
    cost: { queries: 0, requests: 2 + READS_PER_POLL },
    async poll(position, now, ctx): Promise<PollResult> {
      const startedAt = Date.now()
      const at = position === null ? null : readPosition(position, sourceId)
      const api = await gmailApi(ctx, deps.accessToken, now)
      const observation: Observation = { events: [], resources: [] }
      const fresh: Scan = { startedAt: now, days: at === null ? SEARCH_DAYS : searchDays(at.readAt, now), pageToken: null, isDeep: false }
      const scan = at?.scan ?? fresh
      const page = await search(api, scan)
      if (page === null) {
        if (at === null || scan.pageToken === null) throw new Error("Gmail で議事録のメールを検索できない")
        return { observation, position: writePosition({ ...at, scan: { ...fresh, isDeep: true } }) }
      }
      if (at === null) return { observation, position: writePosition({ since: now, readAt: now, scan: null, seen: new Map(page.messages.map(({ id }) => [id, now])) }) }

      const unseen = page.messages.filter(({ id }) => !at.seen.has(id))
      const read = new Set<string>()
      let left = READS_PER_POLL
      for (const { id, threadId } of unseen) {
        // 範囲の中なら、header と本文で2回使う
        if (left < 2 || (read.size > 0 && Date.now() - startedAt > READ_FOR_MS)) break
        const head = await api.head(id, ["From", "Subject"])
        left--
        const receivedAt = head?.internalDate ?? now
        read.add(id)
        at.seen.set(id, receivedAt)
        if (head === null || receivedAt < at.since || !isInScope(source, head)) continue
        const full = await api.full(id)
        left--
        if (full === null) continue
        const { event, resource } = observe(id, threadId, head, full.payload === undefined ? UNREADABLE : await mailText(full.payload), receivedAt, deps)
        observation.events.push(event)
        observation.resources.push(resource)
      }

      at.seen = forget(at.seen, scan.days, now)
      // 上限で忘れた id は、読み直すとまた忘れる。それより古い分は読まずに終える
      const isFull = read.size > 0 && ![...read].some((id) => at.seen.has(id))
      const next = unseen.length > read.size ? scan.pageToken : unseen.length > 0 || scan.isDeep ? page.nextPageToken : null
      const more = !isFull && (unseen.length > read.size || next !== null)
      return { observation, position: writePosition({ ...at, readAt: more ? at.readAt : scan.startedAt, scan: more ? { ...scan, pageToken: next } : null }), more }
    },
  }
}
