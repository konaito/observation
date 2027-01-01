import { afterEach, expect, spyOn, test } from "bun:test"
import { tick } from "../src/server/tick"
import { migratedDatabase, sqliteD1 } from "./helpers/sqlite"

const NOW = Date.parse("2026-12-17T00:00:00Z")
const MINUTE = 60_000
const FIXTURE = `${import.meta.dir}/fixtures/tick-no-ai-before.json`
// 記録の後に #152 で、送信の段の片づけの batch に足した文。期限の来た行が無ければ何も書かないので、外して比べ、残る行で確かめる
const EXPIRED_EVENT = "INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth)\nSELECT 'execution', 'execution.expired'"

// 記録の後に #168 で、どの段も失敗しなかった tick の最後に足した batch。外して比べる
const COMPLETED = "UPDATE jobs SET last_success_at = ? WHERE name = 'tick'"

const action = (path: string, extra: object = {}) => ({ type: "http", target: "notify", method: "POST", path, headers: { authorization: "Bearer {{secret.token}}" }, body: { text: "{{event.after.title}}" }, ...extra })
const TRACK = { id: "id", path: "/jobs/{{run.id}}", state: "state", states: { running: ["running"], succeeded: ["done"], failed: ["failed"] } }
const HOOKS: [id: string, definition: object][] = [
  ["h_now", { name: "すぐ", trigger: { event: "github.issue.created" }, conditions: [{ path: "event.after.title", op: "exists" }], action: action("/now"), policy: { cooldownMinutes: 10 } }],
  ["h_wait", { name: "待つ", trigger: { event: "github.issue.created", delayMinutes: 1 }, conditions: [{ path: "resource.state", op: "eq", value: "open" }], action: action("/wait") }],
  ["h_track", { name: "頼む", trigger: { event: "github.issue.created" }, conditions: [{ path: "resource.state", op: "exists" }], action: action("/jobs", { body: null, track: TRACK }) }],
  ["h_gate", { name: "聞く", trigger: { event: "github.issue.created" }, conditions: [], action: { ...action("/gate"), target: "gate" } }],
  ["h_clock", { name: "時刻", trigger: { schedule: { cron: "*/5 * * * *", timezone: "UTC" } }, conditions: [], action: action("/clock", { body: null }) }],
]

// 記録の後に #161 で表の名前を変えた。記録にある前の名前で、今の名前の表を読む
const RENAMED_SINCE_RECORD: Record<string, string> = { yonabe_requests: "action_requests" }

const spies: { mockRestore: () => void }[] = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

/** AI の設定の無い導入先で、3回の tick が書く値、送る要求、残る行 */
async function threeTicks() {
  const db = migratedDatabase()
  const clock = { now: NOW }
  const sent: object[] = []
  const respond = (url: string) =>
    url.endsWith("/w0.json") ? new Response('{"n":1}') : url.endsWith("/jobs") ? Response.json({ id: "r1", state: "running" }, { status: 202 }) : url.endsWith("/jobs/r1") ? Response.json({ id: "r1", state: "done" }) : new Response("ok")
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation((async (input: string, init: RequestInit) => {
      sent.push({ tick: Math.round((clock.now - NOW) / MINUTE), url: input, method: init.method, body: init.body ?? null })
      return respond(input)
    }) as unknown as typeof fetch),
    spyOn(Date, "now").mockImplementation(() => clock.now),
    spyOn(console, "error").mockImplementation(() => {}),
  )
  for (const [id, definition] of HOOKS) {
    db.prepare("INSERT INTO hooks (id, version, enabled, after_event_id, active_since, created_at, updated_at) VALUES (?, 1, 1, 0, 0, 0, 0)").run(id)
    db.prepare("INSERT INTO hook_versions (hook_id, version, definition, created_at) VALUES (?, 1, ?, 0)").run(id, JSON.stringify(definition))
  }
  // 送る数の上限（SENDS_PER_TICK）を変えると、送り手の空振りの数が変わる。どの tick も送り手の数（3）より少なく送り、上限に左右されない場面にする
  db.prepare("UPDATE hooks SET next_run_at = ? WHERE id = 'h_clock'").run(NOW + MINUTE)
  db.prepare("INSERT INTO resources (id, source, type, external_id, title, url, state, data, created_at, updated_at, observed_at) VALUES ('github:example/app#1', 'github', 'issue', 'example/app#1', 't', 'u', 'open', '{}', 1, 1, 1)").run()
  for (const [key, resource] of [["d1", "github:example/app#1"], ["d2", null]])
    db.prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at, after) VALUES ('github', 'github.issue.created', ?, ?, ?, ?, '{\"title\":\"題\"}')").run(key, resource, NOW, NOW)
  const { binding, batches } = sqliteD1(db)
  const env = {
    DB: binding,
    HOOK_TARGETS: JSON.stringify({ notify: { origin: "https://notify.example.com" }, gate: { origin: "https://gate.example.com", approval: true } }),
    HOOK_SECRETS: JSON.stringify({ notify: { token: "t-0123" } }),
    WATCHES: JSON.stringify([{ id: "w0", target: "notify", path: "/w0.json", everyMinutes: 1 }]),
  }
  const perTick: number[] = []
  for (let i = 0; i < 3; i++) {
    const from = batches.length
    await tick(env, clock.now)
    perTick.push(batches.slice(from).filter((statements) => statements[0].sql !== COMPLETED).length)
    clock.now += MINUTE
  }
  const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name").all() as { name: string }[]).map((t) => t.name)
  const rows = Object.fromEntries(tables.map((table) => [table, db.query(`SELECT * FROM ${table} ORDER BY rowid`).all()]))
  const expiredEvents = batches.flat().filter(({ sql }) => sql.startsWith(EXPIRED_EVENT)).length
  const completions = batches.filter((statements) => statements[0].sql === COMPLETED).map((statements) => statements.map(({ params }) => params))
  const written = batches.filter((statements) => statements[0].sql !== COMPLETED).map((statements) => statements.filter(({ sql }) => !sql.startsWith(EXPIRED_EVENT)).map(({ params }) => params))
  // watch の本文の sha256 は、ID の形の値を断る scripts/private-values.ts に当たるので伏せる
  return {
    ...(JSON.parse(JSON.stringify({ perTick, written, sent, rows }).replace(/[0-9a-f]{64}/g, "<sha256>")) as { perTick: number[]; written: unknown[][][]; sent: object[]; rows: Record<string, unknown[]> }),
    expiredEvents,
    completions,
  }
}

const sendsPerTick = ({ sent }: { sent: object[] }) => [0, 1, 2].map((i) => (sent as { tick: number; url: string }[]).filter((s) => s.tick === i && !s.url.endsWith(".json")).length)

// 記録は、判定の段を足す前の main（1959e40）で、このファイルを RECORD=1 で流して取った。
// 文の字面は比べない。判定待ちを除く句が足されても、書く値と結果が同じなら、AI を使わない導入先の動きは変わらない
test("設定に ai の無い導入先では、3回の tick の batch の数、書く値、送る要求、残る行が、判定の段を足す前と同じ。違いは、動いた印の batch に足した判定の段を動かすかの1文だけ", async () => {
  const { expiredEvents, completions, ...now } = await threeTicks()
  expect(completions).toEqual([0, 1, 2].map((i) => [[NOW + i * MINUTE]]))
  const tickRow = (now.rows.jobs as { name: string; last_success_at: number | null }[]).find((job) => job.name === "tick")!
  expect(tickRow.last_success_at).toBe(NOW + 2 * MINUTE)
  tickRow.last_success_at = null
  if (process.env.RECORD === "1") return void (await Bun.write(FIXTURE, JSON.stringify(now, null, 2)))
  expect(expiredEvents).toBe(3)
  const before = (await Bun.file(FIXTURE).json()) as typeof now
  const marks = now.written.flatMap((params, i) => (params.length === before.written[i]?.length + 1 ? [i] : []))
  expect(marks).toEqual([0, now.perTick[0], now.perTick[0] + now.perTick[1]])
  for (const i of marks) expect(now.written[i].at(-1)).toHaveLength(2)
  const withoutMarks = now.written.map((params, i) => (marks.includes(i) ? params.slice(0, -1) : params))
  expect({ ...now, written: withoutMarks, rows: Object.fromEntries(Object.keys(before.rows).map((table) => [table, now.rows[RENAMED_SINCE_RECORD[table] ?? table]])) }).toEqual(before)
  expect(now.sent.length).toBeGreaterThan(5)
  expect(Math.max(...sendsPerTick(now))).toBeLessThanOrEqual(3)
  expect(now.rows.judgments).toEqual([])
})
