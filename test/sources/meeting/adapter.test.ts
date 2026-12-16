import { describe, expect, setSystemTime, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { PollError } from "../../../src/core/poll"
import { githubIdFromUrl } from "../../../src/sources/github/url"
import { GMAIL_MAX_RESPONSE_BYTES } from "../../../src/sources/gmail/api"
import { MENTIONS_MAX, meetingPoller, SEEN_MAX } from "../../../src/sources/meeting/adapter"
import { meetingRules } from "../../../src/sources/meeting/boundary"
import type { MeetingSource } from "../../../src/sources/meeting/settings"
import { repoNames } from "../../../src/server/repos"
import { accessToken, apiError, DAY, designRules, FakeGmail, HOUR, MINUTE, Runner, SNIPPET, T0, TOKEN, writtenPaths, type Delivery } from "../gmail/fake"

// docs.google.com の id は、Docs API の公式文書の例（https://developers.google.com/workspace/docs/api/concepts/document）にある値
const DOC_ID = "195j9eDD3ccgjQRttHhJPymLJUCOUjs-jmwTrekvdjFE"
const DOC = `https://docs.google.com/document/d/${DOC_ID}`
const NOTES = "Notes <notes@example.com>"

const source = (over: Partial<MeetingSource> = {}): MeetingSource => ({ id: "meeting", kind: "meeting", credential: "default", retentionDays: 90, expose: [], everyMinutes: 10, senders: ["notes@example.com"], ...over })
const resourceIdFromUrl = (url: string) => githubIdFromUrl(url, { names: repoNames(""), allowed: new Set(["example"]) })
const plain = (text: string) => ({ mimeType: "text/plain", body: { data: Buffer.from(text).toString("base64url") } })

function setup(over: Partial<MeetingSource> = {}, gmail = new FakeGmail()) {
  return { gmail, run: new Runner(meetingPoller(source(over), { accessToken, resourceIdFromUrl }), gmail) }
}
async function started(over: Partial<MeetingSource> = {}) {
  const made = setup(over)
  await made.run.poll(T0)
  made.gmail.calls = []
  return made
}
const notes = (gmail: FakeGmail, over: Partial<Delivery> & { at: number }) => gmail.deliver({ from: NOTES, subject: "週次の定例", part: plain("要約"), ...over })
const readFully = (gmail: FakeGmail) => gmail.called("messages/").filter((u) => u.searchParams.get("format") === "full").map((u) => u.pathname.split("/").at(-1))
const failureOf = (run: Runner, now = T0 + 10 * MINUTE) => run.poll(now).then(() => Promise.reject(new Error("失敗しなかった")), (error: Error) => error)

describe("初めて", () => {
  test("前からある議事録から Event を作らず、本文も読まない", async () => {
    const gmail = new FakeGmail()
    for (let i = 0; i < 70; i++) notes(gmail, { at: T0 - i * 20 * MINUTE })
    const { run } = setup({}, gmail)
    expect((await run.poll(T0)).more ?? false).toBe(false)
    expect(gmail.called("messages/")).toEqual([])
    // 新しいほうの50件が消えて、初めてのときに見ていない古いメールが1ページ目に上がってくる
    gmail.mails = gmail.mails.slice(50)
    const later = notes(gmail, { at: T0 + MINUTE })
    await run.drain(T0 + 10 * MINUTE)
    expect(run.keys()).toEqual([later.id])
    expect(readFully(gmail)).toEqual([later.id])
  })

  test("読めない位置は、初めてに戻さずに失敗にする", async () => {
    for (const broken of ["", "{", "null", "{}", '{"since":1,"readAt":1,"seen":5}']) {
      const { run, gmail } = setup()
      run.position = broken
      expect((await failureOf(run)).message).toBe("meeting の前回の位置が読めない")
      expect(gmail.calls).toEqual([])
    }
  })
})

describe("届いた議事録", () => {
  test("文書のリンクがあれば文書の、無ければメールの Resource にする", async () => {
    const { run, gmail } = await started()
    const withDoc = notes(gmail, { at: T0 + 1, part: plain(`要約\n全文: ${DOC}/edit?usp=drive_web`) })
    const without = notes(gmail, { at: T0 + 2, subject: "1on1" })
    await run.drain(T0 + 10 * MINUTE)
    const events = run.events()
    expect(events.map((e) => [e.type, e.dedup_key, e.resource_id, e.actor, e.occurred_at, e.before]).sort()).toEqual(
      [
        ["meeting.transcript.ready", withDoc.id, `meeting:doc/${DOC_ID}`, "notes@example.com", T0 + 1, null],
        ["meeting.transcript.ready", without.id, `meeting:mail/${without.id}`, "notes@example.com", T0 + 2, null],
      ].sort() as never,
    )
    const event = events.find((e) => e.dedup_key === withDoc.id)!
    expect(JSON.parse(event.after!)).toEqual({ title: "週次の定例" })
    expect(JSON.parse(event.payload!)).toEqual({
      messageId: withDoc.id,
      threadId: withDoc.threadId,
      receivedAt: new Date(T0 + 1).toISOString(),
      documentId: DOC_ID,
      documentUrl: DOC,
      truncated: false,
      subject: "週次の定例",
      from: NOTES,
      text: `要約\n全文: ${DOC}/edit?usp=drive_web`,
    })
    expect(run.resources().map((r) => [r.external_id, r.type, r.title, r.url, r.state, r.data, r.updated_at])).toEqual([
      [`doc/${DOC_ID}`, "transcript", "週次の定例", DOC, "ready", "{}", T0 + 1],
      [`mail/${without.id}`, "transcript", "1on1", `https://mail.google.com/mail/#all/${without.threadId}`, "ready", "{}", T0 + 2],
    ])
    expect(run.stored()).not.toContain(SNIPPET)
  })

  test("検索は、送り主を OR でつなぎ、2日分の50件にする", async () => {
    const { run, gmail } = await started({ senders: ["notes@example.com", "bot@example.org"] })
    await run.poll(T0 + 10 * MINUTE)
    const [search] = gmail.called("messages")
    expect([search.searchParams.get("q"), search.searchParams.get("maxResults"), search.searchParams.get("includeSpamTrash")]).toEqual(["from:(notes@example.com OR bot@example.org) newer_than:2d", "50", null])
    expect(run.used).toEqual({ queries: 0, requests: 2 })
  })

  test("本文の GitHub の URL から、観測している issue と PR だけへ関連を書く", async () => {
    const { run, gmail } = await started()
    const url = "https://github.com/example/app"
    const mail = notes(gmail, { at: T0 + 1, part: plain(`${url}/issues/12を見る。\n${url}/pull/7/files ${url}/issues/12 https://github.com/stranger/app/issues/1 ${url}/wiki`) })
    await run.poll(T0 + 10 * MINUTE)
    expect(run.relations()).toEqual([12, 7].map((n) => ({ from_id: `meeting:mail/${mail.id}`, origin: "meeting.links", to_id: `github:example/app#${n}`, type: "mentions" })))
  })

  test("関連の数に上限を付ける", async () => {
    const { run, gmail } = await started()
    notes(gmail, { at: T0 + 1, part: plain(Array.from({ length: 1_000 }, (_, i) => `https://github.com/example/app/issues/${i + 1}`).join("\n")) })
    await run.poll(T0 + 10 * MINUTE)
    expect(run.relations()).toHaveLength(MENTIONS_MAX)
  })

  // documentId と documentUrl は既定で Hook に出るので、本文の文字をそのまま写さない
  test("文書の URL に見せた値を、id と URL に使わない", async () => {
    const { run, gmail } = await started()
    const odd = ["https://docs.google.com/document/d/e/2PACX-1vQexample/pub", "https://docs.google.com.example.net/document/d/" + DOC_ID, "https://docs.google.com/document/d/short", `https://docs.google.com/document/d/${"a".repeat(129)}`, `https://docs.google.com/document/d/${DOC_ID}%22ignore`, "https://docs.google.com/spreadsheets/d/" + DOC_ID]
    odd.forEach((url, i) => notes(gmail, { at: T0 + i, part: plain(url) }))
    await run.drain(T0 + 10 * MINUTE)
    expect(run.events()).toHaveLength(odd.length)
    for (const e of run.events()) expect(JSON.parse(e.payload!)).toMatchObject({ documentId: null, documentUrl: null })
  })
})

describe("範囲", () => {
  test("表示名に送り主のアドレスを書いただけのメールは、本文を読まず、残さない", async () => {
    const { run, gmail } = await started()
    const spoofed = ['"notes@example.com" <a@example.net>', "notes@example.com <a@example.net>", "<notes@example.com> <a@example.net>", "a@example.net, <notes@example.com>", "notes@example.com.example.net", "xnotes@example.com"]
    const mails = spoofed.map((from, i) => notes(gmail, { at: T0 + i, from, subject: "SPOOFED" }))
    mails.push(gmail.deliver({ at: T0 + 10, from: "a@example.net", headers: [["From", "notes@example.com"]], subject: "SPOOFED" }))
    const genuine = [notes(gmail, { at: T0 + 20, from: "NOTES@example.com" }), notes(gmail, { at: T0 + 21, from: '"Meet, notes \\"x\\"" <notes@example.com>' })]
    await run.drain(T0 + 10 * MINUTE)
    expect(run.keys().sort()).toEqual(genuine.map((m) => m.id).sort())
    expect(readFully(gmail).sort()).toEqual(genuine.map((m) => m.id).sort())
    expect(run.stored()).not.toContain("SPOOFED")
    expect(run.stored()).not.toContain("a@example.net")
  })

  test("subjectIncludes に合わない件名のメールは、本文を読まず、残さない", async () => {
    const { run, gmail } = await started({ subjectIncludes: "notes: 定例" })
    const inside = notes(gmail, { at: T0 + 1, subject: "[Meeting Notes: 定例] 12月" })
    notes(gmail, { at: T0 + 2, subject: "OUTSIDE" })
    notes(gmail, { at: T0 + 3, subject: "x" }).headers = [["From", NOTES]]
    await run.drain(T0 + 10 * MINUTE)
    expect(run.keys()).toEqual([inside.id])
    expect(readFully(gmail)).toEqual([inside.id])
    expect(run.stored()).not.toContain("OUTSIDE")
  })
})

describe("続きと位置", () => {
  test("見た id は検索に当たりうる間だけ持ち、同じメールを読み直さない", async () => {
    const { run, gmail } = await started()
    const mails = [0, 1, 2, 3, 4, 5, 6, 7].map((day) => {
      return { at: T0 + day * DAY + HOUR }
    })
    let now = T0
    for (const { at } of mails) {
      notes(gmail, { at })
      for (now = at + MINUTE; now < at + DAY; now += 3 * HOUR) await run.drain(now)
      expect(JSON.parse(run.position!).seen.length).toBeLessThanOrEqual(4)
    }
    expect(run.keys()).toHaveLength(mails.length)
    expect(readFully(gmail)).toHaveLength(mails.length)
  })

  test("止まっていた日数まで検索を広げ、30日で止める", async () => {
    for (const [days, searched] of [[0.5, 2], [1.5, 3], [5, 6], [29, 30], [60, 30]]) {
      const { run, gmail } = await started()
      const now = T0 + days * DAY
      const mail = notes(gmail, { at: T0 + HOUR })
      await run.drain(now)
      expect(gmail.called("messages")[0].searchParams.get("q")).toEndWith(`newer_than:${searched}d`)
      expect(run.keys()).toEqual(days > 30 ? [] : [mail.id])
      gmail.calls = []
      await run.poll(now + 10 * MINUTE)
      expect(gmail.called("messages")[0].searchParams.get("q")).toEndWith("newer_than:2d")
    }
  })

  test("検索の1ページに入らない数が溜まっても、全部を1回ずつ観測する", async () => {
    const { run, gmail } = await started()
    const mails = Array.from({ length: 130 }, (_, i) => notes(gmail, { at: T0 + i * MINUTE }))
    const end = await run.drain(T0 + DAY)
    expect(run.keys().sort()).toEqual(mails.map((m) => m.id).sort())
    expect(readFully(gmail)).toHaveLength(130)
    gmail.calls = []
    expect((await run.poll(end)).more).toBe(false)
    expect(run.used.requests).toBe(2)
  })

  test("見た id が上限に届いても、同じページを読み続けない", async () => {
    const { run, gmail } = await started()
    for (let i = 0; i < SEEN_MAX + 120; i++) notes(gmail, { at: T0 + i, from: '"notes@example.com" <a@example.net>' })
    const end = await run.drain(T0 + DAY)
    expect(JSON.parse(run.position!).seen).toHaveLength(SEEN_MAX)
    const fresh = notes(gmail, { at: T0 + DAY + HOUR })
    gmail.calls = []
    await run.drain(Math.max(end, T0 + DAY + 2 * HOUR))
    expect(run.keys()).toEqual([fresh.id])
  })

  test("次のページの番号が使えなくなったら、始めのページからやり直す", async () => {
    const { run, gmail } = await started()
    const mails = Array.from({ length: 60 }, (_, i) => notes(gmail, { at: T0 + i }))
    gmail.before = (url) => (url.searchParams.has("pageToken") ? apiError(400, "invalidArgument", {}, "Invalid pageToken", "global") : undefined)
    const stopped = await run.drain(T0 + 10 * MINUTE)
    expect(run.keys()).toHaveLength(50)
    gmail.before = () => undefined
    await run.drain(stopped)
    expect(run.keys().sort()).toEqual(mails.map((m) => m.id).sort())
  })

  test("読むのに時間がかかったら、読めた分だけを書いて次の tick に回す", async () => {
    const { run, gmail } = await started()
    for (let i = 0; i < 4; i++) notes(gmail, { at: T0 + i })
    let clock = T0
    setSystemTime(clock)
    try {
      gmail.before = (url) => {
        if (url.pathname.includes("/messages/")) setSystemTime((clock += 20_000))
        return undefined
      }
      expect((await run.poll(T0 + 10 * MINUTE)).more).toBe(true)
      expect(run.events()).toHaveLength(1)
    } finally {
      setSystemTime()
    }
  })
})

describe("途中で落ちたとき", () => {
  async function scenario(fault: { request?: number; lostPoll?: number } = {}) {
    const { run, gmail } = await started()
    for (let i = 0; i < 7; i++) notes(gmail, { at: T0 + i, part: plain(i % 2 ? DOC : `https://github.com/example/app/issues/${i + 1}`), from: i === 3 ? "x@example.net" : NOTES })
    let calls = 0
    gmail.before = () => {
      if (++calls === fault.request) throw new TypeError("connection lost")
      return undefined
    }
    let failed = 0
    for (let polls = 1, now = T0 + 10 * MINUTE; polls < 12; polls++, now += MINUTE) await run.poll(now, { lost: polls === fault.lostPoll }).catch(() => void failed++)
    return { written: [run.keys().sort(), run.resources(), run.relations().map((r) => JSON.stringify(r)).sort()], calls, failed }
  }

  test("どこで落ちても、二重にも取りこぼしにもならない", async () => {
    const whole = await scenario()
    expect(whole.written[0]).toHaveLength(6)
    for (let request = 1; request <= 16; request++) expect(await scenario({ request })).toMatchObject({ written: whole.written, failed: 1 })
    for (let lostPoll = 1; lostPoll <= 5; lostPoll++) expect((await scenario({ lostPoll })).written).toEqual(whole.written)
  })
})

describe("1通で止めない", () => {
  test.each([
    ["長すぎる応答", () => new Response("x".repeat(GMAIL_MAX_RESPONSE_BYTES + 1))],
    ["JSON でない応答", () => new Response("{")],
    ["配列の応答", () => new Response("[]")],
  ])("%s の議事録は、本文を空、truncated を true にして残し、次へ進む", async (_, make) => {
    const { run, gmail } = await started()
    const next = notes(gmail, { at: T0 + 1 })
    const bad = notes(gmail, { at: T0 + 2 })
    gmail.before = (url) => (url.pathname.endsWith(bad.id) && url.searchParams.get("format") === "full" ? make() : undefined)
    await run.drain(T0 + 10 * MINUTE)
    expect(run.keys().sort()).toEqual([bad.id, next.id].sort())
    expect(JSON.parse(run.events().find((e) => e.dedup_key === bad.id)!.payload!)).toMatchObject({ text: "", truncated: true, documentId: null })
  })

  test("読む前に消されたメールは、捨てて先へ進む", async () => {
    const { run, gmail } = await started()
    const kept = notes(gmail, { at: T0 + 1 })
    const [first, second] = [notes(gmail, { at: T0 + 2 }), notes(gmail, { at: T0 + 3 })]
    gmail.before = (url) => (url.pathname.endsWith(first.id) || (url.pathname.endsWith(second.id) && url.searchParams.get("format") === "full") ? apiError(404, "notFound", {}, "Requested entity was not found.", "global") : undefined)
    await run.drain(T0 + 10 * MINUTE)
    expect(run.keys()).toEqual([kept.id])
  })
})

describe("失敗と漏れ", () => {
  test("429 は5分後の limited にする", async () => {
    const { run, gmail } = await started()
    gmail.before = (url) => (url.pathname.endsWith("/messages") ? new Response("", { status: 429 }) : undefined)
    const error = (await failureOf(run)) as PollError
    expect([error.constructor, error.kind, error.retryAt]).toEqual([PollError, "limited", T0 + 15 * MINUTE])
  })

  test("エラーの文と position に、送り主、トークン、本文が入らない", async () => {
    const MARK = "leak-marker"
    const makes = [
      () => {
        throw new TypeError(`fetch failed: https://gmail.googleapis.com/?q=from:(notes@example.com) ${TOKEN} ${MARK}`)
      },
      () => apiError(400, MARK, {}, `Invalid query: from:(notes@example.com) ${TOKEN}`),
      () => apiError(500, `${MARK} x`, {}, `notes@example.com ${TOKEN}`),
      () => new Response(`${MARK} notes@example.com ${TOKEN}`),
    ]
    for (const make of makes) {
      const { run, gmail } = await started()
      for (let i = 0; i < 5; i++) notes(gmail, { at: T0 + i, subject: MARK, part: plain(MARK) })
      await run.poll(T0 + 10 * MINUTE)
      gmail.before = (url) => (url.pathname.endsWith("/messages") ? make() : undefined)
      const error = await failureOf(run, T0 + 11 * MINUTE)
      for (const secret of [MARK, TOKEN, "notes@example.com", "notes%40example.com"]) expect(`${error.message} ${error.cause ?? ""} ${run.positions.join()}`).not.toContain(secret)
    }
  })
})

describe("枠と境界", () => {
  test("cost は設計の12.1の値で、いちばん多いときも超えない", async () => {
    const { run, gmail } = await started()
    expect(run.poller.cost).toEqual({ queries: 0, requests: 7 })
    for (let i = 0; i < 10; i++) notes(gmail, { at: T0 + i, from: i === 9 ? "x@example.net, notes@example.com" : NOTES })
    const used = []
    for (let now = T0 + 10 * MINUTE; ; now += MINUTE) {
      const { more } = await run.poll(now)
      used.push(run.used.requests)
      if (!more) break
    }
    expect(Math.max(...used)).toBe(7)
    expect(run.keys()).toHaveLength(9)
  })

  test("設計の7.3の表、boundary.ts、書いた値の3つが同じ", async () => {
    const design = designRules(readFileSync(join(import.meta.dir, "../../../docs/design/phase-4-sources.md"), "utf8"), "7.3 議事録")
    const byPath = <T extends { path: string }>(rules: T[]) => [...rules].sort((a, b) => a.path.localeCompare(b.path))
    expect(byPath(design)).toEqual(byPath(meetingRules))
    const { run, gmail } = await started()
    notes(gmail, { at: T0 + 1, part: plain(DOC) })
    await run.poll(T0 + 10 * MINUTE)
    expect([...writtenPaths(run.events(), run.resources())].sort()).toEqual(meetingRules.map((r) => r.path).sort())
  })
})
