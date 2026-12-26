export const MASKED_COLUMNS: Record<string, string[]> = {
  events: ["received_at"],
  items: ["last_received_at"],
  foreign_installations: ["received_at"],
  action_requests: ["requested_at", "updated_at"],
}

export const RECEIVED_AT_REFS: Record<string, string[]> = {
  items: ["last_received_at"],
  action_requests: ["requested_at"],
}

export type HtmlMask = { selector: string; shows: string; attribute?: string }

export const MASKED_HTML: HtmlMask[] = [
  { selector: '[data-testid="last-received"]', shows: "/ の「最後に受けた時刻」（events.received_at の最大）" },
  { selector: '[data-testid="history"] > tbody > tr > td:nth-child(1)', shows: "/item の履歴の「受けた時刻」（events.received_at）" },
  { selector: '[data-testid="action-requests"] > tbody > tr > td:nth-child(1)', shows: "/item の action の「頼んだ時刻」（action_requests.requested_at）" },
  { selector: '[data-testid="collection-start"]', shows: "/stats の「集計の開始」（events.received_at の最小）", attribute: "data-ms" },
]

/** 名前だけを変えた所。前の名前を今の名前に写してから比べる。書いてある全文と1文字でも違えば写さない */
export type Renamed = { former: string; now: string; shows: string }

export const RENAMED_HTML: Renamed[] = [
  { former: "<h2>Yonabe</h2>", now: "<h2>action</h2>", shows: "/item の、頼んだ結果の表の見出し" },
  { former: '<table data-testid="yonabe">', now: '<table data-testid="action-requests">', shows: "/item の、頼んだ結果の表" },
  { former: 'data-testid="yonabe-run"', now: 'data-testid="action-run"', shows: "/item の表の run の欄" },
  { former: 'data-testid="yonabe-pr"', now: 'data-testid="action-pr"', shows: "/item の表の PR の欄" },
  { former: " は YONABE_SENDERS にいない", now: " は ACTION_SENDERS にいない", shows: "/item の表の、頼まなかった理由" },
]

export const RENAMED_VALUES: Record<string, Record<string, Renamed[]>> = {
  action_requests: { reason: [{ former: " は YONABE_SENDERS にいない", now: " は ACTION_SENDERS にいない", shows: "頼まなかった理由" }] },
}

export type RenameCount = { former: number; now: number }

export const renameCounts = (names: Renamed[]): RenameCount[] => names.map(() => ({ former: 0, now: 0 }))

export function renameIn(text: string, names: Renamed[], counts: RenameCount[]): string {
  return names.reduce((left, r, i) => {
    counts[i].now += left.split(r.now).length - 1
    const parts = left.split(r.former)
    counts[i].former += parts.length - 1
    return parts.join(r.now)
  }, text)
}

/** 1つの版に、前の名前と今の名前の両方があるか、どちらも無ければ、対応が当たっていない。呼び手は比べずに止める */
export function renameReport(names: Renamed[], counts: RenameCount[]): { lines: string[]; problems: string[] } {
  return {
    lines: names.flatMap((r, i) => (counts[i].former > 0 ? [`${r.shows}: ${r.former} を ${r.now} として読んだ（${counts[i].former} か所）`] : [])),
    problems: names.flatMap((r, i) => (counts[i].former > 0 === counts[i].now > 0 ? [`${r.shows}: ${r.former} が ${counts[i].former} か所、${r.now} が ${counts[i].now} か所`] : [])),
  }
}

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

export const MASKED_FAKE_ACTION_FIELDS = ["at"]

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
