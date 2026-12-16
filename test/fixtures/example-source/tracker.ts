import { resourceId } from "../../../src/core/ids"
import { PollError, type PollContext, type Poller } from "../../../src/core/poll"
import type { StoredResource } from "../../../src/core/store"
import type { EventDraft, Observation, ResourceDraft } from "../../../src/core/types"

export type TrackerSource = { id: string; kind: "tracker"; credential: string; retentionDays: number; expose: string[]; everyMinutes: number; project: string }

/** src/sources/credentials.ts の readCredential が返す形と同じ */
export type TrackerCredential = { ok: true; value: { token: string } } | { ok: false; error: string }

export const TRACKER_ORIGIN = "https://tracker.example.com"
// ctx.previous は1回で100件まで引ける
export const TRACKER_PAGE_SIZE = 50
export const TRACKER_COST = { queries: 1, requests: 1 }

export type Ticket = { id: string; title: string; status: string; parent: string | null; updatedAt: number }
type Page = { tickets: Ticket[]; next: string | null }

type Position = {
  /** 初めての読み取りを終えたか。終えるまで Event を作らない */
  ready: boolean
  /** この時刻より後に変わった課題を読む。前の回で読んだいちばん新しい時刻 */
  since: number
  /** 何ページも読む途中の位置 */
  cursor: string | null
  /** 読んでいる回の、いちばん新しい時刻 */
  newest: number
}

const isTicket = (t: unknown): t is Ticket => {
  const v = t as Ticket
  return typeof v === "object" && v !== null && typeof v.id === "string" && typeof v.title === "string" && typeof v.status === "string" && (v.parent === null || typeof v.parent === "string") && Number.isSafeInteger(v.updatedAt)
}

function readPosition(position: string | null, id: string): Position {
  if (position === null) return { ready: false, since: 0, cursor: null, newest: 0 }
  try {
    return JSON.parse(position) as Position
  } catch {
    // 初めてとして読み直すと、その間の変化が黙って落ちる
    throw new Error(`${id} の前回の位置が読めない`)
  }
}

function retryAtOf(response: Response, now: number): number | null {
  const seconds = Number(response.headers.get("retry-after"))
  return Number.isFinite(seconds) && seconds > 0 ? now + seconds * 1000 : null
}

/** 文に応答の本文とトークンを入れない。last_error は GET /api/sources が返す */
function failureOf(response: Response, id: string, now: number): Error {
  if (response.status === 429) return new PollError("limited", `${id}: tracker が 429 を返した`, retryAtOf(response, now))
  if (response.status === 401) return new PollError("auth", `${id}: tracker がトークンを断った（401）。トークンを作り直し、SOURCE_TRACKER を入れ直す`)
  // project の名前の誤りでも、相手の画面で権限を外したときでも 404 になる。後者は直しても指紋が変わらず、config で止めると戻らない
  if (response.status === 404) return new Error(`${id}: tracker が project を見つけない（404）`)
  return new Error(`${id}: tracker が ${response.status} を返した`)
}

async function readPage(ctx: PollContext, source: TrackerSource, token: string, at: Position, now: number): Promise<Page> {
  const query = new URLSearchParams({ updated_since: String(at.since), limit: String(TRACKER_PAGE_SIZE), ...(at.cursor !== null && { cursor: at.cursor }) })
  const response = await ctx.fetch(`${TRACKER_ORIGIN}/api/projects/${encodeURIComponent(source.project)}/tickets?${query}`, { headers: { authorization: `Bearer ${token}` } })
  if (!response.ok) throw failureOf(response, source.id, now)
  const body = (await response.json()) as Page
  if (!Array.isArray(body.tickets) || !body.tickets.every(isTicket) || !(body.next === null || typeof body.next === "string") || body.tickets.length > TRACKER_PAGE_SIZE) {
    throw new Error(`${source.id}: tracker の応答の形が違う`)
  }
  return body
}

function resourceOf(source: TrackerSource, ticket: Ticket): ResourceDraft {
  return {
    type: "ticket",
    externalId: ticket.id,
    title: ticket.title,
    url: `${TRACKER_ORIGIN}/${encodeURIComponent(source.project)}/tickets/${encodeURIComponent(ticket.id)}`,
    state: ticket.status,
    data: { parent: ticket.parent },
    createdAt: null,
    updatedAt: ticket.updatedAt,
    relationSets: [{ origin: "tracker.parent", relations: ticket.parent === null ? [] : [{ toId: resourceId(source.id, ticket.parent), type: "child_of" }] }],
  }
}

/** 前の状態と比べて、変わった分だけ Event にする。updated_since は同じ時刻の課題をもう1度返すので、変わっていなければ何も作らない */
function changeOf(source: TrackerSource, ticket: Ticket, before: StoredResource | undefined): EventDraft[] {
  const payload = JSON.stringify({ id: ticket.id, project: source.project, status: ticket.status, title: ticket.title, parent: ticket.parent })
  const base = { resourceExternalId: ticket.id, actor: null, occurredAt: ticket.updatedAt, payload }
  if (before === undefined) return [{ ...base, type: "tracker.ticket.created", dedupKey: `${ticket.id}:created`, before: null, after: { status: ticket.status, title: ticket.title } }]
  const changed = {
    ...(before.state !== ticket.status && { status: [before.state, ticket.status] }),
    ...(before.title !== ticket.title && { title: [before.title, ticket.title] }),
  }
  const keys = Object.keys(changed) as (keyof typeof changed)[]
  if (keys.length === 0) return []
  return [
    {
      ...base,
      type: "tracker.ticket.updated",
      // 取りこぼしを後で埋めても、同じ版の変化は同じ鍵になる
      dedupKey: `${ticket.id}:${ticket.updatedAt}`,
      before: Object.fromEntries(keys.map((k) => [k, changed[k]![0]])),
      after: Object.fromEntries(keys.map((k) => [k, changed[k]![1]])),
    },
  ]
}

/** registry.ts の POLLING の表から (source, credential, shared) で呼ぶ。fingerprint は registry が付ける */
export function trackerPoller(source: TrackerSource, credential: TrackerCredential): Poller {
  return {
    name: source.id,
    everyMinutes: source.everyMinutes,
    adapter: { id: source.id },
    cost: TRACKER_COST,
    async poll(position, now, ctx) {
      // 秘密の値を入れ直すと指紋が変わり、次の tick で戻る
      if (!credential.ok) throw new PollError("config", credential.error)
      const at = readPosition(position, source.id)
      const page = await readPage(ctx, source, credential.value.token, at, now)
      const previous = await ctx.previous(page.tickets.map((t) => t.id))
      const observation: Observation = {
        events: at.ready ? page.tickets.flatMap((t) => changeOf(source, t, previous.get(t.id))) : [],
        resources: page.tickets.map((t) => resourceOf(source, t)),
      }
      const newest = Math.max(at.newest, at.since, ...page.tickets.map((t) => t.updatedAt))
      const next: Position = page.next === null ? { ready: true, since: newest, cursor: null, newest } : { ...at, cursor: page.next, newest }
      return { observation, position: JSON.stringify(next), more: page.next !== null }
    },
  }
}
