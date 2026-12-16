import { PollError, type Poller, type PollResult } from "../../core/poll"
import type { StoredResource } from "../../core/store"
import type { EventDraft, Observation, ResourceDraft } from "../../core/types"
import type { Credential } from "../credentials"
import { FREEE_PAGE_SIZE, freeeApi, type Deal, type FreeeApi, type WalletTxn } from "./api"
import { freeeToken } from "./oauth"
import { FREEE_KEYS, type FreeeSource } from "./settings"

const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const JST = 9 * HOUR

export const DEAL_PAGES = 5
export const DEALS_MAX = DEAL_PAGES * FREEE_PAGE_SIZE
export const DETAILS_PER_POLL = 5
// ctx.previous は1回で100件まで引ける
export const NEW_PER_POLL = 100 - DETAILS_PER_POLL
export const TXN_DAYS = 7
// 取り合いの持ち時間（60秒）のうちに結果を書けるよう、要求1回の上限（10秒）を残して読むのをやめる
export const READ_FOR_MS = 40_000

const TOKEN_REQUESTS = 1
const TXN_REQUESTS = 1
const REQUESTS_PER_POLL = TOKEN_REQUESTS + DEAL_PAGES + DETAILS_PER_POLL + TXN_REQUESTS

// 会計 API の上限は、事業所とアプリごとに1日3,000回（会計のスキーマの「プランごとの API 使用制限」）。何時に数え直すかは書かれていない。
// 日本時間の1日に DAILY_MAX までにすれば、どの時刻から24時間を数えても、またぐ2日の合計が 2 * DAILY_MAX を超えない。
// 失敗した poll の要求は数えられないので、その分を残す
export const DAILY_MAX = 1_400
/** 1日の初めから使える分。残りは、1日の中で少しずつ使えるようになる */
export const DAILY_BURST = 700

type Txns = {
  /** 初めての分を覚え終えたか。終えるまで Event を作らない */
  isReady: boolean
  /** 前に読み終えたときの、いちばん新しい明細。ここまで読めば、その先は見ている */
  newest: number | null
  /** 何ページも読む途中の位置。取引日の初めを変えると並びが詰まって飛ぶので、読み終えるまで始めの値を使う */
  round: { from: string; newest: number | null; offset: number } | null
  /** 取引日ごとの、見た明細 */
  seen: Record<string, number[]>
}
type Position = {
  companyId: number
  /** 前に読んだ一覧の、発生日の初め。null なら、まだ一覧を読んでいない */
  from: string | null
  /** 未決済の一覧にあった取引 */
  open: number[]
  /** 一覧から消え、詳細をまだ読んでいない取引 */
  missing: number[]
  txns: Txns
  /** 日本時間の日付と、その日に送った要求の数 */
  sent: { day: string; count: number }
}

const empty = (): Observation => ({ events: [], resources: [] })
const jstDate = (at: number) => new Date(at + JST).toISOString().slice(0, 10)
const startOfJstDay = (at: number) => Math.floor((at + JST) / DAY) * DAY - JST

const startedNow = (companyId: number, now: number): Position => ({
  companyId,
  from: null,
  open: [],
  missing: [],
  txns: { isReady: false, newest: null, round: null, seen: {} },
  sent: { day: jstDate(now), count: 0 },
})

const isIds = (value: unknown) => Array.isArray(value) && value.every(Number.isSafeInteger)
function isPosition(p: Position): boolean {
  return isIds([p.companyId, p.sent.count, ...(p.txns.round ? [p.txns.round.offset] : [])]) && (p.from === null || typeof p.from === "string") && (p.txns.round === null || typeof p.txns.round.from === "string") && isIds(p.open) && isIds(p.missing) && typeof p.sent.day === "string" && typeof p.txns.isReady === "boolean" && Object.values(p.txns.seen).every(isIds)
}

function readPosition(position: string | null, { id, companyId }: FreeeSource, now: number): Position {
  // "" は、初めての poll がトークンの更新だけで終わったとき
  if (!position) return startedNow(companyId, now)
  let p: Position
  try {
    p = JSON.parse(position) as Position
    if (!isPosition(p)) throw new Error()
  } catch {
    // 初めてとして読み直すと、その間の変化が黙って落ちる
    throw new Error(`${id} の前回の位置が読めない`)
  }
  const sent = p.sent.day === jstDate(now) ? p.sent : { day: jstDate(now), count: 0 }
  return p.companyId === companyId ? { ...p, sent } : { ...startedNow(companyId, now), sent }
}

/** 1日の量を超えないよう、使った分に見合う時刻まで待つ */
function assertPace({ count }: Position["sent"], now: number): void {
  const share = Math.max(0, count + REQUESTS_PER_POLL - DAILY_BURST) / (DAILY_MAX - DAILY_BURST)
  const opensAt = startOfJstDay(now) + Math.min(share, 1) * DAY
  if (opensAt > now) throw new PollError("limited", "freee の1日の要求の上限を超えないよう、間隔を伸ばす", Math.ceil(opensAt))
}

async function readUnsettled(api: FreeeApi, from: string, isLate: () => boolean): Promise<Deal[]> {
  const deals = new Map<number, Deal>()
  for (let offset = 0, total = 1; offset < total; offset += FREEE_PAGE_SIZE) {
    if (isLate()) throw new Error("freee の応答が遅く、取引の一覧を持ち時間のうちに読み終えない")
    const page = await api.unsettledDeals({ from, offset })
    total = page.total
    // 途中で切ると、切った分が決済されたように見える
    if (total > DEALS_MAX) throw new PollError("config", `未決済の取引が ${DEALS_MAX} 件を超えた。lookbackDays を短くする`)
    for (const deal of page.deals) deals.set(deal.id, deal)
  }
  return [...deals.values()]
}

/** 一覧を前の集まりと比べ、at を進める。1回に入りきらない新しい取引は、次の一覧でもう一度見つかる */
function compare(at: Position, listed: Deal[], from: string): { appeared: Deal[]; more: boolean } {
  const known = new Set(at.open)
  // lookbackDays を伸ばすと、前は範囲の外だった取引が並ぶ。新しく未決済になったのではない
  const wasOutside = (deal: Deal) => at.from === null || deal.issueDate < at.from
  const fresh = listed.filter((deal) => !known.has(deal.id) && !wasOutside(deal))
  const appeared = fresh.slice(0, NEW_PER_POLL)
  const left = new Set(fresh.slice(NEW_PER_POLL).map((deal) => deal.id))
  const present = new Set(listed.map((deal) => deal.id))
  at.missing = at.open.filter((id) => !present.has(id))
  at.open = [...present].filter((id) => !left.has(id))
  at.from = from
  return { appeared, more: left.size > 0 }
}

type Left = { id: number; deal: Deal | null }

/** 一覧に無いだけでは、決済されたとは限らない。範囲の外に出たときと、ページの境目で飛んだときがある */
async function readMissing(api: FreeeApi, at: Position, isLate: () => boolean): Promise<Left[]> {
  const left: Left[] = []
  for (const id of at.missing.slice(0, DETAILS_PER_POLL)) {
    if (isLate()) break
    const deal = await api.deal(id)
    at.missing = at.missing.filter((other) => other !== id)
    if (deal?.status !== "unsettled") left.push({ id, deal })
    else if (at.from !== null && deal.issueDate >= at.from) at.open.push(id)
  }
  return left
}

async function readTxns(api: FreeeApi, txns: Txns, now: number): Promise<WalletTxn[]> {
  const { from, offset } = txns.round ?? { from: jstDate(now - TXN_DAYS * DAY), offset: 0 }
  const page = await api.incomingTxns({ from, offset })
  const newest = txns.round ? txns.round.newest : (page[0]?.id ?? null)
  const seen = new Set(Object.values(txns.seen).flat())
  const unseen = page.filter((txn) => !seen.has(txn.id))
  const received = txns.isReady ? unseen : []

  txns.seen = Object.fromEntries(Object.entries(txns.seen).filter(([date]) => date >= from))
  for (const { id, date } of unseen) txns.seen[date] = [...(txns.seen[date] ?? []), id]
  // 新しい順なので、読む間に増えた明細は後ろへずれるだけで、飛ばない
  const isDone = page.length < FREEE_PAGE_SIZE || page.some((txn) => txn.id === txns.newest)
  if (isDone) Object.assign(txns, { isReady: true, newest, round: null } satisfies Partial<Txns>)
  else txns.round = { from, newest, offset: offset + FREEE_PAGE_SIZE }
  return received
}

type Move = "unsettled" | "settled" | "removed"
type Made = { event: EventDraft; resource: ResourceDraft }

function beforeOf(move: Move, known: StoredResource | undefined): EventDraft["before"] {
  if (!known) return null
  const { amount = null, dueAmount = null, dueDate = null } = known.data
  if (move === "unsettled") return { status: known.state, amount, dueAmount, dueDate }
  // 範囲の外にある間に変わった取引の行は、決済の直前の状態ではない
  return known.state === "unsettled" ? { status: known.state, dueAmount } : null
}

export function freeePoller(source: FreeeSource, deps: { credential: Credential<(typeof FREEE_KEYS)[number]> }): Poller {
  const { id, companyId, everyMinutes, lookbackDays } = source
  const dealId = (deal: number) => `${companyId}/deal/${deal}`

  function dealChange(move: Move, deal: number, read: Deal | null, known: StoredResource | undefined, now: number): Made {
    const transitions = (typeof known?.data.transitions === "number" ? known.data.transitions : 0) + 1
    const { amount = null, dueAmount = null, dueDate = null } = read ?? known?.data ?? {}
    const resource: ResourceDraft = { type: "deal", externalId: dealId(deal), title: null, url: null, state: move, data: { amount, dueAmount, dueDate, transitions }, createdAt: null, updatedAt: now }
    const paymentDate = read?.paymentDate ?? null
    const details = read && { amount, dueAmount, issueDate: read.issueDate, dueDate, paymentDate, partnerId: read.partnerId, refNumber: read.refNumber }
    return {
      event: {
        type: `freee.deal.${move}`,
        // 同じ取引が、決済済みと未決済を行き来できる。回数は D1 の行から決めるので、結果を書けずに見つけ直しても同じ鍵になる
        dedupKey: `${dealId(deal)}:${move}:${transitions}`,
        resourceExternalId: dealId(deal),
        actor: null,
        occurredAt: now,
        before: beforeOf(move, known),
        after: { unsettled: { status: move, amount, dueAmount, dueDate }, settled: { status: move, dueAmount, paymentDate }, removed: { status: move } }[move],
        payload: JSON.stringify({ dealId: deal, companyId, status: move, ...details }),
      },
      resource,
    }
  }

  function received(txn: WalletTxn, now: number): Made {
    const externalId = `${companyId}/wallet_txn/${txn.id}`
    const { id: txnId, ...rest } = txn
    return {
      event: { type: "freee.wallet_txn.received", dedupKey: `${externalId}:received`, resourceExternalId: externalId, actor: null, occurredAt: now, before: null, after: null, payload: JSON.stringify({ txnId, ...rest }) },
      resource: { type: "wallet_txn", externalId, title: null, url: null, state: null, data: {}, createdAt: null, updatedAt: now },
    }
  }

  return {
    name: id,
    everyMinutes,
    adapter: { id },
    // 認証の値に4回まで、読めた poll では ctx.previous に1回
    cost: { queries: 4, requests: REQUESTS_PER_POLL },
    async poll(position, now, ctx): Promise<PollResult> {
      if (!deps.credential.ok) throw new PollError("config", deps.credential.error)
      const startedAt = Date.now()
      const isLate = () => Date.now() - startedAt > READ_FOR_MS
      const at = readPosition(position, source, now)
      assertPace(at.sent, now)
      const token = await freeeToken(ctx, `${source.kind}:${source.credential}`, deps.credential.value, now)
      if (token === null) return { observation: empty(), position: position ?? "", more: true }

      const counted = {
        fetch: (input: string, init?: RequestInit) => {
          at.sent.count++
          return ctx.fetch(input, init)
        },
      }
      const api = freeeApi(counted, token, companyId, now)
      const txns = await readTxns(api, at.txns, now)
      const from = jstDate(now - lookbackDays * DAY)
      // 詳細の読み残しがある間は、一覧を読み直さない
      const { appeared, more } = at.missing.length > 0 ? { appeared: [], more: true } : compare(at, await readUnsettled(api, from, isLate), from)
      const left = await readMissing(api, at, isLate)

      const known = await ctx.previous([...appeared.map((deal) => deal.id), ...left.map((deal) => deal.id)].map(dealId))
      const made = [
        ...appeared
          // 一覧の範囲を出入りしただけで、前に見た状態のままの取引
          .filter((deal) => known.get(dealId(deal.id))?.state !== "unsettled")
          .map((deal) => dealChange("unsettled", deal.id, deal, known.get(dealId(deal.id)), now)),
        ...left.map(({ id: deal, deal: read }) => dealChange(read === null ? "removed" : "settled", deal, read, known.get(dealId(deal)), now)),
        ...txns.map((txn) => received(txn, now)),
      ]
      return {
        observation: { events: made.map((m) => m.event), resources: made.map((m) => m.resource) },
        position: JSON.stringify(at),
        more: more || at.missing.length > 0 || at.txns.round !== null,
      }
    },
  }
}
