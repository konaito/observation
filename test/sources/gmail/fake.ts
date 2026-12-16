import type { Database } from "bun:sqlite"
import type { PollContext, Poller, PollResult } from "../../../src/core/poll"
import { assertD1Limits, planRecord, type StoredResource } from "../../../src/core/store"
import type { AccessToken } from "../../../src/sources/google/oauth"
import { migratedExecutor } from "../../helpers/sqlite"

// 偽の Gmail。応答の形は、次の公式文書の JSON の表と例から作った（2026-12-17 に読んだ）。本物の応答は見ていない
//   https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list
//   https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages（Message、MessagePart）
//   https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages.attachments（MessagePartBody）
//   https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile
//   https://developers.google.com/workspace/gmail/api/guides/handle-errors（エラーの JSON）
//   https://developers.google.com/workspace/gmail/api/guides/performance（fields の書き方）

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR
export const T0 = 1_800_000_000_000

export const TOKEN = "ya29.example-access-token"
export const SNIPPET = "snippet-of-the-body"
export const accessToken: AccessToken = async (ctx) => {
  await ctx.fetch("https://oauth2.googleapis.com/token", { method: "POST" })
  return TOKEN
}

export type Part = { mimeType: string; filename?: string; headers?: { name: string; value: string }[]; body?: { size?: number; data?: string; attachmentId?: string }; parts?: Part[] }
export type Mail = { id: string; threadId: string; labelIds: string[]; internalDate: number; headers: [string, string][]; part?: Part }
export type Delivery = { thread?: string; labels?: string[]; at: number; from?: string; subject?: string; headers?: [string, string][]; part?: Part }

/** https://developers.google.com/workspace/gmail/api/guides/handle-errors の例と同じ形 */
export const apiError = (code: number, reason: string, init: ResponseInit = {}, message = reason, domain = "usageLimits") =>
  new Response(JSON.stringify({ error: { errors: [{ domain, reason, message }], code, message } }), { status: code, headers: { "content-type": "application/json" }, ...init })

type Fields = Map<string, Fields>
function parseFields(text: string): Fields {
  let at = 0
  function list(): Fields {
    const fields: Fields = new Map()
    for (;;) {
      const name = /^[A-Za-z]+/.exec(text.slice(at))?.[0]
      if (!name) throw new Error(`fields を読めない: ${text}`)
      at += name.length
      let below: Fields = new Map()
      if (text[at] === "/") {
        at++
        const start = at
        const rest = /^[A-Za-z]+(?:\/[A-Za-z]+)*(?:\([^()]*\))?/.exec(text.slice(start))![0]
        below = parseFields(rest)
        at = start + rest.length
      } else if (text[at] === "(") {
        at++
        below = list()
        if (text[at++] !== ")") throw new Error(`fields の括弧が閉じない: ${text}`)
      }
      fields.set(name, below)
      if (text[at] !== ",") return fields
      at++
    }
  }
  const fields = list()
  if (at !== text.length) throw new Error(`fields を最後まで読めない: ${text}`)
  return fields
}

function pick(value: unknown, fields: Fields): unknown {
  if (fields.size === 0) return value
  if (Array.isArray(value)) return value.map((v) => pick(v, fields))
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(Object.entries(value).flatMap(([k, v]) => (fields.has(k) ? [[k, pick(v, fields.get(k)!)]] : [])))
}

export class FakeGmail {
  mails: Mail[] = []
  history: { id: number; mail: Mail }[] = []
  historyId = 1_000
  /** これより古い startHistoryId は404 */
  oldest = 0
  labels = new Set(["INBOX", "SENT", "DRAFT", "Label_1", "Label_2"])
  calls: URL[] = []
  /** 応答を返せば、偽の Gmail の代わりにそれを使う */
  before: (url: URL, call: number) => Response | undefined | Promise<Response | undefined> = () => undefined
  #made = 0

  deliver({ thread, labels = ["INBOX"], at, from = "Sender <sender@example.com>", subject = "件名", headers = [], part }: Delivery): Mail {
    const id = (0x18c0_0000_0000_0000n + BigInt(++this.#made)).toString(16)
    const mail: Mail = { id, threadId: thread ?? id, labelIds: labels, internalDate: at, headers: [["From", from], ["To", "owner@example.com"], ["Subject", subject], ["Message-ID", `<${id}@example.com>`], ...headers], part }
    this.mails.push(mail)
    this.historyId += 7
    this.history.push({ id: this.historyId, mail })
    return mail
  }

  remove(id: string): void {
    this.mails = this.mails.filter((m) => m.id !== id)
  }

  /** 呼んだ path の最後の部分の一覧。メールの id は番号にしない */
  called(path: string): URL[] {
    return this.calls.filter((url) => url.pathname.startsWith(`/gmail/v1/users/me/${path}`))
  }

  fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input)
    this.calls.push(url)
    const given = await this.before(url, this.calls.length)
    if (given) return given
    if (url.host === "oauth2.googleapis.com") return Response.json({ access_token: TOKEN, expires_in: 3920, scope: "https://www.googleapis.com/auth/gmail.readonly", token_type: "Bearer" })
    if (url.origin !== "https://gmail.googleapis.com") throw new Error(`知らない宛先: ${url.origin}`)
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${TOKEN}`) return apiError(401, "authError", {}, "Invalid Credentials", "global")
    const path = url.pathname.replace("/gmail/v1/users/me/", "")
    const query = url.searchParams
    const answer = path === "profile" ? this.#profile() : path === "history" ? this.#history(query) : path === "messages" ? this.#search(query) : this.#message(path.replace("messages/", ""), query)
    if (answer instanceof Response) return answer
    const fields = query.get("fields")
    return Response.json(fields ? pick(answer, parseFields(fields)) : answer)
  }

  #profile() {
    return { emailAddress: "owner@example.com", messagesTotal: this.mails.length, threadsTotal: 1, historyId: String(this.historyId) }
  }

  #page<T>(items: T[], query: URLSearchParams): { items: T[]; nextPageToken?: string } {
    const from = Number(query.get("pageToken") ?? 0)
    const size = Number(query.get("maxResults") ?? 100)
    return { items: items.slice(from, from + size), ...(items.length > from + size && { nextPageToken: String(from + size) }) }
  }

  #history(query: URLSearchParams) {
    const start = Number(query.get("startHistoryId"))
    const label = query.get("labelId")!
    if (start < this.oldest) return apiError(404, "notFound", {}, "Requested entity was not found.", "global")
    if (!this.labels.has(label)) return apiError(400, "invalidArgument", {}, `Invalid label: ${label}`, "global")
    const { items, nextPageToken } = this.#page(this.history.filter((h) => h.id > start && h.mail.labelIds.includes(label)), query)
    const history = items.map(({ id, mail }) => {
      const message = { id: mail.id, threadId: mail.threadId, labelIds: mail.labelIds }
      return { id: String(id), messages: [message], messagesAdded: [{ message }] }
    })
    return { ...(history.length > 0 && { history }), ...(nextPageToken && { nextPageToken }), historyId: String(this.historyId) }
  }

  now = T0
  #search(query: URLSearchParams) {
    const label = query.get("labelIds")
    if (label && !this.labels.has(label)) return apiError(400, "invalidArgument", {}, `Invalid label: ${label}`, "global")
    const q = query.get("q")!
    const days = Number(/newer_than:(\d+)d/.exec(q)![1])
    const from = /from:\(([^)]*)\)/.exec(q)?.[1].split(" OR ")
    const matched = this.mails
      .filter((m) => m.internalDate > this.now - days * DAY)
      .filter((m) => !m.labelIds.includes("SPAM") && !m.labelIds.includes("TRASH"))
      .filter((m) => !label || m.labelIds.includes(label))
      // from: は表示名にも当たる（https://support.google.com/mail/answer/7190 の from:amy の例）
      .filter((m) => !from || from.some((f) => m.headers.some(([name, value]) => name === "From" && value.toLowerCase().includes(f.toLowerCase()))))
      .sort((a, b) => b.internalDate - a.internalDate)
    const { items, nextPageToken } = this.#page(matched, query)
    return { ...(items.length > 0 && { messages: items.map(({ id, threadId }) => ({ id, threadId })) }), ...(nextPageToken && { nextPageToken }), resultSizeEstimate: matched.length }
  }

  #message(id: string, query: URLSearchParams) {
    const mail = this.mails.find((m) => m.id === id)
    if (!mail) return apiError(404, "notFound", {}, "Requested entity was not found.", "global")
    const asked = query.getAll("metadataHeaders").map((h) => h.toLowerCase())
    const full = query.get("format") === "full"
    const headers = mail.headers.filter(([name]) => full || asked.includes(name.toLowerCase())).map(([name, value]) => ({ name, value }))
    const payload = full ? { partId: "", mimeType: "text/plain", filename: "", body: { size: 0 }, ...mail.part, headers: [...headers, ...(mail.part?.headers ?? [])] } : { mimeType: "text/plain", headers }
    return { id: mail.id, threadId: mail.threadId, labelIds: mail.labelIds, snippet: SNIPPET, sizeEstimate: 1234, historyId: "1", internalDate: String(mail.internalDate), payload }
  }
}

export type EventRow = { type: string; dedup_key: string; resource_id: string | null; actor: string | null; occurred_at: number; before: string | null; after: string | null; payload: string | null }
export type ResourceRow = { id: string; type: string; external_id: string; title: string | null; url: string | null; state: string | null; data: string; updated_at: number }

/** Core の runPollers と同じく、Event、Resource、位置を1つの batch の成否でそろえる。cost を超えたら投げる */
export class Runner {
  readonly db: Database
  readonly #exec
  position: string | null = null
  positions: string[] = []
  used = { queries: 0, requests: 0 }

  constructor(
    readonly poller: Poller,
    readonly gmail: FakeGmail,
  ) {
    const { db, exec } = migratedExecutor()
    this.db = db
    this.#exec = exec
  }

  #context(): PollContext {
    const { queries, requests } = this.poller.cost!
    this.used = { queries: 0, requests: 0 }
    const query = () => {
      if (++this.used.queries > queries) throw new Error("cost.queries を超えた")
    }
    return {
      exec: {
        batch: async (statements) => {
          query()
          return this.#exec.batch(statements)
        },
      },
      fetch: async (input, init) => {
        if (++this.used.requests > requests) throw new Error("cost.requests を超えた")
        return this.gmail.fetch(input, init)
      },
      previous: async (externalIds) => {
        query()
        if (externalIds.length > 100) throw new RangeError("100件を超えた")
        const rows = externalIds.flatMap((id) => this.db.query("SELECT * FROM resources WHERE id = ?").all(`${this.poller.adapter.id}:${id}`) as ResourceRow[])
        return new Map(rows.map((r) => [r.external_id, r as unknown as StoredResource]))
      },
    }
  }

  /** lost は、poll が終わった後、結果を書く前に落ちた場合 */
  async poll(now: number, { lost = false } = {}): Promise<PollResult> {
    this.gmail.now = now
    const result = await this.poller.poll(this.position, now, this.#context())
    if (lost) return result
    const statements = planRecord(this.poller.adapter, result.observation, now)
    for (const s of statements) assertD1Limits(s)
    await this.#exec.batch(statements)
    this.position = result.position
    this.positions.push(result.position)
    return result
  }

  /** more の間、毎分続ける。次の空いた時刻を返す */
  async drain(now: number, limit = 500): Promise<number> {
    for (let i = 0; i < limit; i++, now += MINUTE) if (!(await this.poll(now)).more) return now + MINUTE
    throw new Error(`${limit} 回で終わらない`)
  }

  events(): EventRow[] {
    return this.db.query("SELECT type, dedup_key, resource_id, actor, occurred_at, before, after, payload FROM observation_events ORDER BY id").all() as EventRow[]
  }

  keys(): string[] {
    return this.events().map((e) => e.dedup_key)
  }

  resources(): ResourceRow[] {
    return this.db.query("SELECT id, type, external_id, title, url, state, data, updated_at FROM resources ORDER BY id").all() as ResourceRow[]
  }

  relations(): { from_id: string; origin: string; to_id: string; type: string }[] {
    return this.db.query("SELECT from_id, origin, to_id, type FROM resource_relations ORDER BY rowid").all() as { from_id: string; origin: string; to_id: string; type: string }[]
  }

  /** D1 に書いた値の全部 */
  stored(): string {
    return JSON.stringify([this.events(), this.resources(), this.relations(), this.positions])
  }
}

/** 設計の7章の表を読む。"残す" が "残さない" の行は除く */
export function designRules(design: string, heading: string): { path: string; exposed: boolean; untrusted: boolean }[] {
  const section = design.slice(design.indexOf(`\n### ${heading}\n`)).split(/\n### /)[1]
  const rows = section.split("\n").slice(section.split("\n").findIndex((l) => l.startsWith("| path |")) + 2)
  return rows.slice(0, rows.findIndex((l) => !l.startsWith("|"))).flatMap((row) => {
    const [, names, kept, shown, untrusted] = row.split("|").map((c) => c.trim())
    if (kept !== "残す") return []
    let parent = ""
    return [...names.matchAll(/`([^`]+)`(の)?/g)].flatMap(([, name, isParent]) => {
      if (isParent) {
        parent = name
        return []
      }
      const path = /^(event|resource)\./.test(name) ? name : `${parent}.${name}`
      parent = path.slice(0, path.lastIndexOf("."))
      return [{ path, exposed: shown === "出す", untrusted: untrusted === "はい" }]
    })
  })
}

/** 書いた値のうち、8.2 の決まりの対象になる path。配列は値として1つに数える */
export function writtenPaths(events: EventRow[], resources: ResourceRow[]): Set<string> {
  const paths = new Set<string>()
  const add = (prefix: string, value: string | null) => value !== null && Object.keys(JSON.parse(value)).forEach((k) => paths.add(`${prefix}.${k}`))
  for (const e of events) {
    if (e.actor !== null) paths.add("event.actor")
    add("event.before", e.before)
    add("event.after", e.after)
    add("event.payload", e.payload)
  }
  for (const r of resources) {
    if (r.title !== null) paths.add("resource.title")
    if (r.url !== null) paths.add("resource.url")
    add("resource.data", r.data)
  }
  return paths
}
