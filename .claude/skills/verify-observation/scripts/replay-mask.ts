export const MASKED_COLUMNS: Record<string, string[]> = {
  events: ["received_at"],
  items: ["last_received_at"],
  foreign_installations: ["received_at"],
  yonabe_requests: ["requested_at", "updated_at"],
}

export const RECEIVED_AT_REFS: Record<string, string[]> = {
  items: ["last_received_at"],
  yonabe_requests: ["requested_at"],
}

export type HtmlMask = { selector: string; shows: string; attribute?: string }

export const MASKED_HTML: HtmlMask[] = [
  { selector: '[data-testid="last-received"]', shows: "/ の「最後に受けた時刻」（events.received_at の最大）" },
  { selector: '[data-testid="history"] > tbody > tr > td:nth-child(1)', shows: "/item の履歴の「受けた時刻」（events.received_at）" },
  { selector: '[data-testid="yonabe"] > tbody > tr > td:nth-child(1)', shows: "/item の Yonabe の「頼んだ時刻」（yonabe_requests.requested_at）" },
  { selector: '[data-testid="collection-start"]', shows: "/stats の「集計の開始」（events.received_at の最小）", attribute: "data-ms" },
]

/** 新しい版にだけ足した要素。比べる前に外す。書いてある全文と1文字でも違えば外さない */
export type AddedHtml = { path: string; testid: string; html: string }

export const ADDED_HTML: AddedHtml[] = [{ path: "/", testid: "inbox-entry", html: '<a href="/inbox" data-testid="inbox-entry">自分の番</a>' }]

/** path は GET した住所。同じ data-testid の要素がほかにもあるとき、別の住所にあるときも外さない */
export function removeAdded(html: string, path: string): { html: string; removed: string[]; refused: string[] } {
  const removed: string[] = []
  const refused: string[] = []
  let left = html
  for (const added of ADDED_HTML) {
    const marks = left.split(`"${added.testid}"`).length - 1
    if (marks === 0) continue
    if (path.split("?")[0] === added.path && marks === 1 && left.includes(added.html)) {
      left = left.replace(added.html, () => "")
      removed.push(added.testid)
    } else refused.push(`${added.testid}: ${marks} 個`)
  }
  return { html: left, removed, refused }
}

export const MASKED_FAKE_YONABE_FIELDS = ["at"]

const JST_TIME = /\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}/g
const JST_OFFSET_MS = 9 * 3_600_000

export type Window = { sinceMs: number; untilMs: number }

export function inWindow(ms: number, w: Window): boolean {
  return Number.isInteger(ms) && ms >= w.sinceMs && ms <= w.untilMs
}

function jstTextInWindow(text: string, w: Window): boolean {
  const m = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})$/.exec(text)
  if (!m) return false
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - JST_OFFSET_MS
  return ms >= Math.floor(w.sinceMs / 60_000) * 60_000 && ms <= w.untilMs
}

export type MaskCount = { masked: number; refused: string[] }

function maskText(raw: string, shows: string, w: Window, count: MaskCount): string {
  const hits = raw.match(JST_TIME) ?? []
  if (hits.length !== 1 || !jstTextInWindow(hits[0], w)) {
    if (raw.trim() !== "") count.refused.push(`${shows}: ${JSON.stringify(raw)}`)
    return raw
  }
  count.masked++
  return raw.replace(hits[0], "<masked>")
}

export async function maskHtml(html: string, w: Window): Promise<{ html: string; count: MaskCount }> {
  const count: MaskCount = { masked: 0, refused: [] }
  let rewriter = new HTMLRewriter()
  for (const m of MASKED_HTML) {
    let buf = ""
    rewriter = rewriter.on(m.selector, {
      element(el) {
        if (!m.attribute) return
        const v = el.getAttribute(m.attribute)
        if (v !== null && /^\d+$/.test(v) && inWindow(Number(v), w)) {
          el.setAttribute(m.attribute, "<masked>")
          count.masked++
        } else if (v !== null && v !== "") count.refused.push(`${m.shows} ${m.attribute}: ${JSON.stringify(v)}`)
      },
      text(t) {
        buf += t.text
        if (!t.lastInTextNode) {
          t.remove()
          return
        }
        t.replace(maskText(buf, m.shows, w, count), { html: true })
        buf = ""
      },
    })
  }
  return { html: await rewriter.transform(new Response(html)).text(), count }
}
