// Google カレンダーの events.list の代わり。本物の応答は写していない。公式文書に応答の全文の例は無いので、次のページの欄の定義と例から組んだ（2026-12-17 に読んだ）。
//   欄と引数、ページ、syncToken と一緒に使えない引数: https://developers.google.com/workspace/calendar/api/v3/reference/events/list
//   予定の欄、取り消した予定で保証される欄: https://developers.google.com/workspace/calendar/api/v3/reference/events
//   差分と410: https://developers.google.com/workspace/calendar/api/guides/sync
//   取り消した回の例、空き時間だけの権限: https://developers.google.com/workspace/calendar/api/guides/recurringevents
//   エラーの本文: https://developers.google.com/workspace/calendar/api/guides/errors
// 回の id の形（<元の id>_<開始>）は文書に無い。仮に置いた形で、Adapter は読まない
export type Raw = { id: string; [key: string]: unknown }

type Stored = { seq: number; raw: Raw; everyMs?: number }

const iso = (at: number) => new Date(at).toISOString()
export const timed = (at: number) => ({ dateTime: iso(at), timeZone: "UTC" })
export const allDay = (date: string) => ({ date })

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=UTF-8", ...headers } })

export const googleError = (status: number, reason: string, domain = "global", message = reason) => json(status, { error: { errors: [{ domain, reason, message }], code: status, message } })

const CANNOT_JOIN_SYNC = ["iCalUID", "orderBy", "privateExtendedProperty", "q", "sharedExtendedProperty", "timeMin", "timeMax", "updatedMin"]
const PAGE_LIMIT = 250

export class FakeCalendar {
  accessRole = "owner"
  private seq = 0
  private oldestToken = 0
  private items = new Map<string, Stored>()

  /** everyMs を渡すと、終わりの無い繰り返しの元の予定になる */
  put(raw: Raw, everyMs?: number): void {
    this.items.set(raw.id, { seq: ++this.seq, raw: { kind: "calendar#event", etag: `"${this.seq}"`, ...raw }, everyMs: everyMs ?? this.items.get(raw.id)?.everyMs })
  }

  /** 中身を変えずに、差分にもう一度出す */
  resend(id: string): void {
    this.put(this.items.get(id)!.raw)
  }

  expireTokens(): void {
    this.oldestToken = this.seq + 1
    this.seq++
  }

  list(query: URLSearchParams): Response {
    const has = (name: string) => query.has(name)
    if (has("syncToken") && (CANNOT_JOIN_SYNC.some(has) || query.get("showDeleted") === "false")) return googleError(400, "badRequest")
    const [kind, snapshot, offset] = (query.get("pageToken") ?? `new:${this.seq}:0`).split(":")
    const after = has("syncToken") ? Number(query.get("syncToken")!.split(":")[1]) : 0
    if (has("syncToken") && after < this.oldestToken) return googleError(410, "fullSyncRequired", "calendar", "Sync token is no longer valid, a full sync is required.")
    if (kind === "broken") return googleError(400, "badRequest")
    const found = query.get("singleEvents") === "true" ? this.occurrences(query) : this.stored(after, Number(snapshot), query.get("showDeleted") === "true")
    const size = Math.min(Number(query.get("maxResults") ?? PAGE_LIMIT), PAGE_LIMIT)
    const start = Number(offset)
    const isLast = start + size >= found.length
    return json(200, {
      kind: "calendar#events",
      etag: `"list${this.seq}"`,
      summary: "example",
      updated: iso(0),
      timeZone: "UTC",
      accessRole: this.accessRole,
      defaultReminders: [],
      items: found.slice(start, start + size),
      ...(isLast ? { nextSyncToken: `sync:${snapshot}` } : { nextPageToken: `page:${snapshot}:${start + size}` }),
    })
  }

  private stored(after: number, upTo: number, showDeleted: boolean): Raw[] {
    return [...this.items.values()]
      .filter((i) => i.seq > after && i.seq <= upTo && (showDeleted || i.raw.status !== "cancelled"))
      .sort((a, b) => a.seq - b.seq)
      .map((i) => i.raw)
  }

  private occurrences(query: URLSearchParams): Raw[] {
    // timeMin と timeMax はミリ秒を無視し、どちらもその時刻を含まない
    const bound = (name: string) => Math.floor(Date.parse(query.get(name)!) / 1000) * 1000
    const [min, max] = [bound("timeMin"), bound("timeMax")]
    if (!(max > min)) return [] as Raw[]
    const at = (moment: unknown) => {
      const { date, dateTime } = moment as { date?: string; dateTime?: string }
      return Date.parse(dateTime ?? `${date}T00:00:00Z`)
    }
    const exceptions = new Set([...this.items.values()].filter((i) => i.raw.recurringEventId).map((i) => i.raw.id))
    return [...this.items.values()]
      .filter(({ raw }) => raw.status !== "cancelled" && raw.start)
      .flatMap(({ raw, everyMs }): Raw[] => {
        if (!everyMs) return [raw]
        const [start, end] = [at(raw.start), at(raw.end)]
        const { recurrence: _, ...rest } = raw
        const made: Raw[] = []
        for (let k = Math.max(0, Math.floor((min - end) / everyMs)); start + k * everyMs < max; k++) {
          const shifted = start + k * everyMs
          made.push({ ...rest, id: occurrenceId(raw.id, shifted), recurringEventId: raw.id, originalStartTime: timed(shifted), start: timed(shifted), end: timed(end + k * everyMs) })
        }
        return made.filter((o) => !exceptions.has(o.id))
      })
      .filter((raw) => at(raw.start) < max && at(raw.end) > min)
  }
}

export const occurrenceId = (seriesId: string, start: number) => `${seriesId}_${iso(start).replace(/[-:]|\.\d+/g, "")}`

export type Sent = { calendarId: string; query: URLSearchParams; authorization: string | null }

/** カレンダーの id ごとの偽物を並べ、頼まれた要求を残す。answer に関数を入れると、その応答を先に返す */
export class FakeGoogle {
  sent: Sent[] = []
  answer: ((sent: Sent) => Response | null) | null = null
  constructor(readonly calendars: Record<string, FakeCalendar>) {}

  fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input)
    const path = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(url.pathname)
    if (url.origin !== "https://www.googleapis.com" || !path) throw new Error(`偽物に無い宛先: ${url.origin}${url.pathname}`)
    const sent = { calendarId: decodeURIComponent(path[1]), query: url.searchParams, authorization: new Headers(init?.headers).get("authorization") }
    this.sent.push(sent)
    const calendar = this.calendars[sent.calendarId]
    return this.answer?.(sent) ?? (calendar ? calendar.list(url.searchParams) : googleError(404, "notFound", "global", "Not Found"))
  }
}
