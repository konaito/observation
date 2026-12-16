// sources-local.sh の判定。sources-drive.ts が書いた facts.json だけを読む。
// 使い方: bun sources-check.ts [--self-test] <facts.json> <場面…>
import { between, check, judge, wanted, type F } from "./check-lib"

const MINUTE = 60_000
const CAL = "owner@example.com"
const DOCUMENT = "1LocalDocumentIdForTheMeetingNotes"
const GOOGLE_TOKEN = "POST oauth2.googleapis.com/token"
const FREEE_TOKEN = "POST accounts.secure.freee.co.jp/public_api/token"
const GMAIL = "GET gmail.googleapis.com/gmail/v1/users/me"
const FREEE = "GET api.freee.co.jp/api/1"

const PARTS: Record<string, string[]> = { auth: ["auth:a", "auth:b", "auth:c"] }
check("setup", "期限の来た Poller が無い tick は、偽物に要求を送らない", (f) => f.idle, { calls: 0, polled: 0 })
for (const scene of wanted) check(scene, "最後まで流れた", (f) => ({ parts: f.parts, errors: f.errors }), { parts: PARTS[scene] ?? [scene], errors: [] })

/** limitedOnce の結果。waitMs は、tick の前に測った時刻から次に動く時刻まで */
function limited(scene: string, wait: (f: F) => boolean) {
  check(scene, "429 は limited で、failures を増やさず止めもしない", (f) => [f.limited.injected, f.limited.failures, f.limited.lastError, f.limited.stopped], [[429], [0, 0], true, null])
  check(scene, "429 の後は、待つ時刻まで動かない", (f) => wait(f.limited), true)
  check(scene, "GET /api/sources は active のまま、429 の理由と次の時刻を返す", (f) => f.limited.shown, { state: "active", failures: 0, lastError: true, nextAt: true })
  check(scene, "429 の後の poll で、last_error が消える", (f) => f.limited.recovered, { failures: 0, lastError: null, succeeded: true })
}
const fiveMinutes = (l: F) => between(l.nextAt - l.at, 5 * MINUTE, 5 * MINUTE + 30_000)

check("gmail", "初めては、トークンと getProfile だけを呼び、Event を作らない", (f) => [f.first.calls, f.first.token, f.first.events], [[GOOGLE_TOKEN, `${GMAIL}/profile`], "fake-refresh-mail-1", 0])
check("gmail", "初めての位置は、その時の historyId", (f) => f.first.historyId, (f: F) => f.first.seedHistoryId)
check("gmail", "変化が無ければ、INBOX と SENT の history.list だけで、Event を作らない", (f) => [f.quiet.calls, f.quiet.labels, f.quiet.events], [[GOOGLE_TOKEN, `${GMAIL}/history`, `${GMAIL}/history`], ["INBOX", "SENT"], 0])
check("gmail", "受けたメールと、そのスレッドへの返信で、received と sent", (f) => f.changed.events, (f: F) => {
  const { asked, replied, thread } = f.changed.ids
  return [["gmail.thread.received", `${asked}:received`, `gmail:${thread}`], ["gmail.thread.sent", `${replied}:sent`, `gmail:${thread}`]]
})
check("gmail", "観測していないスレッドへの送信は、messages.get で読まない", (f) => f.changed.read, (f: F) => [f.changed.ids.asked, f.changed.ids.replied])
check("gmail", "スレッドの Resource は、最後のメールの状態と件名", (f) => f.changed.resource, { type: "thread", state: "sent", title: "Re: 請求書の件" })
check("gmail", "もう一度読んでも、Event は増えない", (f) => [f.again.events, f.again.calls.length], [0, 3])
limited("gmail", fiveMinutes)
check("gmail", "history の404で、getProfile の後に labels と SENT を検索する", (f) => [f.reset.calls, f.reset.searched], [[GOOGLE_TOKEN, `${GMAIL}/history 404`, `${GMAIL}/profile`, `${GMAIL}/messages`, `${GMAIL}/messages`], ["newer_than:2d", "newer_than:2d"]])
check("gmail", "取り直しで gmail.sync.reset を1つ書く", (f) => [f.reset.events, f.reset.after?.oldHistoryId, f.reset.after?.truncated], (f: F) => [[["gmail.sync.reset", `reset:${f.reset.oldHistoryId}`, null]], f.reset.oldHistoryId, false])
check("gmail", "取りこぼしたメールは、続きの tick で Event になり、前からあるメールは二重にならない", (f) => [f.reset.follow.events, f.reset.once], (f: F) => [[["gmail.thread.received", `${f.reset.missed}:received`, `gmail:${f.reset.thread}`]], 1])

check("gcal", "初めては全体を取り、Event を作らない", (f) => [f.first.calls, f.first.withSyncToken, f.first.events, f.first.syncToken], [[GOOGLE_TOKEN, "GET www.googleapis.com/calendar/v3/calendars/owner%40example.com/events"], 0, 0, "string"])
check("gcal", "変化が無ければ、syncToken で読み、Event を作らない", (f) => f.quiet, { synced: 1, full: 0, events: 0 })
check("gcal", "観測を始めた後に作った予定は created、前からある予定の変更は updated", (f) => f.changed.events, (f: F) => [
  ["gcal.event.created", `${CAL}/e1:${f.changed.keys.created}`, `gcal:${CAL}/e1`],
  ["gcal.event.updated", `${CAL}/e0:${f.changed.keys.moved}`, `gcal:${CAL}/e0`],
])
check("gcal", "updated の before と after は、変わった項目だけ", (f) => f.changed.change, [[{ summary: "定例" }, { summary: "定例（題を変えた）" }]])
check("gcal", "取り消した予定は cancelled", (f) => [f.cancelled.events, f.cancelled.state], (f: F) => [[["gcal.event.cancelled", `${CAL}/e1:${f.cancelled.key}`, `gcal:${CAL}/e1`]], "cancelled"])
check("gcal", "もう一度読んでも、Event は増えない", (f) => f.again.events, 0)
limited("gcal", fiveMinutes)
check("gcal", "410 で gcal.sync.reset を1つ書き、その poll では取り直さない", (f) => [f.resync.gone, f.resync.events], (f: F) => [1, [["gcal.sync.reset", `${CAL}:reset:${f.resync.readAt}`, null]]])
check("gcal", "取り直しは syncToken 無しで全体を読み、壊れている間の変更だけを Event にする", (f) => [f.resync.follow.full >= 1, f.resync.follow.events], (f: F) => [true, [["gcal.event.updated", `${CAL}/e0:${f.resync.key}`, `gcal:${CAL}/e0`]]])

const notesSearch = (days: number) => `from:(notes@example.com) newer_than:${days}d`
check("meeting", "初めては検索だけで、メールを読まず、Event を作らない", (f) => f.first, { calls: [GOOGLE_TOKEN, `${GMAIL}/messages`], searched: [notesSearch(2)], reads: [], events: 0 })
check("meeting", "変化が無ければ、検索だけで、Event を作らない", (f) => f.quiet, { calls: [GOOGLE_TOKEN, `${GMAIL}/messages`], reads: [], events: 0 })
check("meeting", "新しい議事録は、header と本文を読んで meeting.transcript.ready", (f) => [f.changed.events, f.changed.reads], (f: F) => [[["meeting.transcript.ready", f.changed.id, `meeting:doc/${DOCUMENT}`]], [`${f.changed.id}:metadata`, `${f.changed.id}:full`]])
check("meeting", "Resource は文書のリンクを指す", (f) => f.changed.resource, { type: "transcript", state: "ready", url: `https://docs.google.com/document/d/${DOCUMENT}` })
check("meeting", "もう一度読んでも、Event は増えない", (f) => f.again.events, 0)
limited("meeting", fiveMinutes)
check("meeting", "4日止まっていたら5日まで検索を広げ、止まっている間の議事録を Event にする", (f) => [f.gap.searched, f.gap.events], (f: F) => [[notesSearch(5)], [["meeting.transcript.ready", f.gap.id, `meeting:doc/${DOCUMENT}`]]])

check("freee", "初めての tick は、トークンを取るだけで、取引も明細も読まない", (f) => [f.first.calls, f.first.token, f.first.position, f.first.more, f.first.events], [[FREEE_TOKEN], "refresh-0", "", true, 0])
check("freee", "次の tick で明細と取引を読み、覚えるだけで、Event も Resource も作らない", (f) => f.second, { calls: [`${FREEE}/wallet_txns`, `${FREEE}/deals`], events: 0, resources: 0 })
check("freee", "変化が無ければ、トークンを取らずに読み、Event を作らない", (f) => f.quiet, { calls: [`${FREEE}/wallet_txns`, `${FREEE}/deals`], events: 0 })
check("freee", "決済した取引は詳細を読んで settled、新しい取引は unsettled、新しい入金は received", (f) => [f.changed.events, f.changed.details], [
  [
    ["freee.deal.settled", "1/deal/101:settled:1", "freee:1/deal/101"],
    ["freee.deal.unsettled", "1/deal/102:unsettled:1", "freee:1/deal/102"],
    ["freee.wallet_txn.received", "1/wallet_txn/9002:received", "freee:1/wallet_txn/9002"],
  ],
  ["/api/1/deals/101"],
])
check("freee", "もう一度読んでも、Event は増えない", (f) => f.again.events, 0)
limited("freee", (l) => l.nextAt === l.resetAt)
check("freee", "一覧から消えた6件は、詳細を5件読み、残りは一覧を読み直さずに次の tick で読む", (f) => f.carried, { opened: 6, first: { list: 1, details: 5, events: 5, more: true }, rest: { list: 0, details: 1, events: 1 }, settled: 6 })

check("slack", "署名つきの要求は 200 で、received の Event と Resource を書く", (f) => [f.slack.statuses.signed, f.slack.counts.afterSigned], [200, { events: 1, resources: 1 }])
check("slack", "違う secret、5分を超えた時刻、署名なしは 401 で、D1 に書かない", (f) => [f.slack.statuses.badSecret, f.slack.statuses.stale, f.slack.statuses.noSignature, f.slack.counts.afterRejected], [401, 401, 401, { events: 1, resources: 1 }])
check("slack", "event_id を変えた送り直しと、channels の外は、200 で何も増えない", (f) => [f.slack.statuses.resent, f.slack.statuses.outside, f.slack.counts.afterIgnored], [200, 200, { events: 1, resources: 1 }])
check("slack", "編集は edited の Event", (f) => [f.slack.statuses.edited, f.slack.events], (f: F) => {
  const { channel, ts, editTs } = f.slack
  return [200, [["slack.message.edited", `${channel}/${ts}:edited:${editTs}`, `slack:${channel}/${ts}`], ["slack.message.received", `${channel}/${ts}:received`, `slack:${channel}/${ts}`]]]
})
check("slack", "url_verification は署名が合うときだけ challenge を返す", (f) => [f.slack.statuses.verified, f.slack.challenge, f.slack.statuses.unverified], [200, true, 401])
check("slack", "設定に無い id は 404", (f) => f.slack.statuses.unknown, 404)
check("slack", "GET /api/sources は webhook の Source の最後に受けた時刻を返す", (f) => f.slack.shown, { method: "webhook", state: "active", received: true })

const stopped = { reason: "auth", nextAt: null, failures: 0, invalidGrant: true }
check("auth", "Google のトークンの invalid_grant で、Gmail は auth で止まる", (f) => f.a.gmail, { calls: [[`${GOOGLE_TOKEN} 400`, "fake-refresh-mail-1"]], stop: stopped, shown: "stopped" })
check("auth", "freee の更新トークンの invalid_grant で、freee は auth で止まる", (f) => f.a.freee, { calls: [[`${FREEE_TOKEN} 401`, "refresh-0"]], stop: stopped, shown: "stopped" })
check("auth", "2つが止まっている間も、Calendar と議事録は Event を作る", (f) => [f.a.others.gcal, f.a.others.meeting], (f: F) => [[["gcal.event.created", `${CAL}/a1:${f.a.others.created}`, `gcal:${CAL}/a1`]], [["meeting.transcript.ready", f.a.others.notes, `meeting:doc/${DOCUMENT}`]]])
check("auth", "止まった Poller は、tick を呼んでも外へ要求を送らない", (f) => f.a.later, [])
check("auth", "source.stopped は止まった Source ごとに1回だけで、after に理由を書く", (f) => [f.before, f.a.stops, f.a.after.map((a: F) => [a.sourceId, a.reason, typeof a.error])], [[], [["source:gmail", "auth"], ["source:freee", "auth"]], [["gmail", "auth", "string"], ["freee", "auth", "string"]]])
check("auth", "入れ直すと、指紋が変わって次の tick で戻り、新しい更新トークンでトークンを取る", (f) => [f.b.tokens, f.b.gmail, f.b.freee], (f: F) => [
  [["accounts.secure.freee.co.jp", 200, f.renewed.freee], ["oauth2.googleapis.com", 200, "fake-refresh-mail-2"]],
  { stopped: null, succeeded: true, shown: "active" },
  { stopped: null, succeeded: true, shown: "active" },
])
check("auth", "戻った Gmail と freee は、新しい変化を Event にする", (f) => [f.b.events.gmail, f.b.events.freee], (f: F) => [[["gmail.thread.received", `${f.b.events.mail}:received`, `gmail:${f.b.events.thread}`]], [["freee.deal.unsettled", "1/deal/121:unsettled:1", "freee:1/deal/121"]]])
check("auth", "Calendar と議事録も、トークンの invalid_grant で止まる", (f) => f.b.stopped, {
  gcal: { calls: [[`${GOOGLE_TOKEN} 400`, "fake-refresh-cal-1"]], reason: "auth" },
  meeting: { calls: [[`${GOOGLE_TOKEN} 400`, "fake-refresh-notes-1"]], reason: "auth" },
})
check("auth", "入れ直すと Calendar と議事録も戻り、止まっている間の変化を Event にする", (f) => [f.c.tokens, f.c.gcal, f.c.meeting], (f: F) => [
  [["oauth2.googleapis.com", 200, "fake-refresh-cal-2"], ["oauth2.googleapis.com", 200, "fake-refresh-notes-2"]],
  { stopped: null, succeeded: true, shown: "active", events: [["gcal.event.created", `${CAL}/b1:${f.b.waiting.created}`, `gcal:${CAL}/b1`]] },
  { stopped: null, succeeded: true, shown: "active", events: [["meeting.transcript.ready", f.b.waiting.notes, `meeting:doc/${DOCUMENT}`]] },
])
check("auth", "source.stopped は、止まった4つで1回ずつのまま", (f) => [f.b.stops, f.c.stops], [
  [["source:gmail", "auth"], ["source:freee", "auth"], ["source:gcal", "auth"], ["source:meeting", "auth"]],
  [["source:gmail", "auth"], ["source:freee", "auth"], ["source:gcal", "auth"], ["source:meeting", "auth"]],
])

judge()
