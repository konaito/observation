import { retryAfterAt } from "../../core/hooks/classify"
import { PollError, type PollContext } from "../../core/poll"
import { googleFetch, googleJson, type AccessToken } from "../google/oauth"

const BASE = "https://gmail.googleapis.com/gmail/v1/users/me"
const MINUTE = 60_000
export const GMAIL_LIMITED_MS = 5 * MINUTE
export const GMAIL_DAILY_LIMITED_MS = 60 * MINUTE
export const GMAIL_MAX_RESPONSE_BYTES = 2 * 1024 * 1024

// https://developers.google.com/workspace/gmail/api/guides/handle-errors
const RATE_LIMITED = ["rateLimitExceeded", "userRateLimitExceeded", "RATE_LIMIT_EXCEEDED"]
const DAILY_LIMITED = ["dailyLimitExceeded", "quotaExceeded"]
const SCOPE_MISSING = ["insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"]

const REASON = /^[A-Za-z_]{1,60}$/
const ID = /^[A-Za-z0-9_-]{1,64}$/
const HISTORY_ID = /^\d{1,20}$/
const PAGE_TOKEN_MAX = 2_000

export type Found = { id: string; threadId: string }
export type HistoryPage = { added: Found[]; historyId: string; nextPageToken: string | null }
export type SearchPage = { messages: Found[]; nextPageToken: string | null }
export type MessageHead = {
  labelIds: string[]
  /** Gmail が受けた時刻。無ければ null */
  internalDate: number | null
  /** 同じ名前の header が2つあれば、", " でつなぐ */
  header(name: string): string | null
}

/** null は、Gmail が 400、404、410 を返したとき。どれも、渡した id、ラベル、位置が使えない */
export type GmailApi = {
  currentHistoryId(): Promise<string>
  history(query: { startHistoryId: string; labelId: string; maxResults: number; pageToken: string | null }): Promise<HistoryPage | null>
  search(query: { q: string; labelId?: string; maxResults: number; pageToken?: string | null }): Promise<SearchPage | null>
  head(id: string, headers: readonly string[]): Promise<MessageHead | null>
  /** payload が undefined なのは、応答が長すぎるか JSON でないとき */
  full(id: string): Promise<{ payload: unknown } | null>
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const objects = (value: unknown) => (Array.isArray(value) ? value.filter(isObject) : [])

function reasonsOf(body: unknown): string[] {
  const error = isObject(body) && isObject(body.error) ? body.error : {}
  return [...objects(error.errors), ...objects(error.details)].flatMap((e) => (typeof e.reason === "string" && REASON.test(e.reason) ? [e.reason] : []))
}

/** auth で止めるのは、認可し直すと直るものだけにする。ほかの 403 は Google の画面で直り、secret が変わらないので、止めると戻らない */
function failure(method: string, response: Response, reasons: string[], now: number): Error {
  const text = `Gmail の ${method} の応答が ${response.status}${reasons.length > 0 ? `（${reasons[0]}）` : ""}`
  const has = (list: string[]) => response.status === 403 && reasons.some((r) => list.includes(r))
  const retryAt = retryAfterAt(response.headers.get("retry-after"), now)
  if (has(DAILY_LIMITED)) return new PollError("limited", text, retryAt ?? now + GMAIL_DAILY_LIMITED_MS)
  if (response.status === 429 || has(RATE_LIMITED)) return new PollError("limited", text, retryAt ?? now + GMAIL_LIMITED_MS)
  if (has(SCOPE_MISSING)) return new PollError("auth", `${text}。scripts/google-auth.ts で gmail.readonly を認可し直す`)
  return new Error(text)
}

function pageToken(value: unknown, method: string): string | null {
  if (value === undefined || value === null || value === "") return null
  if (typeof value === "string" && value.length <= PAGE_TOKEN_MAX) return value
  throw new Error(`Gmail の ${method} の応答の nextPageToken を読めない`)
}

function found(message: unknown, method: string): Found {
  const { id, threadId } = isObject(message) ? message : {}
  if (typeof id === "string" && ID.test(id) && typeof threadId === "string" && ID.test(threadId)) return { id, threadId }
  throw new Error(`Gmail の ${method} の応答の id を読めない`)
}

function historyId(value: unknown, method: string): string {
  if (typeof value === "string" && HISTORY_ID.test(value)) return value
  throw new Error(`Gmail の ${method} の応答の historyId を読めない`)
}

function headOf(message: Record<string, unknown>): MessageHead {
  const at = typeof message.internalDate === "string" && /^\d{1,15}$/.test(message.internalDate) ? Number(message.internalDate) : null
  const headers = objects(isObject(message.payload) ? message.payload.headers : null)
  return {
    labelIds: Array.isArray(message.labelIds) ? message.labelIds.filter((l): l is string => typeof l === "string") : [],
    internalDate: at,
    header(name) {
      const values = headers.flatMap((h) => (typeof h.name === "string" && h.name.toLowerCase() === name.toLowerCase() && typeof h.value === "string" ? [h.value] : []))
      return values.length > 0 ? values.join(", ") : null
    },
  }
}

export async function gmailApi(ctx: Pick<PollContext, "fetch">, accessToken: AccessToken, now: number): Promise<GmailApi> {
  const authorization = `Bearer ${await accessToken(ctx)}`

  async function get(method: string, path: string, params: [string, string][]): Promise<{ body: unknown } | null> {
    const what = `Gmail の ${method}`
    const response = await googleFetch(ctx, what, `${BASE}${path}?${new URLSearchParams(params)}`, { headers: { authorization, accept: "application/json" } })
    if ([400, 404, 410].includes(response.status)) {
      await response.body?.cancel().catch(() => {})
      return null
    }
    const body = await googleJson(what, response, GMAIL_MAX_RESPONSE_BYTES)
    if (!response.ok) throw failure(method, response, reasonsOf(body), now)
    return { body }
  }

  async function read(method: string, path: string, params: [string, string][]): Promise<Record<string, unknown> | null> {
    const answer = await get(method, path, params)
    if (answer === null) return null
    if (isObject(answer.body)) return answer.body
    throw new Error(`Gmail の ${method} の応答を読めない`)
  }

  const paged = (token: string | null | undefined): [string, string][] => (token ? [["pageToken", token]] : [])

  return {
    async currentHistoryId() {
      const profile = await read("users.getProfile", "/profile", [["fields", "historyId"]])
      return historyId(profile?.historyId, "users.getProfile")
    },
    async history(query) {
      const method = "users.history.list"
      const body = await read(method, "/history", [
        ["startHistoryId", query.startHistoryId],
        ["labelId", query.labelId],
        ["historyTypes", "messageAdded"],
        ["maxResults", String(query.maxResults)],
        ["fields", "history/messagesAdded/message(id,threadId),nextPageToken,historyId"],
        ...paged(query.pageToken),
      ])
      if (body === null) return null
      const added = objects(body.history).flatMap((h) => objects(h.messagesAdded).map((a) => found(a.message, method)))
      return { added, historyId: historyId(body.historyId, method), nextPageToken: pageToken(body.nextPageToken, method) }
    },
    async search(query) {
      const method = "users.messages.list"
      const body = await read(method, "/messages", [
        ["q", query.q],
        ...(query.labelId ? ([["labelIds", query.labelId]] as [string, string][]) : []),
        ["maxResults", String(query.maxResults)],
        ["fields", "messages(id,threadId),nextPageToken"],
        ...paged(query.pageToken),
      ])
      return body && { messages: objects(body.messages).map((m) => found(m, method)), nextPageToken: pageToken(body.nextPageToken, method) }
    },
    async head(id, headers) {
      const body = await read("users.messages.get", `/messages/${id}`, [
        ["format", "metadata"],
        ...headers.map((h): [string, string] => ["metadataHeaders", h]),
        // snippet は本文の一部なので、応答に入れさせない
        ["fields", "labelIds,internalDate,payload/headers"],
      ])
      return body && headOf(body)
    },
    async full(id) {
      const answer = await get("users.messages.get", `/messages/${id}`, [
        ["format", "full"],
        ["fields", "payload"],
      ])
      return answer && { payload: isObject(answer.body) ? answer.body.payload : undefined }
    },
  }
}

// 件名の1行の上限（RFC 5322 の2.1.1）は998文字
export const SUBJECT_MAX = 1_000
export const ADDRESSES_MAX = 4_000

/** header は送り手が書く値なので、制御文字と、対になっていないサロゲートを残さない */
export function headerText(value: string | null, max: number): string | null {
  if (value === null) return null
  const text = value
    .slice(0, max)
    .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
    .replace(/\p{Cs}/gu, "\ufffd")
    .trim()
  return text === "" ? null : text
}

/**
 * From のアドレス。表示名は送り手が自由に書けるので、アドレスに見える表示名を読まない。
 * 2つ以上の差出人など、どれが送り主かを決められない形は null
 */
export function senderAddress(from: string | null): string | null {
  const text = headerText(from, ADDRESSES_MAX)?.replace(/"(?:[^"\\]|\\.)*"/g, " ").trim()
  if (!text) return null
  const address = /^[^<>]*<([^<>\s,]+@[^<>\s,]+)>$/.exec(text)
  if (address) return /@.*,|,.*@/.test(text.slice(0, text.indexOf("<"))) ? null : address[1]
  return /^[^<>\s,]+@[^<>\s,]+$/.test(text) ? text : null
}
