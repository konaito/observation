import type { Database } from "bun:sqlite"
import { beforeAll, expect, test } from "bun:test"
import { tryHook } from "../../../src/core/hooks/try"
import type { HookDefinition } from "../../../src/core/hooks/types"
import { runPollers } from "../../../src/core/poll"
import type { Executor, Json } from "../../../src/core/types"
import { hookDeps } from "../../../src/server/hook-env"
import { freeePoller } from "../../../src/sources/freee/adapter"
import { freeeRules } from "../../../src/sources/freee/boundary"
import { readers } from "../../../src/sources/registry"
import { migratedExecutor } from "../../helpers/sqlite"
import { COMPANY, deal, FakeFreee, paid, SECRET, txn } from "./fake-freee"

// test/sources/exposure.test.ts と同じ形で、freee の Adapter が書いた Event と Resource から、Hook が送る要求に何が入るかを見る
const SOURCE = { id: "freee", kind: "freee" as const, credential: "default", retentionDays: 90, everyMinutes: 15, companyId: COMPANY, lookbackDays: 180 }
const MINUTE = 60_000
const T0 = Date.parse("2026-12-17T01:00:00Z")

/** 既定では、要求のどこにも出てはいけない値。金額、未決済の額、口座、取引先、管理番号、摘要 */
const PRIVATE = ["7654321", "1234567", "bank_account", "887766", "20199", "REF-9", "カ）ABC"]

let db: Database
let exec: Executor
let events: { id: number; type: string }[]

beforeAll(async () => {
  ;({ db, exec } = migratedExecutor())
  const freee = new FakeFreee()
  const poller = freeePoller({ ...SOURCE, expose: [] }, { credential: { ok: true, value: SECRET } })
  let now = T0
  const ticks = async () => {
    for (const end = now + 20 * MINUTE; now < end; now += MINUTE) await runPollers(exec, [poller], now, freee.fetch)
  }
  await ticks()
  const raw = { amount: 7654321, due_amount: 1234567, partner_id: 20199, ref_number: "REF-9" }
  freee.put(deal(101, raw), deal(102, raw))
  freee.txns.push(txn(2, { amount: 7654321, walletable_id: 887766 }))
  await ticks()
  freee.put(deal(101, { ...raw, ...paid("2026-12-17"), due_amount: 1234567 }))
  await ticks()
  freee.put(deal(101, raw))
  freee.deals.delete(102)
  await ticks()
  events = db.query("SELECT id, type FROM observation_events WHERE source = 'freee' ORDER BY id").all() as typeof events
})

const hook = (type: string, body: Json): { id: string; definition: HookDefinition } => ({ id: "h_1", definition: { name: "example", trigger: { event: type }, conditions: [], action: { type: "http", target: "notify", method: "POST", path: "/m", body } } })

async function requestOf(event: (typeof events)[number], body: Json, expose: string[] = []) {
  const env = { DB: null as unknown as D1Database, HOOK_TARGETS: '{"notify":{"origin":"https://notify.example.com"}}', SOURCES: JSON.stringify([{ ...SOURCE, expose }]) }
  const [result] = await tryHook(exec, hookDeps(env, readers), hook(event.type, body), event.id)
  return result
}

/** Event か Resource に値のある path */
async function present(event: (typeof events)[number], paths: string[]) {
  const deps = { ...hookDeps({ DB: null as unknown as D1Database }, readers), boundaries: { freee: { rules: [{ path: "**", exposed: true, untrusted: false }], expose: [] } } }
  const found: string[] = []
  for (const path of paths) {
    const [{ request }] = await tryHook(exec, deps, hook(event.type, `{{${path}}}`), event.id)
    if (request && request.body !== null) found.push(path)
  }
  return found
}

const TREES = ["event.before", "event.after", "event.payload", "resource.data"]
const hidden = freeeRules.filter((r) => !r.exposed)

test("見る Event は4種類で、出さない値も D1 には残っている", () => {
  expect(events.map((e) => e.type).sort()).toEqual(["freee.deal.removed", "freee.deal.settled", "freee.deal.unsettled", "freee.deal.unsettled", "freee.deal.unsettled", "freee.wallet_txn.received"])
  const stored = JSON.stringify([db.query("SELECT * FROM observation_events").all(), db.query("SELECT * FROM resources").all()])
  for (const value of PRIVATE) expect([value, stored.includes(value)]).toEqual([value, true])
})

test("既定では、木ごと差し込んでも、金額、口座、取引先、摘要を出さない。出す値には印を付けない", async () => {
  for (const event of events) {
    const open = await present(event, freeeRules.filter((r) => r.exposed).map((r) => r.path))
    expect(open.length).toBeGreaterThanOrEqual(event.type === "freee.wallet_txn.received" ? 2 : 4)
    const { request } = await requestOf(event, Object.fromEntries(open.map((path) => [path, `{{${path}}}`])))
    expect(request).not.toBeNull()
    expect(request).not.toHaveProperty("untrusted")
    const trees = await Promise.all((await present(event, TREES)).map((tree) => requestOf(event, `{{${tree}}}`)))
    for (const value of PRIVATE) expect([event.type, value, JSON.stringify([request, ...trees.map((t) => t.request)]).includes(value)]).toEqual([event.type, value, false])
  }
})

test("出さない値は、1つずつ差し込むと失敗になり、expose に書くと出る。未信頼の印が付くのは摘要だけ", async () => {
  const seen = new Set<string>()
  for (const event of events) {
    for (const rule of hidden) {
      if ((await present(event, [rule.path])).length === 0) continue
      seen.add(rule.path)
      expect(await requestOf(event, { v: `{{${rule.path}}}` })).toMatchObject({ request: null, error: `${rule.path} は、source freee の決まりで出さない。出すなら、設定の sources の expose に書く` })
      const { request } = await requestOf(event, { v: `{{${rule.path}}}`, id: "{{event.id}}" }, [rule.path])
      expect([rule.path, request !== null, request?.untrusted]).toEqual([rule.path, true, rule.path === "event.payload.description" ? ["/v"] : undefined])
    }
  }
  expect([...seen].sort()).toEqual(hidden.map((r) => r.path).sort())
})
