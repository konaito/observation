import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { runPollers } from "../../../src/core/poll"
import { purgeExpired } from "../../../src/core/retention"
import type { Executor, Json } from "../../../src/core/types"
import { fingerprint, readCredential } from "../../../src/sources/credentials"
import { DAILY_BURST, DAILY_MAX, DEALS_MAX, DETAILS_PER_POLL, freeePoller, NEW_PER_POLL, READ_FOR_MS } from "../../../src/sources/freee/adapter"
import { FORBIDDEN_WAIT_MS } from "../../../src/sources/freee/api"
import { freeeRules } from "../../../src/sources/freee/boundary"
import { freeeSettings, type FreeeSource } from "../../../src/sources/freee/settings"
import { migratedExecutor } from "../../helpers/sqlite"
import { designRules, writtenPaths } from "../gmail/fake"
import { apiError, COMPANY, deal, FakeFreee, paid, plainError, SECRET, txn, type RawDeal, type Sent } from "./fake-freee"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
// 日本時間の2026-12-17の10時
const T0 = Date.parse("2026-12-17T01:00:00Z")

afterEach(() => setSystemTime())

type Values = { [key: string]: Json }
type Event = { type: string; dedup_key: string; resource_id: string | null; actor: string | null; occurred_at: number; before: Values | null; after: Values | null; payload: Values }
type Resource = { id: string; type: string; title: string | null; url: string | null; state: string | null; data: Values; updated_at: number }
type TickOptions = { over?: Partial<FreeeSource>; exec?: Executor }
type Job = { position: string | null; next_at: number | null; failures: number; last_error: string | null; stopped_reason: string | null }

function setup(changed: Partial<FreeeSource> = {}) {
  const { db, exec } = migratedExecutor()
  const freee = new FakeFreee()
  const source: FreeeSource = { id: "freee", kind: "freee", credential: "default", retentionDays: 90, expose: [], everyMinutes: 15, companyId: COMPANY, lookbackDays: 180, ...changed }
  const rows = <T>(sql: string, parsed: string[]) => (db.query(sql).all() as Record<string, unknown>[]).map((row) => ({ ...row, ...Object.fromEntries(parsed.map((c) => [c, JSON.parse((row[c] as string) ?? "null")])) }) as T)
  const events = (after = 0) => rows<Event>(`SELECT * FROM observation_events WHERE source = 'freee' AND id > ${after} ORDER BY id`, ["before", "after", "payload"])
  const lastEvent = () => (db.query("SELECT coalesce(max(id), 0) AS id FROM observation_events").get() as { id: number }).id
  const job = () => db.query("SELECT position, next_at, failures, last_error, stopped_reason FROM jobs WHERE name = 'poll:freee'").get() as Job
  const t = {
    db,
    exec,
    freee,
    source,
    secret: { ...SECRET },
    events,
    job,
    resources: () => new Map(rows<Resource>("SELECT * FROM resources ORDER BY id", ["data"]).map((r) => [r.id, r])),
    async tick(now: number, { over = {}, exec: by = exec }: TickOptions = {}) {
      const before = { sent: freee.sent.length, event: lastEvent() }
      const given = { ...source, ...over }
      const credential = readCredential({ SOURCE_FREEE: JSON.stringify({ default: t.secret }) }, freeeSettings.secret as never, "default") as Parameters<typeof freeePoller>[1]["credential"]
      const poller = { ...freeePoller(given, { credential }), fingerprint: await fingerprint({ ...given }, t.secret) }
      await runPollers(by, [poller], now, freee.fetch)
      return { sent: freee.sent.slice(before.sent), events: events(before.event) }
    },
    /** 続きが無くなるまで、次の tick を流す。失敗したら投げる */
    async settle(now: number, options: TickOptions = {}) {
      const made: Event[] = []
      const sent: Sent[][] = []
      for (let i = 0; i < 100; i++) {
        const ticked = await t.tick(now + i * MINUTE, options)
        made.push(...ticked.events)
        sent.push(ticked.sent)
        if (job().last_error !== null) throw new Error(job().last_error!)
        if (job().next_at !== now + i * MINUTE) return { events: made, sent, at: now + i * MINUTE }
      }
      throw new Error("100回で終わらない")
    },
  }
  return t
}

const keys = (events: Event[]) => events.map((e) => e.dedup_key)
const paths = (sent: Sent[]) => sent.map((s) => s.path)
const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i)
const unsettledKey = (id: number, count = 1) => `1/deal/${id}:unsettled:${count}`
const receivedKey = (id: number) => `1/wallet_txn/${id}:received`

async function observing(deals: RawDeal[] = [deal(101)], changed: Partial<FreeeSource> = {}) {
  const t = setup(changed)
  t.freee.put(...deals)
  t.freee.txns.push(txn(1))
  const { at } = await t.settle(T0)
  return { ...t, at }
}

describe("初めて", () => {
  test("1回目の tick はトークンだけを取り、次の tick で読む。前からある取引と明細から、Event も行も作らない", async () => {
    const t = setup()
    t.freee.put(deal(101), deal(102, paid("2026-12-11")), deal(103, { type: "expense" }))
    t.freee.txns.push(txn(1), txn(2, { entry_side: "expense" }))
    expect((await t.tick(T0)).sent).toEqual([])
    expect(t.job()).toMatchObject({ position: "", next_at: T0, failures: 0, last_error: null })

    const { sent } = await t.tick(T0 + MINUTE)
    expect(sent.map((s) => [s.path, Object.fromEntries(s.query), s.token])).toEqual([
      ["wallet_txns", { company_id: "1", entry_side: "income", start_date: "2026-12-10", sort_type: "created_at_desc", limit: "100", offset: "0" }, "access-1"],
      ["deals", { company_id: "1", type: "income", status: "unsettled", start_issue_date: "2026-06-20", limit: "100", offset: "0" }, "access-1"],
    ])
    expect(t.job().next_at).toBe(T0 + 16 * MINUTE)
    expect([t.events().length, t.resources().size]).toEqual([0, 0])
    expect((await t.tick(T0 + 16 * MINUTE)).events).toEqual([])
  })

  test("7日分の明細が100件を超えても、1回に1ページずつ全部を覚えてから始める。覚えている間に届いた明細は Event になる", async () => {
    const t = setup()
    t.freee.txns.push(...range(1, 250).map((id) => txn(id)))
    await t.tick(T0)
    await t.tick(T0 + MINUTE)
    t.freee.txns.push(txn(1001))
    const { sent, at } = await t.settle(T0 + 2 * MINUTE)
    expect(sent.map((tick) => tick.filter((s) => s.path === "wallet_txns").map((s) => s.query.get("offset")))).toEqual([["100"], ["200"]])
    expect(t.events()).toEqual([])
    expect(keys((await t.settle(at + 15 * MINUTE)).events)).toEqual([receivedKey(1001)])
  })
})

describe("取引", () => {
  test("未決済の追加、決済、未決済への戻し、削除が、それぞれ1つの Event になる", async () => {
    const t = await observing([deal(101)])
    t.freee.put(deal(102, { amount: 8000, due_amount: 3000 }))
    let at = T0 + HOUR
    const step = async () => (await t.settle((at += 15 * MINUTE))).events
    const [added, ...none] = await step()
    expect(none).toEqual([])
    expect(added).toMatchObject({
      type: "freee.deal.unsettled",
      dedup_key: "1/deal/102:unsettled:1",
      resource_id: "freee:1/deal/102",
      actor: null,
      occurred_at: at,
      before: null,
      after: { status: "unsettled", amount: 8000, dueAmount: 3000, dueDate: "2026-12-31" },
    })
    expect(added.payload).toEqual({ dealId: 102, companyId: 1, status: "unsettled", amount: 8000, dueAmount: 3000, issueDate: "2026-12-10", dueDate: "2026-12-31", paymentDate: null, partnerId: 201, refNumber: "123-456" })
    expect(t.resources().get("freee:1/deal/102")).toMatchObject({ type: "deal", title: null, url: null, state: "unsettled", data: { amount: 8000, dueAmount: 3000, dueDate: "2026-12-31", transitions: 1 }, updated_at: at })

    t.freee.put(deal(102, { amount: 8000, ...paid("2026-12-15"), payments: [{ date: "2026-12-15" }, { date: "2026-12-16" }, { date: "2026-12-01" }] }))
    expect(await step()).toMatchObject([{ type: "freee.deal.settled", dedup_key: "1/deal/102:settled:2", before: { status: "unsettled", dueAmount: 3000 }, after: { status: "settled", dueAmount: 0, paymentDate: "2026-12-16" }, payload: { status: "settled", paymentDate: "2026-12-16" } }])
    expect(t.resources().get("freee:1/deal/102")).toMatchObject({ state: "settled", data: { dueAmount: 0, transitions: 2 } })

    t.freee.put(deal(102, { amount: 8000, due_amount: 8000 }))
    expect(await step()).toMatchObject([{ dedup_key: "1/deal/102:unsettled:3", before: { status: "settled", amount: 8000, dueAmount: 0, dueDate: "2026-12-31" }, after: { dueAmount: 8000 } }])
    t.freee.put(deal(102, { amount: 8000, ...paid("2026-12-17") }))
    expect(keys(await step())).toEqual(["1/deal/102:settled:4"])

    t.freee.deals.delete(101)
    expect(await step()).toMatchObject([{ type: "freee.deal.removed", dedup_key: "1/deal/101:removed:1", before: null, after: { status: "removed" }, payload: { dealId: 101, companyId: 1, status: "removed" } }])
    expect(t.resources().get("freee:1/deal/101")).toMatchObject({ state: "removed" })
    expect(await step()).toEqual([])
    expect(t.events()).toHaveLength(5)
  })

  test("前からあった取引が決済されたときは、前の行が無いので before は null になる", async () => {
    const t = await observing()
    t.freee.put(deal(101, paid("2026-12-17")))
    expect((await t.settle(T0 + HOUR)).events).toMatchObject([{ dedup_key: "1/deal/101:settled:1", before: null, after: { status: "settled", dueAmount: 0, paymentDate: "2026-12-17" } }])
  })

  test("変わらなければ、一覧と明細の2回だけで、何も書かない", async () => {
    const t = await observing()
    const { sent, events } = await t.tick(T0 + HOUR)
    expect([paths(sent), events, t.resources().size]).toEqual([["wallet_txns", "deals"], [], 0])
  })

  test("ページの境目で一覧から飛んだ取引は、詳細を読んで集まりに戻し、決済にも、新しい未決済にもしない", async () => {
    const t = await observing([deal(101), deal(102)])
    t.freee.answer = ({ path }) => (path === "deals" ? Response.json({ deals: [deal(102)], meta: { total_count: 2 } }) : null)
    expect(paths((await t.tick(T0 + HOUR)).sent)).toEqual(["wallet_txns", "deals", "deals/101"])
    t.freee.answer = null
    expect((await t.settle(T0 + 2 * HOUR)).events).toEqual([])
    t.freee.put(deal(101, paid("2026-12-17")))
    expect(keys((await t.settle(T0 + 3 * HOUR)).events)).toEqual(["1/deal/101:settled:1"])
  })

  test("範囲の外に出た未決済の取引は、1回だけ確かめて集まりから外す。その日に決済されていれば Event にする", async () => {
    const t = await observing([deal(101, { issue_date: "2026-12-07" }), deal(102, { issue_date: "2026-12-07" }), deal(103)], { lookbackDays: 10 })
    t.freee.put(deal(102, { issue_date: "2026-12-07", ...paid("2026-12-17") }))
    const { events, sent } = await t.settle(T0 + DAY)
    expect(keys(events)).toEqual(["1/deal/102:settled:1"])
    expect(sent.flatMap(paths).filter((p) => p.startsWith("deals/"))).toEqual(["deals/101", "deals/102"])
    expect(paths((await t.tick(T0 + DAY + HOUR)).sent)).toEqual(["wallet_txns", "deals"])
    expect(JSON.parse(t.job().position!).open).toEqual([103])
  })

  test("lookbackDays を伸ばして範囲に入った取引からは、Event を作らない。伸ばした後の追加と決済は拾う", async () => {
    const t = await observing([deal(101, { issue_date: "2026-08-01" }), deal(102)], { lookbackDays: 30 })
    t.freee.put(deal(103))
    expect(keys((await t.settle(T0 + HOUR, { over: { lookbackDays: 180 } })).events)).toEqual([unsettledKey(103)])
    t.freee.put(deal(101, { issue_date: "2026-08-01", ...paid("2026-12-17") }), deal(104, { issue_date: "2026-08-02" }))
    expect(keys((await t.settle(T0 + 2 * HOUR, { over: { lookbackDays: 180 } })).events).sort()).toEqual(["1/deal/101:settled:1", unsettledKey(104)])
  })

  test("範囲を出てから戻った取引は、前の行が未決済のままなら Event にしない", async () => {
    const t = await observing([])
    t.freee.put(deal(101))
    await t.settle(T0 + HOUR)
    t.freee.put(deal(101, { issue_date: "2026-01-01" }))
    await t.settle(T0 + 2 * HOUR)
    expect(JSON.parse(t.job().position!).open).toEqual([])
    t.freee.put(deal(101))
    await t.settle(T0 + 3 * HOUR)
    t.freee.put(deal(101, paid("2026-12-17")))
    await t.settle(T0 + 4 * HOUR)
    expect(keys(t.events())).toEqual([unsettledKey(101), "1/deal/101:settled:2"])
  })

  test("companyId を変えたら、初めてと同じに扱う", async () => {
    const t = await observing()
    t.freee.answer = ({ path }) => Response.json(path === "deals" ? { deals: [deal(501), deal(502)], meta: { total_count: 2 } } : { wallet_txns: [txn(601)] })
    const { events, sent } = await t.settle(T0 + HOUR, { over: { companyId: 2 } })
    expect([events, sent.flatMap(paths)]).toEqual([[], ["wallet_txns", "deals"]])
    expect(JSON.parse(t.job().position!)).toMatchObject({ companyId: 2, open: [501, 502] })
  })

  test("まとめて増えた取引と、まとめて決済された取引を、1回の上限ずつ、全部1回ずつ Event にする", async () => {
    const t = await observing([])
    const ids = range(1, 230)
    t.freee.put(...ids.map((id) => deal(id)))
    const first = await t.settle(T0 + HOUR)
    expect(keys(first.events).sort()).toEqual(ids.map((id) => unsettledKey(id)).sort())
    expect(first.sent).toHaveLength(Math.ceil(230 / NEW_PER_POLL))

    t.freee.put(...ids.slice(0, 23).map((id) => deal(id, paid("2026-12-17"))))
    const second = await t.settle(T0 + 2 * HOUR)
    expect(keys(second.events).sort()).toEqual(ids.slice(0, 23).map((id) => `1/deal/${id}:settled:2`).sort())
    const details = second.sent.map((tick) => paths(tick).filter((p) => p.startsWith("deals/")).length)
    expect(Math.max(...details)).toBe(DETAILS_PER_POLL)
    // 読み残しがある間は、一覧を読み直さない
    expect(second.sent.map((tick) => paths(tick).includes("deals"))).toEqual([true, false, false, false, false, true])
  })

  test("500件までは読み、超えたら何も決済にせずに config で止める。lookbackDays を短くすると続きから読む", async () => {
    const t = await observing([])
    const old = range(1, 300).map((id) => deal(id, { issue_date: "2026-08-01" }))
    t.freee.put(...old, ...range(301, DEALS_MAX - 300).map((id) => deal(id)))
    const full = await t.settle(T0 + HOUR)
    expect(full.events).toHaveLength(DEALS_MAX)
    expect(paths((await t.tick(full.at + 15 * MINUTE)).sent)).toEqual(["wallet_txns", ...Array<string>(5).fill("deals")])

    t.freee.put(deal(501))
    const { events, sent } = await t.tick(full.at + HOUR)
    expect([events.length, paths(sent)]).toEqual([0, ["wallet_txns", "deals"]])
    expect(t.job()).toMatchObject({ next_at: null, stopped_reason: "config", last_error: "未決済の取引が 500 件を超えた。lookbackDays を短くする" })
    expect((await t.tick(full.at + 2 * HOUR)).sent).toEqual([])

    const resumed = await t.settle(full.at + 3 * HOUR, { over: { lookbackDays: 60 } })
    expect(keys(resumed.events)).toEqual([unsettledKey(501)])
  })
})

describe("明細", () => {
  test("新しい入金だけを1回ずつ Event にする。取引日の古い明細も拾い、出金は読まない", async () => {
    const t = await observing()
    t.freee.txns.push(txn(2), txn(3, { date: "2026-12-12" }), txn(4, { entry_side: "expense" }), txn(5, { date: "2026-12-01" }))
    const { events } = await t.settle(T0 + HOUR)
    expect(keys(events)).toEqual([receivedKey(3), receivedKey(2)])
    expect(events[1]).toMatchObject({ type: "freee.wallet_txn.received", resource_id: "freee:1/wallet_txn/2", occurred_at: T0 + HOUR, before: null, after: null })
    expect(events[1].payload).toEqual({ txnId: 2, date: "2026-12-16", amount: 5000, walletableType: "bank_account", walletableId: 1, status: 1, description: "振込 カ）ABC" })
    expect(t.resources().get("freee:1/wallet_txn/2")).toMatchObject({ type: "wallet_txn", title: null, url: null, state: null, data: {} })
    expect((await t.settle(T0 + 2 * HOUR)).events).toEqual([])
  })

  test("同じ日に100件を超えて届いても、1回に1ページずつ、全部を1回ずつ拾う。読む間に増えても飛ばさない", async () => {
    const t = await observing()
    let last = 1
    const arrive = (count: number) => t.freee.txns.push(...range(last + 1, count).map((id) => txn((last = id), { date: id % 2 ? "2026-12-11" : "2026-12-16" })))
    arrive(340)
    let at = T0 + HOUR
    for (const more of [130, 250, 99, 0, 0, 0]) {
      const { sent } = await t.tick(at)
      expect(paths(sent).filter((p) => p === "wallet_txns")).toHaveLength(1)
      arrive(more)
      at += MINUTE
    }
    at = (await t.settle(at)).at
    await t.settle(at + 15 * MINUTE)
    expect(keys(t.events()).sort()).toEqual(range(2, last - 1).map(receivedKey).sort())
  })

  test("何ページも読む途中で日本時間の0時を越えても、読む範囲を変えず、前からある明細を飛ばさない", async () => {
    const t = setup()
    // 最後に作られた30件が、0時を越えると範囲から外れる日付を持つ
    t.freee.txns.push(...range(1, 250).map((id) => txn(id, { date: id > 220 ? "2026-12-10" : "2026-12-16" })))
    const { at } = await t.settle(Date.parse("2026-12-17T23:58:00+09:00"))
    expect(at).toBe(Date.parse("2026-12-18T00:01:00+09:00"))
    t.freee.txns.push(txn(251, { date: "2026-12-17" }))
    expect(keys((await t.settle(at + 15 * MINUTE)).events)).toEqual([receivedKey(251)])
  })

  test("7日より前の明細は、覚えている一覧から消す", async () => {
    const t = await observing()
    t.freee.txns.push(txn(2, { date: "2026-12-20" }))
    await t.settle(T0 + 4 * DAY)
    expect(JSON.parse(t.job().position!).txns.seen).toEqual({ "2026-12-16": [1], "2026-12-20": [2] })
    await t.settle(T0 + 7 * DAY)
    expect(JSON.parse(t.job().position!).txns.seen).toEqual({ "2026-12-20": [2] })
  })

  test("目印の明細が消されても、残りを読み終えて続ける", async () => {
    const t = await observing()
    t.freee.txns.push(...range(2, 150).map((id) => txn(id)))
    await t.settle(T0 + HOUR)
    t.freee.txns = t.freee.txns.filter((x) => x.id !== 151)
    t.freee.txns.push(txn(200))
    expect(keys((await t.settle(T0 + 2 * HOUR)).events)).toEqual([receivedKey(200)])
    expect((await t.settle(T0 + 3 * HOUR)).sent).toHaveLength(1)
  })
})

describe("途中で落ちたとき", () => {
  test("結果を書く前に落ちても、次の poll が同じ鍵で見つけ直し、Event は1つ", async () => {
    const t = await observing([deal(101), deal(102)])
    t.freee.put(deal(101, paid("2026-12-17")), deal(103))
    t.freee.deals.delete(102)
    t.freee.txns.push(txn(2))
    const tried: string[][] = []
    const failing: Executor = {
      async batch(statements) {
        const written = statements.filter((s) => s.sql.startsWith("INSERT INTO observation_events"))
        if (written.length === 0) return t.exec.batch(statements)
        tried.push(written.map((s) => s.params[2] as string))
        throw new Error("D1_ERROR: Network connection lost.")
      },
    }
    for (const at of [T0 + HOUR, T0 + 3 * HOUR]) await t.tick(at, { exec: failing })
    expect([t.events().length, t.resources().size]).toEqual([0, 0])
    expect((await t.settle(T0 + 8 * HOUR)).events).toHaveLength(4)
    expect(tried).toHaveLength(2)
    for (const given of tried) expect(given).toEqual(keys(t.events()))
  })

  test("保持期間で行が消えた取引は、回数を1から数え直す。前の鍵の Event も消えている", async () => {
    const t = await observing([])
    t.freee.put(deal(101))
    await t.settle(T0 + HOUR)
    for (let i = 0; i < 2; i++) await purgeExpired(t.exec, [{ source: "freee", retentionDays: 90 }], T0 + 91 * DAY)
    expect([t.events().length, t.resources().size]).toEqual([0, 0])
    t.freee.put(deal(101, paid("2027-03-18")))
    expect((await t.settle(T0 + 91 * DAY)).events).toMatchObject([{ dedup_key: "1/deal/101:settled:1", before: null }])
  })
})

describe("枠", () => {
  function perJstDay(times: number[]): number[] {
    const days = new Map<number, number>()
    for (const at of times) days.set(Math.floor((at + 9 * HOUR) / DAY), (days.get(Math.floor((at + 9 * HOUR) / DAY)) ?? 0) + 1)
    return [...days.values()]
  }

  /** 毎分の tick を流し、会計 API へ送った時刻を返す */
  async function run(t: ReturnType<typeof setup>, from: number, until: number, each: (now: number) => void = () => {}) {
    const times: number[] = []
    for (let now = from; now < until; now += MINUTE) {
      each(now)
      times.push(...(await t.tick(now)).sent.map(() => now))
    }
    return times
  }

  test("変化が絶えなくても、日本時間の1日に1,400回、どの24時間でも3,000回を超えず、読むのをやめない", async () => {
    const t = setup()
    let next = 1
    const times = await run(t, T0, T0 + 2.5 * DAY, () => {
      for (const id of range(next - 6, 6)) if (id > 0) t.freee.put(deal(id, { issue_date: "2026-12-16", ...paid("2026-12-17") }))
      t.freee.put(...range(next, 6).map((id) => deal(id, { issue_date: "2026-12-16" })))
      next += 6
    })
    expect(Math.max(...perJstDay(times))).toBeLessThanOrEqual(DAILY_MAX)
    expect(Math.max(...perJstDay(times))).toBeGreaterThan(DAILY_BURST)
    for (const [i, at] of times.entries()) if (i % 50 === 0) expect(times.filter((x) => x >= at && x < at + DAY).length).toBeLessThan(3000)
    const gaps = times.slice(1).map((at, i) => at - times[i])
    expect(Math.max(...gaps)).toBeLessThanOrEqual(2 * HOUR)
    expect(t.job()).toMatchObject({ failures: 0, stopped_reason: null })
  }, 60_000)

  test("ふだんの1日は、15分おきの一覧と明細、トークンの更新3回か4回で済み、間隔を伸ばさない", async () => {
    const t = await observing(range(1, 150).map((id) => deal(id)))
    const refreshed = t.freee.refreshes.length
    const times = await run(t, T0 + MINUTE, T0 + MINUTE + DAY)
    // 更新の poll の次の tick で読むので、更新のたびに1分ずつ後ろへずれ、1日に95回になる
    expect(times).toHaveLength(95 * 3)
    expect(t.freee.refreshes.length - refreshed).toBeWithin(3, 5)
    expect(t.job().last_error).toBeNull()
  }, 30_000)

  test("量を使い切った日は要求を送らずに limited で待ち、日本時間の0時に戻る", async () => {
    const t = await observing()
    const used = (count: number) => t.db.query("UPDATE jobs SET next_at = NULL, position = json_set(position, '$.sent.count', ?)").run(count)
    used(DAILY_MAX)
    expect((await t.tick(T0 + HOUR)).sent).toEqual([])
    expect(t.job()).toMatchObject({ failures: 0, stopped_reason: null, last_error: "freee の1日の要求の上限を超えないよう、間隔を伸ばす" })
    const midnight = Date.parse("2026-12-18T00:00:00+09:00")
    expect(t.job().next_at).toBe(midnight)
    await t.settle(midnight)
    expect(JSON.parse(t.job().position!).sent).toEqual({ day: "2026-12-18", count: 2 })
    used(DAILY_BURST + 100)
    t.db.query("UPDATE jobs SET next_at = NULL").run()
    await t.tick(midnight + HOUR)
    expect(t.job().next_at).toBeWithin(midnight + 3 * HOUR, midnight + 4 * HOUR)
  })

  test("1回の poll は、外への要求12回と、D1 の4回に収まる", async () => {
    const t = await observing(range(1, 450).map((id) => deal(id)))
    t.freee.put(...range(1, 20).map((id) => deal(id, paid("2026-12-17"))), ...range(1001, 60).map((id) => deal(id)))
    t.freee.txns.push(...range(2, 150).map((id) => txn(id)))
    let batches = 0
    const { sent } = await t.tick(T0 + HOUR, { exec: { batch: (statements) => (batches++, t.exec.batch(statements)) } })
    expect(sent).toHaveLength(1 + 5 + DETAILS_PER_POLL)
    // jobs を読む、取り合い、トークンを読む、previous、結果
    expect(batches).toBe(5)
    await t.settle(T0 + HOUR + MINUTE)
    expect(t.events()).toHaveLength(20 + 60 + 150)
  })

  test("応答が遅ければ、持ち時間のうちに結果を書けるよう、残りの詳細を次の tick に回す。一覧の途中なら、決済とみなさずに失敗にする", async () => {
    const t = await observing(range(1, 150).map((id) => deal(id)))
    t.freee.put(...range(1, 5).map((id) => deal(id, paid("2026-12-17"))))
    const slow = (ms: number) => () => (setSystemTime(Date.now() + ms), null)
    setSystemTime(T0 + HOUR)
    t.freee.answer = slow(READ_FOR_MS / 4 + 1)
    expect(paths((await t.tick(T0 + HOUR)).sent)).toEqual(["wallet_txns", "deals", "deals", "deals/1"])
    expect(t.job()).toMatchObject({ next_at: T0 + HOUR, last_error: null })
    t.freee.answer = null
    expect(keys((await t.settle(T0 + HOUR + MINUTE)).events)).toEqual(range(2, 4).map((id) => `1/deal/${id}:settled:1`))

    t.freee.answer = slow(READ_FOR_MS / 2 + 1)
    const { sent, events } = await t.tick(T0 + 2 * HOUR)
    expect([paths(sent), events]).toEqual([["wallet_txns", "deals"], []])
    expect(t.job()).toMatchObject({ failures: 1, last_error: "freee の応答が遅く、取引の一覧を持ち時間のうちに読み終えない" })
  })
})

describe("断られたとき", () => {
  test("SOURCE_FREEE が無ければ、D1 にも freee にも触らずに config で止める", async () => {
    const { exec, db } = migratedExecutor()
    const t = setup()
    const poller = freeePoller(t.source, { credential: { ok: false, error: "SOURCE_FREEE が無い" } })
    await runPollers(exec, [poller], T0, t.freee.fetch)
    expect(db.query("SELECT stopped_reason, last_error FROM jobs").get()).toEqual({ stopped_reason: "config", last_error: "SOURCE_FREEE が無い" })
    expect([t.freee.refreshes, t.freee.sent]).toEqual([[], []])
  })

  test("更新トークンが使えなくなると auth で止まり、認可し直して SOURCE_FREEE を入れ直すと、続きから読む", async () => {
    const t = await observing()
    const next = t.freee.authorize()
    await t.tick(T0 + 7 * HOUR)
    expect(t.job()).toMatchObject({ next_at: null, stopped_reason: "auth" })
    expect(t.job().last_error).toContain("scripts/freee-auth.ts で認可し直し、SOURCE_FREEE を入れ直す")
    t.freee.put(deal(102))
    expect((await t.tick(T0 + 8 * HOUR)).sent).toEqual([])
    t.secret.refreshToken = next
    expect(keys((await t.settle(T0 + 9 * HOUR)).events)).toEqual([unsettledKey(102)])
    expect(t.job().stopped_reason).toBeNull()
  })

  test.each([
    ["401 company_not_found", () => apiError(401, "company_not_found"), "config"],
    ["401 invalid_authorization_company_id", () => plainError(401, "invalid_authorization_company_id"), "config"],
    ["401 re_authorization_required", () => plainError(401, "re_authorization_required"), "auth"],
    ["403 access_denied", () => Response.json({ error: "access_denied", message: "権限がありません" }, { status: 403 }), "auth"],
  ])("%s は、設定か認証の値を直すまで止める", async (_, answer, reason) => {
    const t = await observing()
    t.freee.answer = answer
    await t.tick(T0 + HOUR)
    expect(t.job()).toMatchObject({ next_at: null, stopped_reason: reason })
  })

  test.each([
    ["過度のアクセスの403", () => Response.json({ message: "しばらくしてからお試しください" }, { status: 403 }), FORBIDDEN_WAIT_MS],
    ["本文の無い403", () => new Response("", { status: 403 }), FORBIDDEN_WAIT_MS],
    ["429 と x-ratelimit-reset", () => apiError(429, null, "", { "x-ratelimit-reset": "2026-12-17T13:30:00+09:00" }), 2.5 * HOUR],
    ["429", () => apiError(429, null, ""), HOUR],
  ])("%s は、時刻まで待ち、失敗に数えない", async (_, answer, wait) => {
    const t = await observing()
    t.freee.answer = answer
    await t.tick(T0 + HOUR)
    expect(t.job()).toMatchObject({ next_at: T0 + HOUR + wait, failures: 0, stopped_reason: null })
  })

  test.each([
    ["401 user_do_not_have_permission", () => apiError(401, "user_do_not_have_permission")],
    ["401 freee_plan_limit", () => apiError(401, "freee_plan_limit")],
    ["403 source_ip_address_limit", () => apiError(403, "source_ip_address_limit")],
    ["403 で権限の文だけ", () => apiError(403, null, "このアプリケーションにはアクセス権限がないエンドポイントです。")],
    ["知らない種類の401", () => plainError(401, "brand_new_code")],
    ["400", () => apiError(400, null)],
    ["一覧の404", () => apiError(404, null)],
    ["503", () => new Response("<html>", { status: 503 })],
    ["転送", () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com/" } })],
    ["JSON でない200", () => new Response("<html>")],
    ["一覧の無い200", () => Response.json({})],
    ["件数の無い一覧", (sent: Sent) => Response.json(sent.path === "deals" ? { deals: [] } : { wallet_txns: [] })],
    ["読めない取引のある一覧", (sent: Sent) => Response.json(sent.path === "deals" ? { deals: [{ id: 101 }], meta: { total_count: 1 } } : { wallet_txns: [] })],
    ["100件を超えるページ", () => Response.json({ wallet_txns: range(1, 101).map((id) => txn(id)) })],
  ])("%s は、止めずに間隔を伸ばし、決済とみなさない", async (_, answer) => {
    const t = await observing()
    const { position } = t.job()
    t.freee.answer = answer
    expect((await t.tick(T0 + HOUR)).events).toEqual([])
    expect(t.job()).toMatchObject({ next_at: T0 + HOUR + 30 * MINUTE, failures: 1, stopped_reason: null, position })
    expect(t.job().last_error).toContain("freee の")
  })

  test("詳細の404は、freee の JSON のときだけ削除と読む", async () => {
    const t = await observing()
    t.freee.deals.delete(101)
    t.freee.answer = ({ path }) => (path === "deals/101" ? new Response("<html>Not Found</html>", { status: 404 }) : null)
    expect((await t.tick(T0 + HOUR)).events).toEqual([])
    expect(t.job()).toMatchObject({ failures: 1, last_error: "freee の取引の詳細の応答が 404" })
    t.freee.answer = null
    expect(keys((await t.settle(T0 + 2 * HOUR)).events)).toEqual(["1/deal/101:removed:1"])
  })

  test("期限の前に断られたトークンは、間隔を伸ばした次の poll で取り直す。取り直しても断られ続けるときは、1日の要求が30回、更新が10回に収まる", async () => {
    const t = await observing()
    t.freee.accessToken = "access-other"
    await t.tick(T0 + 2 * HOUR)
    expect(t.job()).toMatchObject({ failures: 1, stopped_reason: null, next_at: T0 + 2.5 * HOUR })
    expect(t.job().last_error).toContain("401（expired_access_token）")
    await t.settle(T0 + 2.5 * HOUR)
    expect(t.freee.refreshes).toEqual(["refresh-0", "refresh-1"])

    t.freee.answer = () => plainError(401, "expired_access_token")
    let polls = 0
    for (let now = T0 + 3 * HOUR; now < T0 + 27 * HOUR; now += MINUTE) polls += (await t.tick(now)).sent.length
    expect(polls).toBeLessThanOrEqual(30)
    expect(t.freee.refreshes.length - 2).toBeLessThanOrEqual(10)
    expect(t.job().stopped_reason).toBeNull()
  }, 20_000)

  test("トークン、金額、振込人の名前が、エラーの文と position に入らない", async () => {
    const secrets = ["access-", "refresh-", SECRET.clientId, SECRET.clientSecret, "7654321", "カ）ABC", "123-456"]
    const leak = "access-1 refresh-1 7654321 カ）ABC 123-456"
    const answers: ((sent: Sent) => Response)[] = [
      () => {
        throw new TypeError(`Unable to connect: ${leak}`)
      },
      () => new Response(leak, { status: 500 }),
      () => new Response(`{${leak}`),
      () => apiError(401, leak, leak),
      () => apiError(429, leak, leak),
      () => plainError(403, leak, leak),
      () => Response.json({ error: "access_denied", message: leak }, { status: 403 }),
      () => apiError(401, "company_not_found", leak),
      () => Response.json({ wallet_txns: [{ id: leak, amount: 7654321 }] }),
      ({ path }) => Response.json(path === "deals" ? { deals: [{ id: 1, status: leak, amount: 7654321 }], meta: { total_count: 1 } } : { wallet_txns: [] }),
    ]
    for (const answer of answers) {
      const t = await observing([deal(101, { amount: 7654321, due_amount: 7654321 })])
      t.freee.put(deal(102, { amount: 7654321, due_amount: 7654321 }))
      t.freee.txns.push(txn(2, { amount: 7654321 }))
      await t.settle(T0 + HOUR)
      expect(t.events()).toHaveLength(2)
      t.freee.answer = answer
      await t.tick(T0 + 2 * HOUR)
      const { last_error, position } = t.job()
      expect(last_error).toContain("freee の")
      for (const secret of secrets) expect([secret, last_error!.includes(secret), position!.includes(secret)]).toEqual([secret, false, false])
      expect(JSON.stringify(t.db.query("SELECT * FROM observation_events WHERE source = 'source'").all())).not.toContain(leak)
    }
  })

  test("読めない position からは、初めてとして読み直さない", async () => {
    const t = await observing()
    const whole = JSON.parse(t.job().position!)
    for (const broken of ["{", "{}", "null", JSON.stringify({ ...whole, open: ["101"] }), JSON.stringify({ ...whole, txns: { ...whole.txns, seen: { x: 1 } } })]) {
      t.db.query("UPDATE jobs SET position = ?, next_at = NULL, failures = 0").run(broken)
      expect((await t.tick(T0 + HOUR)).sent).toEqual([])
      expect(t.job()).toMatchObject({ position: broken, last_error: "freee の前回の位置が読めない" })
    }
  })
})

describe("残す項目", () => {
  test("7.5の表と boundary.ts が同じで、書いた値は表の path だけ。品目、備考、残高、取引先の番号の文字は残さない", async () => {
    const design = designRules(readFileSync(join(import.meta.dir, "../../../docs/design/phase-4-sources.md"), "utf8"), "7.5 freee")
    const byPath = <T extends { path: string }>(rules: readonly T[]) => [...rules].sort((a, b) => a.path.localeCompare(b.path))
    expect(byPath(design)).toEqual(byPath(freeeRules))
    expect(freeeRules.filter((r) => r.exposed && /amount|walletable|partner|description|refNumber/i.test(r.path))).toEqual([])

    const t = await observing([])
    const raw = { details: [{ id: 11, description: "ひみつの備考", amount: 1 }], partner_code: "secret-code", receipts: [{ description: "ひみつのメモ" }] }
    t.freee.put(deal(101, raw), deal(102, raw))
    t.freee.txns.push(txn(2, { balance: 9876543 }))
    await t.settle(T0 + HOUR)
    t.freee.put(deal(101, { ...raw, ...paid("2026-12-17") }))
    await t.settle(T0 + 2 * HOUR)
    t.freee.put(deal(101, raw))
    t.freee.deals.delete(102)
    await t.settle(T0 + 3 * HOUR)
    const stored = [t.db.query("SELECT * FROM observation_events").all(), t.db.query("SELECT * FROM resources").all()]
    expect([...writtenPaths(stored[0] as never, stored[1] as never)].sort()).toEqual(freeeRules.map((r) => r.path).sort())
    for (const text of ["ひみつ", "secret-code", "9876543"]) expect(JSON.stringify(stored)).not.toContain(text)
  })

  test("値の欠けた取引と明細は、null で残す", async () => {
    const t = await observing([])
    t.freee.put({ id: 101, issue_date: "2026-12-10", status: "unsettled", type: "income" } as unknown as RawDeal)
    t.freee.txns.push({ id: 2, date: "2026-12-16", entry_side: "income", description: "", walletable_type: "<b>" } as never)
    const { events } = await t.settle(T0 + HOUR)
    expect(events.map((e) => e.payload)).toEqual([
      { dealId: 101, companyId: 1, status: "unsettled", amount: null, dueAmount: null, issueDate: "2026-12-10", dueDate: null, paymentDate: null, partnerId: null, refNumber: null },
      { txnId: 2, date: "2026-12-16", amount: null, walletableType: null, walletableId: null, status: null, description: null },
    ])
  })
})
