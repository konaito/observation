import { describe, expect, setSystemTime, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { PollError } from "../../../src/core/poll"
import { gmailPoller, MESSAGES_PER_POLL, PENDING_MAX } from "../../../src/sources/gmail/adapter"
import { gmailRules } from "../../../src/sources/gmail/boundary"
import type { GmailSource } from "../../../src/sources/gmail/settings"
import { accessToken, apiError, DAY, designRules, FakeGmail, HOUR, MINUTE, Runner, SNIPPET, T0, TOKEN, writtenPaths } from "./fake"

const source = (over: Partial<GmailSource> = {}): GmailSource => ({ id: "gmail", kind: "gmail", credential: "default", retentionDays: 90, expose: [], everyMinutes: 5, labels: ["INBOX"], ...over })

function setup(over: Partial<GmailSource> = {}, gmail = new FakeGmail()) {
  return { gmail, run: new Runner(gmailPoller(source(over), { accessToken }), gmail) }
}

async function started(over: Partial<GmailSource> = {}) {
  const made = setup(over)
  await made.run.poll(T0)
  made.gmail.calls = []
  return made
}

const failureOf = async (run: Runner, now = T0 + 5 * MINUTE): Promise<Error> =>
  run.poll(now).then(
    () => {
      throw new Error("失敗しなかった")
    },
    (error: Error) => error,
  )

describe("初めて", () => {
  test("前からあるメールを読まず、Event も Resource も作らず、今の位置だけを覚える", async () => {
    const gmail = new FakeGmail()
    for (let i = 0; i < 30; i++) gmail.deliver({ at: T0 - i * HOUR })
    const { run } = setup({}, gmail)
    const result = await run.poll(T0)
    expect(result.more ?? false).toBe(false)
    expect([run.events(), run.resources()]).toEqual([[], []])
    expect(gmail.calls.map((u) => u.pathname)).toEqual(["/token", "/gmail/v1/users/me/profile"])
    await run.drain(T0 + 5 * MINUTE)
    expect(run.events()).toEqual([])
    expect(gmail.called("messages")).toEqual([])
  })

  test("読めない位置は、初めてに戻さずに失敗にする", async () => {
    for (const broken of ["", "{", "null", "{}", '{"since":1,"readAt":1,"historyId":"x","pending":[]}', '{"since":1,"readAt":1,"historyId":"1"}']) {
      const { run, gmail } = setup()
      run.position = broken
      expect((await failureOf(run)).message).toBe("gmail の前回の位置が読めない")
      expect(gmail.calls).toEqual([])
    }
  })
})

describe("届いたメール", () => {
  test("1通から、Event とスレッドの Resource を1つずつ作る", async () => {
    const { run, gmail } = await started()
    const mail = gmail.deliver({ at: T0 + MINUTE, from: '"Ann, Example" <ann@example.com>', subject: "見積もりの件", headers: [["Cc", "b@example.com"], ["In-Reply-To", "<a@example.com>"], ["List-Id", "<list.example.com>"], ["X-Secret", "not-asked"]] })
    await run.poll(T0 + 5 * MINUTE)
    const [event] = run.events()
    expect(run.events()).toHaveLength(1)
    expect(event).toMatchObject({ type: "gmail.thread.received", dedup_key: `${mail.id}:received`, resource_id: `gmail:${mail.threadId}`, actor: "ann@example.com", occurred_at: T0 + MINUTE, before: null })
    expect(JSON.parse(event.after!)).toEqual({ subject: "見積もりの件", from: '"Ann, Example" <ann@example.com>', direction: "received" })
    expect(JSON.parse(event.payload!)).toEqual({
      messageId: mail.id,
      threadId: mail.threadId,
      labelIds: ["INBOX"],
      internalDate: T0 + MINUTE,
      direction: "received",
      subject: "見積もりの件",
      from: '"Ann, Example" <ann@example.com>',
      to: "owner@example.com",
      cc: "b@example.com",
      rfc822MessageId: `<${mail.id}@example.com>`,
      inReplyTo: "<a@example.com>",
      listId: "<list.example.com>",
    })
    expect(run.resources()).toEqual([
      expect.objectContaining({ id: `gmail:${mail.threadId}`, type: "thread", title: "見積もりの件", url: `https://mail.google.com/mail/#all/${mail.threadId}`, state: "received", data: JSON.stringify({ lastMessageId: mail.id, labelIds: ["INBOX"] }), updated_at: T0 + MINUTE }),
    ])
  })

  test("本文も snippet も求めず、D1 に残さない", async () => {
    const { run, gmail } = await started()
    gmail.deliver({ at: T0 + MINUTE, part: { mimeType: "text/plain", body: { data: Buffer.from("secret body").toString("base64url") } } })
    await run.poll(T0 + 5 * MINUTE)
    const [get] = gmail.called("messages/")
    expect(get.searchParams.get("format")).toBe("metadata")
    expect(get.searchParams.get("fields")).not.toContain("snippet")
    expect(run.stored()).not.toContain(SNIPPET)
    expect(run.stored()).not.toContain("not-asked")
  })

  test("labels のどれかにあるメールを、1通につき1回だけ観測する", async () => {
    const { run, gmail } = await started({ labels: ["INBOX", "Label_1"] })
    const both = gmail.deliver({ at: T0 + 1, labels: ["INBOX", "Label_1"] })
    const one = gmail.deliver({ at: T0 + 2, labels: ["Label_1"] })
    const outside = gmail.deliver({ at: T0 + 3, labels: ["Label_2"] })
    await run.drain(T0 + 5 * MINUTE)
    expect(run.keys().sort()).toEqual([both, one].map((m) => `${m.id}:received`).sort())
    expect(gmail.calls.some((u) => u.pathname.endsWith(outside.id))).toBe(false)
  })

  test("下書きと、読む前に消されたメールは捨てて先へ進む", async () => {
    const { run, gmail } = await started({ labels: ["Label_1"] })
    gmail.deliver({ at: T0 + 1, labels: ["Label_1", "DRAFT"] })
    const gone = gmail.deliver({ at: T0 + 2, labels: ["Label_1"] })
    const kept = gmail.deliver({ at: T0 + 3, labels: ["Label_1"] })
    gmail.remove(gone.id)
    const result = await run.poll(T0 + 5 * MINUTE)
    expect(run.keys()).toEqual([`${kept.id}:received`])
    expect(result.more).toBe(false)
  })

  test("順番どおりに読めなくても、スレッドの今の状態は最後に届いたメールで決まる", async () => {
    const { run, gmail } = await started()
    gmail.deliver({ thread: "18c0aaaa", at: T0 + 20, subject: "新しい" })
    gmail.deliver({ thread: "18c0aaaa", at: T0 + 10, subject: "古い" })
    await run.poll(T0 + 5 * MINUTE)
    expect(run.events()).toHaveLength(2)
    expect(run.resources()).toEqual([expect.objectContaining({ title: "新しい", updated_at: T0 + 20 })])
  })

  test("header の無いメールと、送り手が書いた制御文字や長い値で落ちない", async () => {
    const { run, gmail } = await started()
    const bare = gmail.deliver({ at: T0 + 1 })
    bare.headers = []
    gmail.deliver({ at: T0 + 2, from: "x\u0000\u001b[31m\r\nBcc: y\ud800<a@example.com>", subject: `\u202e${"長".repeat(5_000)}` })
    await run.poll(T0 + 5 * MINUTE)
    const [first, second] = run.events()
    expect(JSON.parse(first.after!)).toEqual({ subject: null, from: null, direction: "received" })
    expect(first.actor).toBeNull()
    expect(JSON.parse(second.after!).from).toBe("x [31m Bcc: y\ufffd<a@example.com>")
    expect(JSON.parse(second.after!).subject).toHaveLength(1_000)
    expect(second.actor).toBe("a@example.com")
  })
})

describe("送ったメール", () => {
  test("観測済みのスレッドへの返信だけを読み、ほかの送信済みは messages.get を呼ばない", async () => {
    const { run, gmail } = await started()
    const received = gmail.deliver({ thread: "18c0aaaa", at: T0 + 1 })
    await run.poll(T0 + 5 * MINUTE)
    const reply = gmail.deliver({ thread: "18c0aaaa", labels: ["SENT"], at: T0 + 6 * MINUTE, from: "owner@example.com" })
    const other = gmail.deliver({ labels: ["SENT"], at: T0 + 7 * MINUTE, from: "owner@example.com" })
    const result = await run.poll(T0 + 10 * MINUTE)
    expect(run.keys()).toEqual([`${received.id}:received`, `${reply.id}:sent`])
    expect(run.resources().map((r) => [r.external_id, r.state])).toEqual([["18c0aaaa", "sent"]])
    expect(gmail.calls.some((u) => u.pathname.endsWith(other.id))).toBe(false)
    expect(run.stored()).not.toContain(other.id)
    expect(result.more).toBe(false)
  })

  test("同じ poll の前に届いて返した返信を落とさない", async () => {
    const { run, gmail } = await started()
    gmail.deliver({ thread: "18c0aaaa", at: T0 + 1 })
    const reply = gmail.deliver({ thread: "18c0aaaa", labels: ["SENT"], at: T0 + 2 })
    await run.poll(T0 + 5 * MINUTE)
    expect(run.keys()).toContain(`${reply.id}:sent`)
    expect(run.resources()).toEqual([expect.objectContaining({ state: "sent" })])
  })

  test("受信が読み残しにある間の返信も、受信を読んだ後に残す", async () => {
    const { run, gmail } = await started()
    const threads = Array.from({ length: 35 }, (_, i) => `18c0a${i}`)
    threads.forEach((thread, i) => gmail.deliver({ thread, at: T0 + i }))
    threads.forEach((thread, i) => gmail.deliver({ thread, labels: ["SENT"], at: T0 + 100 + i }))
    await run.drain(T0 + 5 * MINUTE)
    expect(run.events().filter((e) => e.type === "gmail.thread.sent")).toHaveLength(35)
    expect(run.resources().every((r) => r.state === "sent")).toBe(true)
  })

  test("自分に送ったメールは、範囲の中のメールとして1回だけ sent にする", async () => {
    const { run, gmail } = await started()
    const self = gmail.deliver({ labels: ["INBOX", "SENT"], at: T0 + 1 })
    await run.drain(T0 + 5 * MINUTE)
    expect(run.keys()).toEqual([`${self.id}:sent`])
  })

  test("labels に SENT を書けば、送ったメールの全部が範囲になる", async () => {
    const { run, gmail } = await started({ labels: ["SENT"] })
    const sent = gmail.deliver({ labels: ["SENT"], at: T0 + 1 })
    await run.poll(T0 + 5 * MINUTE)
    expect(run.keys()).toEqual([`${sent.id}:sent`])
    expect(gmail.called("history")).toHaveLength(1)
  })

  test("送ったスレッドが100を超えて溜まっても、ctx.previous に渡すのは100件までで、観測済みの分を落とさない", async () => {
    const { run, gmail } = await started()
    gmail.deliver({ thread: "18c0aaaa", at: T0 + 1 })
    await run.poll(T0 + 5 * MINUTE)
    for (let i = 0; i < 180; i++) gmail.deliver({ labels: ["SENT"], at: T0 + 6 * MINUTE + i })
    const reply = gmail.deliver({ thread: "18c0aaaa", labels: ["SENT"], at: T0 + 7 * MINUTE })
    await run.drain(T0 + 10 * MINUTE)
    expect(run.keys()).toEqual([expect.stringContaining(":received"), `${reply.id}:sent`])
    expect(gmail.called("messages/")).toHaveLength(2)
  })
})

describe("続きと位置", () => {
  test("溜まった分を1回に10通ずつ読み、全部を1回ずつ観測する", async () => {
    const { run, gmail } = await started()
    const mails = Array.from({ length: 250 }, (_, i) => gmail.deliver({ at: T0 + i }))
    expect((await run.poll(T0 + 5 * MINUTE)).more).toBe(true)
    expect(gmail.called("messages/")).toHaveLength(MESSAGES_PER_POLL)
    await run.drain(T0 + 6 * MINUTE)
    expect(run.keys().sort()).toEqual(mails.map((m) => `${m.id}:received`).sort())
    expect(gmail.called("messages/")).toHaveLength(250)
  })

  test("pending が上限に届きそうなら history を読み進めず、減ってから続ける", async () => {
    const { run, gmail } = await started()
    const mails = Array.from({ length: 1_200 }, (_, i) => gmail.deliver({ at: T0 + i }))
    let stopped = 0
    for (let now = T0 + 5 * MINUTE; ; now += MINUTE) {
      gmail.calls = []
      const { more } = await run.poll(now)
      const waiting = JSON.parse(run.position!).pending.length
      expect(waiting).toBeLessThanOrEqual(PENDING_MAX)
      if (gmail.called("history").length === 0) stopped++
      if (!more) break
    }
    expect(stopped).toBeGreaterThan(0)
    expect(new Set(run.keys()).size).toBe(mails.length)
  })

  test("履歴の1ページに上限を超える数のメールがあっても、pending を空けてから受け取る", async () => {
    const { run, gmail } = await started()
    const first = gmail.deliver({ at: T0 })
    await run.poll(T0 + 5 * MINUTE)
    const many = Array.from({ length: 600 }, (_, i) => gmail.deliver({ at: T0 + 6 * MINUTE + i }))
    const start = gmail.history.length - 600
    // 1件の履歴に300通ずつ入れる
    gmail.before = (url) => {
      if (!url.pathname.endsWith("/history") || url.searchParams.get("labelId") !== "INBOX") return
      const from = Number(url.searchParams.get("startHistoryId"))
      const records = [gmail.history.slice(start, start + 300), gmail.history.slice(start + 300)].filter((r) => r[0].id > from)
      return Response.json({ history: records.map((r) => ({ id: String(r[0].id), messagesAdded: r.map(({ mail }) => ({ message: { id: mail.id, threadId: mail.threadId } })) })), historyId: String(gmail.historyId) })
    }
    await run.drain(T0 + 10 * MINUTE)
    expect(new Set(run.keys())).toEqual(new Set([first, ...many].map((m) => `${m.id}:received`)))
  })

  test("流れを順に読む間に届いたメールを落とさない", async () => {
    const { run, gmail } = await started({ labels: ["INBOX", "Label_1"] })
    const during: string[] = []
    gmail.before = (url) => {
      // INBOX を読み終えた後、次の流れを読む時に INBOX へ届く
      if (url.pathname.endsWith("/history") && url.searchParams.get("labelId") !== "INBOX" && during.length < 2) during.push(gmail.deliver({ at: T0 + during.length }).id)
      return undefined
    }
    await run.poll(T0 + 5 * MINUTE)
    expect(during).toHaveLength(2)
    await run.drain(T0 + 10 * MINUTE)
    expect(run.keys().sort()).toEqual(during.map((id) => `${id}:received`).sort())
  })

  test("ページの途中で届いて返したメールも、返信を落とさない", async () => {
    const { run, gmail } = await started()
    for (let i = 0; i < 150; i++) gmail.deliver({ labels: ["SENT"], at: T0 + i })
    for (let i = 0; i < 5; i++) gmail.deliver({ at: T0 + 200 + i })
    let arrived = false
    gmail.before = (url) => {
      if (arrived || url.searchParams.get("labelId") !== "SENT") return undefined
      arrived = true
      gmail.deliver({ thread: "18c0aaaa", at: T0 + 300 })
      gmail.deliver({ thread: "18c0aaaa", labels: ["SENT"], at: T0 + 301 })
      return undefined
    }
    await run.drain(T0 + 5 * MINUTE)
    await run.drain(T0 + HOUR)
    expect(run.resources().find((r) => r.external_id === "18c0aaaa")?.state).toBe("sent")
  })

  test("読むのに時間がかかったら、読めた分だけを書いて次の tick に回す", async () => {
    const { run, gmail } = await started()
    for (let i = 0; i < 8; i++) gmail.deliver({ at: T0 + i })
    let clock = T0
    setSystemTime(clock)
    try {
      gmail.before = (url) => {
        if (url.pathname.includes("/messages/")) setSystemTime((clock += 15_000))
        return undefined
      }
      expect((await run.poll(T0 + 5 * MINUTE)).more).toBe(true)
      expect(run.events()).toHaveLength(3)
      gmail.before = () => undefined
      await run.drain(T0 + 6 * MINUTE)
      expect(new Set(run.keys()).size).toBe(8)
    } finally {
      setSystemTime()
    }
  })
})

// どこで落ちても、最後の D1 の中身は、落ちなかったときと同じになる
describe("途中で落ちたとき", () => {
  async function scenario(fault: { request?: number; lostPoll?: number } = {}) {
    const { run, gmail } = await started({ labels: ["INBOX", "Label_1"] })
    for (let i = 0; i < 12; i++) gmail.deliver({ thread: `18c0a${i % 4}`, labels: [["INBOX"], ["Label_1"], ["SENT"]][i % 3], at: T0 + i })
    let calls = 0
    gmail.before = () => {
      if (++calls === fault.request) throw new TypeError("connection lost")
      return undefined
    }
    let polls = 0
    let failed = 0
    for (let now = T0 + 5 * MINUTE; polls < 20; now += MINUTE) {
      const result = await run.poll(now, { lost: ++polls === fault.lostPoll }).catch(() => void failed++)
      if (polls === 4) gmail.oldest = gmail.historyId += 100
      if (polls === 6) gmail.deliver({ thread: "18c0a1", at: now })
      if (polls > 10 && result && !result.more) break
    }
    return { events: run.keys().filter((k) => !k.startsWith("reset:")).sort(), states: run.resources().map((r) => [r.external_id, r.state, r.title, r.updated_at]), calls, failed }
  }

  test("外への要求のどこで切れても、二重にも取りこぼしにもならない", async () => {
    const whole = await scenario()
    expect(whole.events.length).toBe(13)
    expect(new Set(whole.events).size).toBe(whole.events.length)
    for (let request = 1; request <= whole.calls; request++) {
      const broken = await scenario({ request })
      expect(broken.failed).toBe(1)
      expect({ events: broken.events, states: broken.states }).toEqual({ events: whole.events, states: whole.states })
    }
  })

  test("結果を書く前に落ちて読み直しても、同じメールから Event を2つ作らない", async () => {
    const whole = await scenario()
    for (let lostPoll = 1; lostPoll <= 12; lostPoll++) {
      const broken = await scenario({ lostPoll })
      expect({ events: broken.events, states: broken.states }).toEqual({ events: whole.events, states: whole.states })
    }
  })
})

describe("historyId が古くなったとき", () => {
  async function expired(over: Partial<GmailSource> = {}) {
    const made = await started(over)
    made.gmail.oldest = Number.MAX_SAFE_INTEGER
    const heal = made.gmail.before
    made.gmail.before = (url) => {
      if (url.pathname.endsWith("/profile")) made.gmail.oldest = 0
      return heal(url, 0)
    }
    return made
  }

  test("検索で埋めて新しい位置から続け、gmail.sync.reset を1つ書く", async () => {
    const { run, gmail } = await expired()
    const before = JSON.parse(run.position!).historyId
    const missed = [1, 2, 3].map((i) => gmail.deliver({ at: T0 + i * HOUR }))
    const now = T0 + 3 * DAY
    const reset = await run.poll(now)
    expect(reset.more).toBe(true)
    expect(gmail.calls.map((u) => u.pathname.split("/").at(-1))).toEqual(["token", "history", "profile", "messages", "messages"])
    expect(gmail.called("messages").map((u) => [u.searchParams.get("labelIds"), u.searchParams.get("q"), u.searchParams.get("maxResults")])).toEqual([["INBOX", "newer_than:4d", "100"], ["SENT", "newer_than:4d", "100"]])
    await run.drain(now + MINUTE)
    expect(run.keys()).toEqual([`reset:${before}`, ...missed.map((m) => `${m.id}:received`)])
    const [event] = run.events()
    expect(event).toMatchObject({ type: "gmail.sync.reset", resource_id: null, actor: null, occurred_at: now, payload: null })
    expect(JSON.parse(event.after!)).toEqual({ oldHistoryId: before, newHistoryId: String(gmail.historyId), added: 3, truncated: false })
  })

  test("前に観測した分は二重にならず、観測を始める前のメールからは作らない", async () => {
    const gmail = new FakeGmail()
    const old = [gmail.deliver({ at: T0 - 2 * HOUR }), gmail.deliver({ at: T0 - MINUTE })]
    const { run } = setup({}, gmail)
    await run.poll(T0)
    const seen = gmail.deliver({ at: T0 + MINUTE })
    await run.drain(T0 + 5 * MINUTE)
    const missed = gmail.deliver({ at: T0 + 10 * MINUTE })
    gmail.oldest = gmail.historyId + 1
    gmail.historyId += 100
    await run.drain(T0 + 20 * MINUTE)
    expect(run.keys()).toEqual([`${seen.id}:received`, expect.stringMatching(/^reset:/), `${missed.id}:received`])
    for (const m of old) expect(run.stored()).not.toContain(`${m.id}:received`)
    expect(run.resources().map((r) => r.external_id).sort()).toEqual([seen, missed].map((m) => m.threadId).sort())
  })

  test("後から labels に足したラベルの、足す前のメールからは作らない", async () => {
    const { run, gmail } = await started()
    const before = gmail.deliver({ labels: ["Label_1"], at: T0 + MINUTE })
    await run.drain(T0 + 5 * HOUR)
    const widened = new Runner(gmailPoller(source({ labels: ["INBOX", "Label_1"] }), { accessToken }), gmail)
    widened.position = run.position
    gmail.oldest = gmail.historyId + 1
    gmail.historyId += 100
    await widened.drain(T0 + 6 * HOUR)
    expect(widened.keys()).toEqual([expect.stringMatching(/^reset:/)])
    expect(widened.stored()).not.toContain(`${before.id}:`)
  })

  test("検索と位置の間に届いたメールも落とさない", async () => {
    const { run, gmail } = await expired()
    const arrived: string[] = []
    const heal = gmail.before
    gmail.before = (url, call) => {
      if (url.pathname.endsWith("/messages") && arrived.length === 0) {
        // 位置を取った後、検索の索引にまだ載っていない
        const mail = gmail.deliver({ at: T0 + 2 * HOUR })
        arrived.push(mail.id)
        return Response.json({ resultSizeEstimate: 0 })
      }
      return heal(url, call)
    }
    await run.drain(T0 + 3 * HOUR)
    await run.drain(T0 + 4 * HOUR)
    expect(run.keys()).toContain(`${arrived[0]}:received`)
  })

  test("その間の返信も埋め、観測していないスレッドへの送信は読まない", async () => {
    const { run, gmail } = await started()
    gmail.deliver({ thread: "18c0aaaa", at: T0 + 1 })
    gmail.deliver({ thread: "18c0bbbb", at: T0 - DAY })
    await run.drain(T0 + 5 * MINUTE)
    const reply = gmail.deliver({ thread: "18c0aaaa", labels: ["SENT"], at: T0 + HOUR })
    const outside = gmail.deliver({ thread: "18c0cccc", labels: ["SENT"], at: T0 + HOUR })
    gmail.oldest = gmail.historyId + 1
    gmail.historyId += 100
    await run.drain(T0 + 2 * HOUR)
    expect(run.keys()).toContain(`${reply.id}:sent`)
    expect(gmail.calls.some((u) => u.pathname.endsWith(outside.id))).toBe(false)
  })

  test("100件で切ったことを書き、外への要求は10回までにする", async () => {
    const { run, gmail } = await expired({ labels: ["INBOX", "Label_1", "Label_2"] })
    for (let i = 0; i < 130; i++) gmail.deliver({ at: T0 + i })
    await run.poll(T0 + DAY)
    expect(run.used).toEqual({ queries: 0, requests: 7 })
    expect(JSON.parse(run.events()[0].after!)).toMatchObject({ added: 100, truncated: true })
    await run.drain(T0 + DAY + MINUTE)
    expect(run.events()).toHaveLength(101)
  })

  test("ページの続きの番号が使えなくなっても、止まらずに取り直す", async () => {
    const { run, gmail } = await started()
    for (let i = 0; i < 150; i++) gmail.deliver({ at: T0 + i })
    await run.poll(T0 + 5 * MINUTE)
    gmail.before = (url) => (url.pathname.endsWith("/history") && url.searchParams.has("pageToken") ? apiError(400, "invalidArgument", {}, "Invalid pageToken", "global") : undefined)
    await run.drain(T0 + 6 * MINUTE)
    expect(new Set(run.keys().filter((k) => k.endsWith(":received"))).size).toBe(150)
  })

  test("取り直しの途中に届いたメールを落とさない", async () => {
    const { run, gmail } = await started()
    const early = gmail.deliver({ at: T0 + MINUTE })
    gmail.historyId += 100
    gmail.oldest = gmail.historyId
    const during: string[] = []
    let resyncing = 0
    gmail.before = (url) => {
      // getProfile と最初の検索の、どちらが先でも、その間に1通届く
      const isFirstOfResync = url.pathname.endsWith("/profile") || url.pathname.endsWith("/messages")
      if (isFirstOfResync && ++resyncing === 2) during.push(gmail.deliver({ at: T0 + 5 * MINUTE }).id)
      return undefined
    }
    await run.drain(T0 + 5 * MINUTE)
    await run.drain(T0 + 10 * MINUTE)
    expect(during).toHaveLength(1)
    expect(run.keys().filter((k) => k.endsWith(":received")).sort()).toEqual([early.id, ...during].map((id) => `${id}:received`).sort())
  })

  test("取り直して足すメールが無ければ、次の間隔まで待つ", async () => {
    const { run, gmail } = await started()
    gmail.oldest = Number.MAX_SAFE_INTEGER
    expect((await run.poll(T0 + 5 * MINUTE)).more).toBe(false)
  })

  test("新しい位置も使えない間も、検索で見つけた分を読み進める", async () => {
    const { run, gmail } = await started()
    const mails = Array.from({ length: 25 }, (_, i) => gmail.deliver({ at: T0 + i }))
    gmail.oldest = Number.MAX_SAFE_INTEGER
    for (let i = 5; i < 12; i++) await run.poll(T0 + i * MINUTE)
    expect(new Set(run.keys().filter((k) => k.endsWith(":received"))).size).toBe(mails.length)
  })

  test("labels のラベルが無ければ config で止め、ラベルの id を知らせる", async () => {
    const { run } = await started({ labels: ["INBOX", "Label_9"] })
    const error = await failureOf(run)
    expect(error).toBeInstanceOf(PollError)
    expect([(error as PollError).kind, error.message]).toEqual(["config", "Gmail の labels の Label_9 が使えない"])
  })
})

describe("失敗の分け方", () => {
  const now = T0 + 5 * MINUTE
  const respond = async (make: () => Response) => {
    const { run, gmail } = await started()
    gmail.before = (url) => (url.pathname.endsWith("/history") ? make() : undefined)
    return failureOf(run, now)
  }

  test.each([
    ["429", () => new Response("", { status: 429 }), 5 * MINUTE],
    ["429 と Retry-After", () => new Response("", { status: 429, headers: { "retry-after": "900" } }), 15 * MINUTE],
    ["403 の rateLimitExceeded", () => apiError(403, "rateLimitExceeded"), 5 * MINUTE],
    ["403 の userRateLimitExceeded", () => apiError(403, "userRateLimitExceeded"), 5 * MINUTE],
    ["403 の dailyLimitExceeded", () => apiError(403, "dailyLimitExceeded"), HOUR],
  ])("%s は limited で、時刻まで待つ", async (_, make, wait) => {
    const error = (await respond(make)) as PollError
    expect([error.constructor, error.kind, error.retryAt]).toEqual([PollError, "limited", now + wait])
  })

  test("スコープが足りなければ auth で止める", async () => {
    const detailed = () => new Response(JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } }), { status: 403 })
    for (const make of [detailed, () => apiError(403, "insufficientPermissions", {}, "Insufficient Permission", "global")]) {
      const error = (await respond(make)) as PollError
      expect([error.constructor, error.kind]).toEqual([PollError, "auth"])
    }
  })

  // ここで止めると、Google の側で直しても secret と設定が変わらず、戻らない
  test.each([
    ["401", () => apiError(401, "authError", {}, "Invalid Credentials", "global"), "（authError）"],
    ["403 の accessNotConfigured", () => apiError(403, "accessNotConfigured"), "（accessNotConfigured）"],
    ["403 の domainPolicy", () => apiError(403, "domainPolicy"), "（domainPolicy）"],
    ["500", () => apiError(500, "backendError"), "（backendError）"],
    ["転送", () => new Response(null, { status: 302, headers: { location: "https://example.com/" } }), ""],
  ])("%s は止めずに、間隔を伸ばして続ける", async (_, make, reason) => {
    const error = await respond(make)
    expect(error).not.toBeInstanceOf(PollError)
    expect(error.message).toBe(`Gmail の users.history.list の応答が ${make().status}${reason}`)
  })
})

describe("漏らさない", () => {
  const MARK = "leak-marker"
  const leaky = [TOKEN, MARK, "owner@example.com", "sender@example.com", SNIPPET]
  const bad: [string, () => Response][] = [
    ["JSON でない", () => new Response(`<html>${MARK} ${TOKEN} owner@example.com`)],
    ["途中で終わる JSON", () => new Response(`{"historyId":"${MARK} owner@example.com`)],
    ["形の違う値", () => Response.json({ historyId: MARK, history: [{ messagesAdded: [{ message: { id: `../${MARK}`, threadId: MARK } }] }], messages: [{ id: MARK, threadId: `${MARK}/owner@example.com` }], nextPageToken: { [MARK]: 1 } })],
    ["長すぎる応答", () => new Response(MARK.repeat(300_000))],
    ["中身のあるエラー", () => apiError(403, `${MARK} ${TOKEN}`, {}, `owner@example.com ${TOKEN}`)],
    ["途中で切れる本文", () => new Response(new ReadableStream({ start: (c) => c.error(new Error(`${MARK} ${TOKEN} owner@example.com`)) }))],
    ["つながらない", () => { throw new TypeError(`fetch failed: https://gmail.googleapis.com/?q=owner@example.com ${TOKEN} ${MARK}`) }],
  ]

  test.each(bad)("%s: エラーの文と position に、トークン、アドレス、応答の中身が入らない", async (name, make) => {
    for (const path of ["/profile", "/history", "/messages", "/messages/"]) {
      const { run, gmail } = await started()
      gmail.deliver({ at: T0 + 1, subject: MARK })
      if (path === "/profile" || path === "/messages") gmail.oldest = 1e9
      gmail.before = (url) => ((path === "/messages/" ? url.pathname.includes(path) : url.pathname.endsWith(path)) ? make() : undefined)
      const error = await run.poll(T0 + 5 * MINUTE).then(() => null, (e: Error) => e)
      // header の無いメールとして読める
      expect(error === null).toBe(name === "形の違う値" && path === "/messages/")
      expect(error?.message.length ?? 0).toBeLessThan(200)
      for (const secret of leaky) expect(`${error?.message} ${error?.cause ?? ""} ${run.position}`).not.toContain(secret)
    }
  })

  test("観測の後の position に、アドレスも件名も入らない", async () => {
    const { run, gmail } = await started()
    for (let i = 0; i < 25; i++) gmail.deliver({ at: T0 + i, subject: MARK })
    await run.drain(T0 + 5 * MINUTE)
    for (const secret of leaky) expect(run.positions.join()).not.toContain(secret)
  })
})

describe("枠と境界", () => {
  test("cost は設計の12.1の値で、いちばん多いときにちょうど届く", async () => {
    const { run, gmail } = await started({ labels: ["INBOX", "Label_1", "Label_2"] })
    expect(run.poller.cost).toEqual({ queries: 1, requests: 15 })
    for (let i = 0; i < 12; i++) gmail.deliver({ thread: `18c0a${i}`, at: T0 + i })
    gmail.deliver({ thread: "18c0a1", labels: ["SENT"], at: T0 + 50 })
    await run.poll(T0 + 5 * MINUTE)
    expect(run.used).toEqual({ queries: 1, requests: 15 })
  })

  test("変化が無ければ、外への要求は3回で、D1 を読まない", async () => {
    const { run } = await started()
    expect((await run.poll(T0 + 5 * MINUTE)).more).toBe(false)
    expect(run.used).toEqual({ queries: 0, requests: 3 })
  })

  test("設計の7.1の表、boundary.ts、書いた値の3つが同じ", async () => {
    const design = designRules(readFileSync(join(import.meta.dir, "../../../docs/design/phase-4-sources.md"), "utf8"), "7.1 Gmail")
    const byPath = <T extends { path: string }>(rules: T[]) => [...rules].sort((a, b) => a.path.localeCompare(b.path))
    expect(byPath(design)).toEqual(byPath(gmailRules))
    const { run, gmail } = await started()
    gmail.deliver({ at: T0 + 1 })
    await run.poll(T0 + 5 * MINUTE)
    // 位置が古くなったときの gmail.sync.reset も書く
    gmail.oldest = Number.MAX_SAFE_INTEGER
    const heal = gmail.before
    gmail.before = (url) => {
      if (url.pathname.endsWith("/profile")) gmail.oldest = 0
      return heal(url, 0)
    }
    await run.poll(T0 + 10 * MINUTE)
    expect(run.events().map((e) => e.type)).toEqual(["gmail.thread.received", "gmail.sync.reset"])
    expect([...writtenPaths(run.events(), run.resources())].sort()).toEqual(gmailRules.map((r) => r.path).sort())
  })
})
