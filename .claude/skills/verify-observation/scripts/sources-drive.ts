// sources-local.sh が場面ごとに呼ぶ。偽のサービス（fake-sources.ts）の状態を変え、tick と Slack の要求を送り、起きたこと（偽物が受けた要求、D1 の行、GET /api/sources）を facts.json に書く。良し悪しは sources-check.ts が決める。
// 使い方: bun sources-drive.ts <証拠の dir> <版の dir> <開発サーバーの URL か -> <場面>。偽物の URL は環境変数 FAKE_ORIGIN で渡す
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { app, base, close, DAY, facts, finish, HOUR, MINUTE, must, one, out, play, rest, rows, run, scene, tick, type Facts, type Row } from "./drive-lib"
import { nowSeconds, sendSlack, slackSignature } from "./slack-send"

const FAKE = process.env.FAKE_ORIGIN ?? ""
const CALENDAR = "owner@example.com"
const CHANNEL = "C0LOCAL01"
const OTHER_CHANNEL = "C0OTHER01"
const NOTES = "notes@example.com"
const DOCUMENT = "1LocalDocumentIdForTheMeetingNotes"
const FAR = Date.parse("2100-01-01T00:00:00Z")
const POLLERS = ["gmail", "gcal", "meeting", "freee", "retention"]
const GOOGLE = { clientId: "fake-google-client.apps.example.com", clientSecret: "fake-google-client-secret" }
const SLACK_SECRET = "fake-slack-signing-secret"
const googleRefresh = (credential: string, n: number) => `fake-refresh-${credential}-${n}`

type Call = { at: number; method: string; host: string; path: string; search: string; status: number; note: string | null; refreshToken: string | null }

const CONFIG = {
  name: "observation",
  allowedAccounts: ["example"],
  sources: [
    { id: "gmail", kind: "gmail", credential: "mail", labels: ["INBOX"] },
    { id: "gcal", kind: "gcal", credential: "cal", calendars: [CALENDAR] },
    { id: "meeting", kind: "meeting", credential: "notes", senders: [NOTES] },
    { id: "slack", kind: "slack", workspace: "example", channels: [CHANNEL] },
    { id: "freee", kind: "freee", credential: "default", companyId: 1 },
  ],
}

const iso = (at: number) => new Date(at).toISOString()
/** 今日から days 日前の、日本時間の日付 */
const jst = (days: number) => new Date(Date.now() + 9 * HOUR - days * DAY).toISOString().slice(0, 10)

const fakeLog = (): Call[] =>
  existsSync(`${out}/fake.jsonl`)
    ? readFileSync(`${out}/fake.jsonl`, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Call)
    : []
const brief = (c: Call) => `${c.method} ${c.host}${c.path}${c.status === 200 ? "" : ` ${c.status}`}`
const param = (c: Call, name: string) => new URLSearchParams(c.search).get(name)

async function control(order: Row): Promise<any> {
  const res = await fetch(`${FAKE}/__control`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(order) })
  const body = await res.json()
  if (res.status !== 200) throw new Error(`偽物への ${order.do} が ${res.status}: ${JSON.stringify(body)}`)
  return body
}

const job = (id: string): Row => one("SELECT * FROM jobs WHERE name = ?", `poll:${id}`)
const lastId = (): number => one("SELECT coalesce(max(id), 0) AS id FROM observation_events").id
/** source の Event のうち、id が mark より後のもの。type と鍵の順に並べる */
const observed = (source: string, mark: number): string[][] =>
  rows("SELECT type, dedup_key, resource_id FROM observation_events WHERE source = ? AND id > ? ORDER BY type, dedup_key", source, mark).map((e) => [e.type, e.dedup_key, e.resource_id])
const stoppedEvents = () => rows("SELECT resource_id, after FROM observation_events WHERE source = 'source' AND type = 'source.stopped' ORDER BY id").map((e) => [e.resource_id, JSON.parse(e.after).reason])
const sourceOf = async (id: string): Promise<Row> => ((await must("GET", "/api/sources")).sources as Row[]).find((s) => s.id === id) ?? {}

/**
 * 1回の tick に入る Poller は、D1 の問い合わせ8回と外への要求30までなので、全部は入らない（設計の4.2）。
 * 対象の Poller だけを期限にして tick を1回呼び、その間に偽物が受けた要求を返す。止まった Poller の行は変えない
 */
async function poll(...ids: string[]): Promise<Call[]> {
  const names = JSON.stringify(ids.map((id) => `poll:${id}`))
  run("UPDATE jobs SET next_at = ? WHERE name LIKE 'poll:%' AND stopped_at IS NULL AND name NOT IN (SELECT value FROM json_each(?))", FAR, names)
  run("UPDATE jobs SET next_at = 0 WHERE stopped_at IS NULL AND name IN (SELECT value FROM json_each(?))", names)
  const before = fakeLog().length
  await tick()
  return fakeLog().slice(before)
}
const isMore = (id: string) => {
  const { next_at } = job(id)
  return next_at !== null && next_at <= Date.now()
}
/** more の間、続けて呼ぶ */
async function drain(id: string): Promise<Call[]> {
  const calls = await poll(id)
  for (let i = 0; i < 5 && isMore(id); i++) calls.push(...(await poll(id)))
  return calls
}
async function ensureStarted(id: string): Promise<void> {
  if (job(id).last_success_at == null || job(id).position === "") await drain(id)
}

/** 開発サーバーが偽物へ向かずに外へ出た疑いがあれば、ほかの場面を流さずに止める */
function contact(id: string, calls: Call[]): void {
  if (calls.length > 0 && calls.every((c) => c.note !== "unknown host")) return
  console.error(`${id} の最初の poll で、偽物が要求を受けていない。DEV_SOURCE_ORIGIN が効いていないおそれがあるので止める`)
  process.exit(3)
}

/** 429 を1回返させた poll の後の jobs と GET /api/sources */
async function limitedOnce(id: string, rule: Row): Promise<Row> {
  await control({ do: "fail", ...rule })
  const before = job(id)
  const at = Date.now()
  const calls = await poll(id)
  const after = job(id)
  const shown = await sourceOf(id)
  const limited = {
    at,
    injected: calls.filter((c) => c.note === "injected").map((c) => c.status),
    failures: [before.failures, after.failures],
    lastError: /429/.test(after.last_error ?? ""),
    nextAt: after.next_at,
    stopped: after.stopped_reason,
    shown: { state: shown.state, failures: shown.failures, lastError: /429/.test(shown.lastError ?? ""), nextAt: Date.parse(shown.nextAt) === after.next_at },
  }
  await poll(id)
  const back = job(id)
  return { ...limited, recovered: { failures: back.failures, lastError: back.last_error, succeeded: back.last_success_at >= at } }
}

const googleError = (status: number, reason: string, domain: string) => ({ error: { errors: [{ domain, reason, message: reason }], code: status, message: reason } })

const calendarEvent = (id: string, at: number, changed: Row = {}) => ({
  id,
  status: "confirmed",
  htmlLink: `https://calendar.example.com/event?eid=${id}`,
  summary: `予定 ${id}`,
  start: { dateTime: iso(at), timeZone: "UTC" },
  end: { dateTime: iso(at + HOUR), timeZone: "UTC" },
  ...changed,
})

const meetingMail = (subject: string, at = Date.now()) => ({
  do: "gmail.deliver",
  labels: ["Label_2"],
  from: `Notes <${NOTES}>`,
  subject,
  at,
  text: `${subject}\n要約と次の作業\nhttps://docs.google.com/document/d/${DOCUMENT}/edit\n`,
})

const slack = async (name: string, payload: unknown, opts: Partial<Parameters<typeof sendSlack>[3]> = {}, id = "slack") => {
  const answer = await sendSlack(base, id, payload, { secret: SLACK_SECRET, ...opts })
  appendFileSync(`${out}/webhook.jsonl`, `${JSON.stringify({ scene, name, ...answer })}\n`)
  return answer
}

const scenes: Record<string, (f: Facts) => Promise<void> | void> = {
  async setup(f) {
    const env = readFileSync(`${app}/.env`, "utf8")
    f.env = { origin: env.split("\n").includes(`DEV_SOURCE_ORIGIN=${FAKE}`), noAuth: env.split("\n").includes("DEV_NO_AUTH=1"), loopback: /^http:\/\/127\.0\.0\.1:\d+$/.test(FAKE) }
    if (!f.env.origin || !f.env.noAuth || !f.env.loopback) {
      console.error(`.env の DEV_SOURCE_ORIGIN が偽物（${FAKE}）を指していない`)
      process.exit(3)
    }
    for (const id of POLLERS) run("INSERT INTO jobs (name, next_at, failures, updated_at) VALUES (?, ?, 0, ?) ON CONFLICT(name) DO NOTHING", `poll:${id}`, FAR, Date.now())
    const before = fakeLog().length
    await tick()
    f.idle = { calls: fakeLog().length - before, polled: rows("SELECT name FROM jobs WHERE name LIKE 'poll:%' AND last_success_at IS NOT NULL").length }
  },

  async gmail(f) {
    const seed = await control({ do: "gmail.deliver", labels: ["INBOX"], from: "Acme <billing@example.com>", subject: "観測の前からあるメール", at: Date.now() - HOUR })
    const first = await poll("gmail")
    contact("gmail", first)
    f.first = { calls: first.map(brief), token: first[0]?.refreshToken, events: observed("gmail", 0).length, historyId: JSON.parse(job("gmail").position).historyId, seedHistoryId: String(seed.historyId) }

    const quiet = await poll("gmail")
    f.quiet = { calls: quiet.map(brief), labels: quiet.flatMap((c) => param(c, "labelId") ?? []), events: observed("gmail", 0).length }

    const mark = lastId()
    const asked = await control({ do: "gmail.deliver", labels: ["INBOX"], from: "Acme <billing@example.com>", subject: "請求書の件", at: Date.now() - 2 * MINUTE })
    const replied = await control({ do: "gmail.deliver", thread: asked.threadId, labels: ["SENT"], from: "Owner <owner@example.com>", subject: "Re: 請求書の件", at: Date.now() - MINUTE })
    const elsewhere = await control({ do: "gmail.deliver", labels: ["SENT"], from: "Owner <owner@example.com>", subject: "観測していないスレッドへの送信" })
    const changed = await poll("gmail")
    f.changed = {
      ids: { asked: asked.id, replied: replied.id, elsewhere: elsewhere.id, thread: asked.threadId },
      events: observed("gmail", mark),
      read: changed.filter((c) => c.path.startsWith("/gmail/v1/users/me/messages/")).map((c) => c.path.split("/").pop()),
      resource: one("SELECT type, state, title FROM resources WHERE id = ?", `gmail:${asked.threadId}`),
    }

    const again = lastId()
    const quietAgain = await poll("gmail")
    f.again = { events: observed("gmail", again).length, calls: quietAgain.map(brief) }

    f.limited = await limitedOnce("gmail", { host: "gmail.googleapis.com", path: "/gmail/v1/users/me/history", status: 429, body: googleError(429, "rateLimitExceeded", "usageLimits") })

    const beforeReset = lastId()
    const oldHistoryId = JSON.parse(job("gmail").position).historyId
    const missed = await control({ do: "gmail.deliver", labels: ["INBOX"], from: "Acme <billing@example.com>", subject: "取りこぼしたメール" })
    await control({ do: "gmail.expireHistory" })
    const reset = await poll("gmail")
    const resetEvents = observed("gmail", beforeReset)
    const afterReset = lastId()
    const follow = await drain("gmail")
    f.reset = {
      oldHistoryId,
      missed: missed.id,
      thread: missed.threadId,
      calls: reset.map(brief),
      searched: reset.flatMap((c) => param(c, "q") ?? []),
      events: resetEvents,
      after: JSON.parse(rows("SELECT after FROM observation_events WHERE source = 'gmail' AND type = 'gmail.sync.reset'")[0]?.after ?? "null"),
      follow: { events: observed("gmail", afterReset), calls: follow.length },
      once: one("SELECT count(*) AS n FROM observation_events WHERE source = 'gmail' AND dedup_key = ?", `${asked.id}:received`).n,
    }
  },

  async gcal(f) {
    const start = Date.now() + DAY
    await control({ do: "calendar.put", raw: calendarEvent("e0", start, { summary: "定例", created: iso(Date.now() - 2 * DAY), updated: iso(Date.now() - 2 * DAY) }) })
    const first = await drain("gcal")
    contact("gcal", first)
    const position = JSON.parse(job("gcal").position).calendars[CALENDAR]
    f.first = { calls: first.map(brief), withSyncToken: first.filter((c) => param(c, "syncToken") !== null).length, events: observed("gcal", 0).length, syncToken: typeof position.syncToken }

    const quiet = await poll("gcal")
    f.quiet = { synced: quiet.filter((c) => param(c, "syncToken") !== null).length, full: quiet.filter((c) => c.host === "www.googleapis.com" && param(c, "syncToken") === null && param(c, "singleEvents") !== "true").length, events: observed("gcal", 0).length }

    const mark = lastId()
    const t = Date.now()
    const created = iso(t)
    const moved = iso(t + 1)
    await control({ do: "calendar.put", raw: calendarEvent("e1", start + DAY, { summary: "新しい予定", created, updated: created }) })
    await control({ do: "calendar.put", raw: calendarEvent("e0", start, { summary: "定例（題を変えた）", created: iso(Date.now() - 2 * DAY), updated: moved }) })
    await poll("gcal")
    f.changed = {
      keys: { created, moved },
      events: observed("gcal", mark),
      change: rows("SELECT before, after FROM observation_events WHERE source = 'gcal' AND type = 'gcal.event.updated' AND id > ?", mark).map((e) => [JSON.parse(e.before), JSON.parse(e.after)]),
    }

    const beforeCancel = lastId()
    const cancelledAt = iso(Date.now())
    await control({ do: "calendar.put", raw: { id: "e1", status: "cancelled", updated: cancelledAt } })
    await poll("gcal")
    f.cancelled = { key: cancelledAt, events: observed("gcal", beforeCancel), state: one("SELECT state FROM resources WHERE id = ?", `gcal:${CALENDAR}/e1`).state }

    const again = lastId()
    await poll("gcal")
    f.again = { events: observed("gcal", again).length }

    f.limited = await limitedOnce("gcal", { host: "www.googleapis.com", path: "/calendar/v3/calendars/", status: 429, body: googleError(429, "rateLimitExceeded", "usageLimits") })

    const beforeReset = lastId()
    const readAt = JSON.parse(job("gcal").position).calendars[CALENDAR].readAt
    const changedWhileBroken = iso(Date.now())
    await control({ do: "calendar.put", raw: calendarEvent("e0", start, { summary: "定例（取り直しの間に変えた）", created: iso(Date.now() - 2 * DAY), updated: changedWhileBroken }) })
    await control({ do: "calendar.expire" })
    const expired = await poll("gcal")
    const resetEvents = observed("gcal", beforeReset)
    const afterReset = lastId()
    const follow = await drain("gcal")
    f.resync = {
      readAt,
      key: changedWhileBroken,
      gone: expired.filter((c) => c.status === 410).length,
      events: resetEvents,
      follow: { events: observed("gcal", afterReset), full: follow.filter((c) => param(c, "syncToken") === null && param(c, "singleEvents") !== "true").length },
    }
  },

  async meeting(f) {
    await control(meetingMail("議事録: 観測の前の会議", Date.now() - HOUR))
    const first = await poll("meeting")
    contact("meeting", first)
    const reads = (calls: Call[]) => calls.filter((c) => c.path.startsWith("/gmail/v1/users/me/messages/")).map((c) => `${c.path.split("/").pop()}:${param(c, "format")}`)
    f.first = { calls: first.map(brief), searched: first.flatMap((c) => param(c, "q") ?? []), reads: reads(first), events: observed("meeting", 0).length }

    const quiet = await poll("meeting")
    f.quiet = { calls: quiet.map(brief), reads: reads(quiet), events: observed("meeting", 0).length }

    const mark = lastId()
    const notes = await control(meetingMail("議事録: 週次の会議"))
    const changed = await poll("meeting")
    f.changed = { id: notes.id, events: observed("meeting", mark), reads: reads(changed), resource: one("SELECT type, state, url FROM resources WHERE source = 'meeting' AND id = ?", `meeting:doc/${DOCUMENT}`) }

    const again = lastId()
    await poll("meeting")
    f.again = { events: observed("meeting", again).length }

    f.limited = await limitedOnce("meeting", { host: "gmail.googleapis.com", path: "/gmail/v1/users/me/messages", status: 429, body: googleError(429, "rateLimitExceeded", "usageLimits") })

    // 4日止まっていた形を、位置の時刻を戻して作る。止まっていた日数まで検索を広げる道を通す。
    // 1分足すのは、tick の時刻がこの時刻より後になり、切り上げた日数が5日に増えないようにするため
    const position = JSON.parse(job("meeting").position)
    run("UPDATE jobs SET position = ? WHERE name = 'poll:meeting'", JSON.stringify({ ...position, since: Date.now() - 5 * DAY, readAt: Date.now() - 4 * DAY + MINUTE }))
    const beforeGap = lastId()
    const late = await control(meetingMail("議事録: 止まっている間の会議", Date.now() - 3 * DAY))
    const gap = await poll("meeting")
    f.gap = { id: late.id, searched: gap.flatMap((c) => param(c, "q") ?? []), events: observed("meeting", beforeGap) }
  },

  async freee(f) {
    await control({ do: "freee.deals", deals: [{ id: 101, issue_date: jst(3), due_date: jst(-27) }] })
    await control({ do: "freee.txn", id: 9001, changed: { date: jst(1) } })
    const first = await poll("freee")
    contact("freee", first)
    f.first = { calls: first.map(brief), token: first[0]?.refreshToken, position: job("freee").position, more: isMore("freee"), events: observed("freee", 0).length }

    const second = await poll("freee")
    f.second = { calls: second.map(brief), events: observed("freee", 0).length, resources: one("SELECT count(*) AS n FROM resources WHERE source = 'freee'").n }

    const quiet = await poll("freee")
    f.quiet = { calls: quiet.map(brief), events: observed("freee", 0).length }

    const mark = lastId()
    await control({ do: "freee.deals", deals: [{ id: 102, issue_date: jst(1), due_date: jst(-29) }] })
    await control({ do: "freee.settle", ids: [101], date: jst(0) })
    await control({ do: "freee.txn", id: 9002, changed: { date: jst(0) } })
    const changed = await poll("freee")
    f.changed = { events: observed("freee", mark), details: changed.filter((c) => /^\/api\/1\/deals\/\d+$/.test(c.path)).map((c) => c.path) }

    const again = lastId()
    await poll("freee")
    f.again = { events: observed("freee", again).length }

    const resetAt = iso(Date.now() + 20 * MINUTE)
    f.limited = { ...(await limitedOnce("freee", { host: "api.freee.co.jp", path: "/api/1/wallet_txns", status: 429, headers: { "x-ratelimit-reset": resetAt }, body: { status_code: 429, errors: [{ type: "status", messages: ["API の使用回数の上限に達しました"] }] } })), resetAt: Date.parse(resetAt) }

    // 一覧から消えた取引は詳細で読み、1回の poll で読めない分は次の tick に持ち越す
    const ids = [111, 112, 113, 114, 115, 116]
    await control({ do: "freee.deals", deals: ids.map((id) => ({ id, issue_date: jst(2), due_date: jst(-28) })) })
    const beforeOpen = lastId()
    await poll("freee")
    const opened = observed("freee", beforeOpen).length
    await control({ do: "freee.settle", ids, date: jst(0) })
    const detail = (calls: Call[]) => ({ list: calls.filter((c) => c.path === "/api/1/deals").length, details: calls.filter((c) => /^\/api\/1\/deals\/\d+$/.test(c.path)).length })
    const beforeSettle = lastId()
    const firstHalf = await poll("freee")
    const firstEvents = observed("freee", beforeSettle).length
    const more = isMore("freee")
    const middle = lastId()
    const remaining = await poll("freee")
    f.carried = { opened, first: { ...detail(firstHalf), events: firstEvents, more }, rest: { ...detail(remaining), events: observed("freee", middle).length }, settled: one("SELECT count(*) AS n FROM observation_events WHERE source = 'freee' AND type = 'freee.deal.settled' AND id > ?", beforeSettle).n }
  },

  async slack(f) {
    const { callback, changed, posted, verification } = await import(`${app}/test/sources/slack/fake-slack.ts`)
    const counts = () => one("SELECT (SELECT count(*) FROM observation_events WHERE source = 'slack') AS events, (SELECT count(*) FROM resources WHERE source = 'slack') AS resources")
    const seconds = nowSeconds()
    const ts = `${seconds}.000100`
    const message = (eventId: string, over: Row = {}) => callback(posted({ channel: CHANNEL, ts, event_ts: ts, ...over }), { event_id: eventId, event_time: seconds })

    const signed = await slack("signed", message("EvLocal01"))
    const afterSigned = counts()
    // 断る要求は、受けてしまえば行が増えるよう、まだ無い ts で送る
    const unseen = (eventId: string, n: number) => message(eventId, { ts: `${seconds}.00050${n}`, event_ts: `${seconds}.00050${n}` })
    const badSecret = await slack("bad-secret", unseen("EvLocal11", 1), { secret: "another-signing-secret" })
    const stale = await slack("stale", unseen("EvLocal12", 2), { timestamp: seconds - 10 * 60 })
    const noSignature = await slack("no-signature", unseen("EvLocal13", 3), { signature: "" })
    const afterRejected = counts()
    const resent = await slack("resent", message("EvLocal02"))
    const outside = await slack("outside", message("EvLocal03", { channel: OTHER_CHANNEL, ts: `${seconds}.000300`, event_ts: `${seconds}.000300` }))
    const afterIgnored = counts()
    const editTs = `${seconds}.000200`
    const edited = await slack("edited", callback(changed({ channel: CHANNEL, ts: editTs, message: { type: "message", user: "U123ABC456", text: "直した本文", ts, edited: { user: "U123ABC456", ts: editTs } } }), { event_id: "EvLocal04", event_time: seconds }))
    const challenge = verification()
    const verified = await slack("url-verification", challenge)
    const unverified = await slack("url-verification-unsigned", challenge, { signature: slackSignature("another-signing-secret", nowSeconds(), JSON.stringify(challenge)) })
    const unknown = await slack("unknown-id", message("EvLocal05"), {}, "nowhere")
    const shown = await sourceOf("slack")
    f.slack = {
      channel: CHANNEL,
      ts,
      editTs,
      statuses: { signed: signed.status, badSecret: badSecret.status, stale: stale.status, noSignature: noSignature.status, resent: resent.status, outside: outside.status, edited: edited.status, verified: verified.status, unverified: unverified.status, unknown: unknown.status },
      counts: { afterSigned, afterRejected, afterIgnored },
      challenge: JSON.parse(verified.body).challenge === challenge.challenge,
      events: observed("slack", 0),
      shown: { method: shown.method, state: shown.state, received: typeof shown.lastEventAt === "string" && Date.parse(shown.lastEventAt) > Date.now() - 10 * MINUTE },
    }
  },

  async "auth:a"(f) {
    for (const id of ["gmail", "gcal", "meeting", "freee"]) await ensureStarted(id)
    f.before = stoppedEvents()
    await control({ do: "google.revoke", refreshToken: googleRefresh("mail", 1) })
    // 新しい更新トークンを D1 に書けなかった形にする（設計の5.5の freee の失効の例）。secret の更新トークンは、初めての poll で使ってある
    run("DELETE FROM source_credentials WHERE name = 'freee:default'")
    const gmail = await poll("gmail")
    const freee = await poll("freee")

    const mark = lastId()
    const created = iso(Date.now())
    await control({ do: "calendar.put", raw: calendarEvent("a1", Date.now() + 3 * DAY, { created, updated: created }) })
    const notes = await control(meetingMail("議事録: 認証が切れた後の会議"))
    await poll("gcal")
    await poll("meeting")
    const later = [...(await poll("gmail", "freee")), ...(await poll("gmail", "freee"))]
    const stop = (id: string) => ({ reason: job(id).stopped_reason, nextAt: job(id).next_at, failures: job(id).failures, invalidGrant: /invalid_grant/.test(job(id).last_error ?? "") })
    f.a = {
      gmail: { calls: gmail.map((c) => [brief(c), c.refreshToken]), stop: stop("gmail"), shown: (await sourceOf("gmail")).state },
      freee: { calls: freee.map((c) => [brief(c), c.refreshToken]), stop: stop("freee"), shown: (await sourceOf("freee")).state },
      others: { gcal: observed("gcal", mark), meeting: observed("meeting", mark), created, notes: notes.id },
      later: later.map(brief),
      stops: stoppedEvents(),
      after: rows("SELECT after FROM observation_events WHERE type = 'source.stopped' ORDER BY id").map((e) => JSON.parse(e.after)),
    }
    f.renewed = { freee: (await control({ do: "freee.authorize" })).refreshToken }
  },

  async "auth:b"(f) {
    await control({ do: "google.revoke", refreshToken: googleRefresh("cal", 1) })
    await control({ do: "google.revoke", refreshToken: googleRefresh("notes", 1) })
    const at = Date.now()
    const resumed: Call[] = []
    for (let i = 0; i < 4 && (job("gmail").stopped_at !== null || job("freee").stopped_at !== null); i++) resumed.push(...(await poll()))
    const back = async (id: string) => ({ stopped: job(id).stopped_reason, succeeded: job(id).last_success_at >= at, shown: (await sourceOf(id)).state })

    const mark = lastId()
    const mail = await control({ do: "gmail.deliver", labels: ["INBOX"], from: "Acme <billing@example.com>", subject: "戻った後のメール" })
    await control({ do: "freee.deals", deals: [{ id: 121, issue_date: jst(0), due_date: jst(-30) }] })
    await drain("gmail")
    await drain("freee")
    const created = iso(Date.now())
    await control({ do: "calendar.put", raw: calendarEvent("b1", Date.now() + 3 * DAY, { created, updated: created }) })
    const notes = await control(meetingMail("議事録: 止まっている間に届いた会議"))
    const gcal = await poll("gcal")
    const meeting = await poll("meeting")
    f.b = {
      tokens: resumed.filter((c) => c.path.endsWith("/token")).map((c) => [c.host, c.status, c.refreshToken]).sort(),
      gmail: await back("gmail"),
      freee: await back("freee"),
      events: { gmail: observed("gmail", mark), freee: observed("freee", mark), mail: mail.id, thread: mail.threadId },
      stopped: {
        gcal: { calls: gcal.map((c) => [brief(c), c.refreshToken]), reason: job("gcal").stopped_reason },
        meeting: { calls: meeting.map((c) => [brief(c), c.refreshToken]), reason: job("meeting").stopped_reason },
      },
      waiting: { created, notes: notes.id },
      stops: stoppedEvents(),
    }
  },

  async "auth:c"(f) {
    const at = Date.now()
    const mark = lastId()
    const resumed: Call[] = []
    for (let i = 0; i < 4 && (job("gcal").stopped_at !== null || job("meeting").stopped_at !== null); i++) resumed.push(...(await poll()))
    for (const id of ["gcal", "meeting"]) if (isMore(id)) await drain(id)
    f.c = {
      tokens: resumed.filter((c) => c.path.endsWith("/token")).map((c) => [c.host, c.status, c.refreshToken]).sort(),
      gcal: { stopped: job("gcal").stopped_reason, succeeded: job("gcal").last_success_at >= at, shown: (await sourceOf("gcal")).state, events: observed("gcal", mark) },
      meeting: { stopped: job("meeting").stopped_reason, succeeded: job("meeting").last_success_at >= at, shown: (await sourceOf("meeting")).state, events: observed("meeting", mark) },
      stops: stoppedEvents(),
    }
  },
}

/** .env の中身。variant は、立て直すたびに入れ直す認証の値の版 */
function environment(variant: string): string {
  const round = { start: { mail: 1, cal: 1, notes: 1 }, a: { mail: 2, cal: 1, notes: 1 }, b: { mail: 2, cal: 2, notes: 2 } }[variant]
  if (!round || !/^http:\/\/127\.0\.0\.1:\d+$/.test(FAKE)) throw new Error(`env の引数が違う: ${variant} ${FAKE}`)
  const google = Object.fromEntries(Object.entries(round).map(([name, n]) => [name, { ...GOOGLE, refreshToken: googleRefresh(name, n) }]))
  const freee = { clientId: "example-client-id", clientSecret: "example-client-secret", refreshToken: variant === "start" ? "refresh-0" : facts.auth?.renewed?.freee }
  if (!freee.refreshToken) throw new Error("入れ直す freee の更新トークンが無い。auth:a を先に流す")
  return [
    "DEV_NO_AUTH=1",
    `DEV_SOURCE_ORIGIN=${FAKE}`,
    "GITHUB_WEBHOOK_SECRET=local-test-secret",
    `SOURCE_GOOGLE='${JSON.stringify(google)}'`,
    `SOURCE_SLACK='${JSON.stringify({ default: { signingSecret: SLACK_SECRET } })}'`,
    `SOURCE_FREEE='${JSON.stringify({ default: freee })}'`,
  ].join("\n")
}

function secrets(): string[] {
  const google = ["mail", "cal", "notes"].flatMap((name) => [1, 2].map((n) => googleRefresh(name, n)))
  const issued: string[] = facts.fake?.issued ?? []
  const refreshes: string[] = facts.fake?.refreshes ?? []
  return [GOOGLE.clientSecret, SLACK_SECRET, "example-client-secret", ...google, ...issued, ...refreshes, facts.fake?.freeeRefreshToken].filter((s): s is string => typeof s === "string" && s !== "")
}

if (scene === "config") console.log(JSON.stringify(CONFIG, null, 1))
else if (scene === "env") console.log(environment(rest[0] ?? ""))
else if (scene === "state") facts.fake = await control({ do: "state" })
else if (scene === "finish") finish(secrets())
else await play(scenes)
close()
