import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { dispatch, EVENTS_PER_TICK, PAYLOADS_PER_READ, prepareWaiting, WAITING_PER_TICK, WRITE_BYTES_PER_TICK } from "../../../src/core/hooks/dispatch"
import { CHECKABLE, type HookDefinition, type HookDeps, type HttpAction, type SourceReader } from "../../../src/core/hooks/types"
import type { Executor, Json, Statement } from "../../../src/core/types"
import { showAll } from "../../helpers/boundaries"
import { migratedDatabase, migratedExecutor, sqliteExecutor } from "../../helpers/sqlite"

const NOW = Date.parse("2026-12-17T00:00:00Z")
const MINUTE = 60_000
const DAY = 86_400_000

const definitionOf = (over: Partial<HookDefinition> = {}, action: Partial<HookDefinition["action"]> = {}): HookDefinition => ({
  name: "example",
  trigger: { event: "test.thing.updated" },
  conditions: [],
  action: { type: "http", target: "notify", method: "POST", path: "/messages", body: { text: "{{event.after.title}}" }, ...action },
  ...over,
})

type HookRow = { id?: string; version?: number; enabled?: number; after?: number; since?: number; paused?: number | null; definition?: HookDefinition }

function addHook(db: Database, { id = "h_1", version = 1, enabled = 1, after = 0, since = 0, paused = null, definition = definitionOf() }: HookRow = {}): void {
  db.prepare("INSERT INTO hooks (id, version, enabled, after_event_id, active_since, paused_until, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0)").run(id, version, enabled, after, since, paused)
  addVersion(db, id, version, definition)
}

function addVersion(db: Database, id: string, version: number, definition: HookDefinition): void {
  db.prepare("INSERT INTO hook_versions (hook_id, version, definition, created_at) VALUES (?, ?, ?, 0)").run(id, version, JSON.stringify(definition))
}

type EventOver = { source?: string; type?: string; key?: string; resource?: string | null; received?: number; occurred?: number; before?: Json; after?: Json; payload?: string | null; depth?: number | null }

let keys = 0
function addEvent(db: Database, { source = "test", type = "test.thing.updated", key = `d-${++keys}`, resource = null, received = NOW, occurred = NOW, before = null, after = { title: "題" }, payload = null, depth = null }: EventOver = {}): number {
  const json = (v: Json) => (v === null ? null : JSON.stringify(v))
  return Number(
    db
      .prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, depth) VALUES (?, ?, ?, ?, 'example', ?, ?, ?, ?, ?, ?)")
      .run(source, type, key, resource, occurred, received, json(before), json(after), payload, depth).lastInsertRowid,
  )
}

function putResource(db: Database, externalId: string, state: string, title = "いまの題"): void {
  db.prepare("INSERT INTO resources (id, source, type, external_id, title, url, state, data, created_at, updated_at, observed_at) VALUES (?, 'test', 'thing', ?, ?, NULL, ?, '{\"n\":1}', NULL, 5, 5) ON CONFLICT(id) DO UPDATE SET state = excluded.state, title = excluded.title").run(
    `test:${externalId}`,
    externalId,
    title,
    state,
  )
}

type Reads = { payloads: string[][]; details: string[][] }

function depsOf(stored: Record<string, string | null> = {}, details: Record<string, { [key: string]: Json }> = {}, now = NOW): HookDeps & { reads: Reads } {
  const reads: Reads = { payloads: [], details: [] }
  const reader: SourceReader = {
    async payloads(exec, dedupKeys) {
      reads.payloads.push(dedupKeys)
      await exec.batch([{ sql: "SELECT 1", params: [] }])
      return new Map(dedupKeys.flatMap((k) => (k in stored ? [[k, stored[k]] as const] : [])))
    },
    async details(exec, externalIds) {
      reads.details.push(externalIds)
      await exec.batch([{ sql: "SELECT 1", params: [] }])
      return new Map(externalIds.flatMap((k) => (k in details ? [[k, details[k]] as const] : [])))
    },
  }
  return { targets: { notify: { origin: "https://notify.example.com" } }, secrets: { notify: { token: "S3CRET" } }, readers: { test: reader }, boundaries: showAll(["test", "push", "schedule"]), fetch: () => Promise.reject(new Error("送らない")), now: () => now, log: () => {}, reads }
}

const executionsOf = (db: Database) => db.query("SELECT * FROM executions ORDER BY event_id, id").all() as Record<string, unknown>[]
const briefOf = (db: Database) => executionsOf(db).map((e) => [e.id, e.status, e.error_code])
const positionOf = (db: Database) => (db.query("SELECT position FROM jobs WHERE name = 'dispatch'").get() as { position: string } | null)?.position ?? null
const requestOf = (row: Record<string, unknown>) => JSON.parse(row.request as string) as { headers: Record<string, string>; body: Json; path: string }

function counting(inner: Executor): { exec: Executor; batches: Statement[][] } {
  const batches: Statement[][] = []
  return { batches, exec: { batch: (statements) => (batches.push(statements), inner.batch(statements)) } }
}

describe("dispatch", () => {
  test("当たった Hook と Event の組ごとに pending の行を1つ作り、最大の id まで進める", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db, { id: "h_1", version: 3, definition: definitionOf({ policy: { maxAttempts: 1 } }, { headers: { authorization: "Bearer {{secret.token}}", "x-run": "{{execution.id}}" }, acceptStatus: [409] }) })
    addHook(db, { id: "h_2", definition: definitionOf({ trigger: { event: ["other.kind", "test.thing.updated"] }, conditions: [{ path: "event.after.title", op: "eq", value: "題" }] }) })
    addHook(db, { id: "h_off", enabled: 0 })
    const id = addEvent(db)
    addEvent(db, { type: "test.thing.other" })
    await dispatch(exec, depsOf())
    const rows = executionsOf(db)
    expect(rows.map((r) => r.id)).toEqual([`h_1:${id}`, `h_2:${id}`])
    expect(rows[0]).toEqual({
      id: `h_1:${id}`,
      hook_id: "h_1",
      hook_version: 3,
      event_id: id,
      depth: 0,
      status: "pending",
      attempts: 0,
      max_attempts: 1,
      due_at: NOW,
      expires_at: NOW + DAY,
      lease_until: null,
      request: JSON.stringify({ target: "notify", method: "POST", path: "/messages", headers: { authorization: "Bearer {{secret.token}}", "x-run": `h_1:${id}` }, body: { text: "題" }, acceptStatus: [409] }),
      response_status: null,
      response_excerpt: null,
      error_code: null,
      error: null,
      created_at: NOW,
      updated_at: NOW,
      started_at: null,
      finished_at: null,
      approval: null,
      check_at: null,
      run_id: null,
      run_state: null,
      run_finished_at: null,
      result: null,
    })
    expect(rows[1].max_attempts).toBe(3)
    expect(positionOf(db)).toBe("2")
  })

  test("track のある Hook の実行だけに、作る時から check_at を入れる。送り終わるまでは読む行に入らない", async () => {
    const { db, exec } = migratedExecutor()
    const track = { id: "run.id", path: "/runs/{{run.id}}", state: "run.state", states: { succeeded: ["done"], failed: ["failed"] } }
    addHook(db, { id: "h_1", definition: definitionOf({}, { track }) })
    addHook(db, { id: "h_2", definition: definitionOf({ trigger: { event: "test.thing.updated", delayMinutes: 5 } }, { track }) })
    addHook(db, { id: "h_3" })
    addEvent(db)
    await dispatch(exec, depsOf())
    expect(executionsOf(db).map((e) => [e.hook_id, e.status, e.check_at])).toEqual([["h_1", "pending", NOW], ["h_2", "waiting", NOW], ["h_3", "pending", null]])
    const due = () => db.query(`SELECT hook_id FROM executions WHERE ${CHECKABLE} ORDER BY hook_id`).all()
    expect(due()).toEqual([])
    db.exec("UPDATE executions SET status = 'sent'")
    expect(due()).toEqual([{ hook_id: "h_1" }, { hook_id: "h_2" }])
  })

  test("Event が1件も無いとき、有効な Hook が無いときは何も書かない", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db)
    await dispatch(exec, depsOf())
    expect(positionOf(db)).toBe(null)
    db.exec("UPDATE hooks SET enabled = 0")
    addEvent(db)
    await dispatch(exec, depsOf())
    expect([positionOf(db), executionsOf(db).length]).toEqual([null, 0])
  })

  describe("途中で落ちて流し直す", () => {
    test("書く batch の前で落ちると何も残らず、次の tick が同じ Event から読み、1行だけ作る", async () => {
      const { db, exec } = migratedExecutor()
      addHook(db)
      const ids = [addEvent(db), addEvent(db)]
      let batches = 0
      const dying: Executor = { batch: (s) => (batches++ === 1 ? Promise.reject(new Error("落ちた")) : exec.batch(s)) }
      await expect(dispatch(dying, depsOf())).rejects.toThrow("落ちた")
      expect([batches, executionsOf(db).length, positionOf(db)]).toEqual([2, 0, null])
      await dispatch(exec, depsOf())
      await dispatch(exec, depsOf())
      expect(briefOf(db)).toEqual(ids.map((id) => [`h_1:${id}`, "pending", null]))
      expect(positionOf(db)).toBe(String(ids[1]))
    })

    test("位置を書く文が失敗すると、実行の行も残らない", async () => {
      const { db, exec } = migratedExecutor()
      addHook(db)
      addEvent(db)
      db.exec("CREATE TRIGGER stop BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT, 'stop'); END")
      await expect(dispatch(exec, depsOf())).rejects.toThrow("stop")
      expect(executionsOf(db).length).toBe(0)
      db.exec("DROP TRIGGER stop")
      await dispatch(exec, depsOf())
      expect(executionsOf(db).length).toBe(1)
    })

    test("同じ Event をもう一度読んでも、行は増えず、進んだ状態も戻らない", async () => {
      const { db, exec } = migratedExecutor()
      addHook(db)
      const id = addEvent(db)
      await dispatch(exec, depsOf())
      db.exec("UPDATE executions SET status = 'sent', attempts = 1, due_at = 1; DELETE FROM jobs")
      await dispatch(exec, depsOf({}, {}, NOW + MINUTE))
      expect(executionsOf(db).map((e) => [e.id, e.status, e.attempts, e.due_at, e.updated_at])).toEqual([[`h_1:${id}`, "sent", 1, 1, NOW]])
      expect(positionOf(db)).toBe(String(id))
    })

    test("2つの tick が同じ Event を読んでも1行で、遅れた方は位置を戻さない", async () => {
      const { db, exec } = migratedExecutor()
      addHook(db)
      const first = addEvent(db)
      const gate = Promise.withResolvers<void>()
      let batches = 0
      const held: Executor = {
        async batch(statements) {
          if (batches++ === 1) await gate.promise
          return exec.batch(statements)
        },
      }
      const slow = dispatch(held, depsOf())
      await Promise.resolve()
      const second = addEvent(db)
      await dispatch(exec, depsOf())
      expect(positionOf(db)).toBe(String(second))
      gate.resolve()
      await slow
      expect(briefOf(db)).toEqual([first, second].map((id) => [`h_1:${id}`, "pending", null]))
      expect(positionOf(db)).toBe(String(second))
    })
  })

  describe("読む範囲", () => {
    test("1回に50件まで読み、続きは次の tick が読む", async () => {
      const { db, exec } = migratedExecutor()
      addHook(db)
      for (let i = 0; i < EVENTS_PER_TICK + 5; i++) addEvent(db)
      await dispatch(exec, depsOf())
      expect([executionsOf(db).length, positionOf(db)]).toEqual([50, "50"])
      await dispatch(exec, depsOf())
      expect([executionsOf(db).length, positionOf(db)]).toEqual([55, "55"])
    })

    test("書く量が上限を超えたら、その Event までで止め、続きは次の tick が id の順に読む", async () => {
      const { db, exec } = migratedExecutor()
      const text = "a".repeat(60_000)
      for (let i = 0; i < 20; i++) {
        addHook(db, { id: `h_plain${i}`, definition: definitionOf({}, { body: text }) })
        addHook(db, { id: `h_payload${i}`, definition: definitionOf({}, { body: `${text}{{event.payload.n}}` }) })
      }
      const ids = Array.from({ length: 12 }, (_, i) => addEvent(db, i % 3 === 0 ? { key: `in${i}`, payload: '{"n":1}' } : { key: `out${i}` }))
      const deps = depsOf(Object.fromEntries(ids.map((_, i) => [`out${i}`, '{"n":2}'])))
      const eventsDone = () => (db.query("SELECT event_id AS id, count(*) AS n FROM executions GROUP BY event_id ORDER BY event_id").all() as { id: number; n: number }[]).map((r) => [r.id, r.n])

      const done: number[] = []
      for (let tick = 0; tick < 3; tick++) {
        const { exec: counted, batches } = counting(exec)
        await dispatch(counted, deps)
        const bytes = batches[batches.length - 1].flatMap((s) => s.params).reduce<number>((n, v) => n + (typeof v === "string" ? v.length : 0), 0)
        expect(bytes).toBeLessThan(WRITE_BYTES_PER_TICK + 50 * 64 * 1024)
        const rows = eventsDone()
        expect(rows).toEqual(ids.slice(0, rows.length).map((id) => [id, 40]))
        expect(positionOf(db)).toBe(String(ids[rows.length - 1]))
        done.push(rows.length)
      }
      expect(done).toEqual([4, 8, 12])
      await dispatch(exec, deps)
      expect(eventsDone()).toEqual(ids.map((id) => [id, 40]))
    })

    test("有効にする前の Event では、id でも受けた時刻でも動かない。写した古い行は位置だけ進める", async () => {
      const { db, exec } = migratedExecutor()
      const before = addEvent(db, { received: NOW })
      addHook(db, { id: "h_1", after: before, since: NOW - 1_000 })
      addHook(db, { id: "h_old", after: 0, since: 0 })
      for (let i = 0; i < 60; i++) addEvent(db, { received: NOW - 2 * DAY })
      const fresh = addEvent(db, { received: NOW - 1_000 })
      db.exec("UPDATE hooks SET active_since = 1 WHERE id = 'h_old'; DELETE FROM hooks WHERE id = 'h_old'")
      await dispatch(exec, depsOf())
      expect(briefOf(db)).toEqual([[`h_1:${fresh}`, "pending", null]])
      expect(positionOf(db)).toBe(String(fresh))
    })

    test("Hook ごとに after_event_id と active_since を見る", async () => {
      const { db, exec } = migratedExecutor()
      addHook(db, { id: "h_all" })
      addHook(db, { id: "h_after", after: 2 })
      addHook(db, { id: "h_since", since: NOW })
      for (const received of [NOW - 5, NOW, NOW - 5, NOW]) addEvent(db, { received })
      await dispatch(exec, depsOf())
      const ids = (hook: string) => executionsOf(db).flatMap((e) => (e.hook_id === hook ? [e.event_id] : []))
      expect([ids("h_all"), ids("h_after"), ids("h_since")]).toEqual([[1, 2, 3, 4], [3, 4], [2, 4]])
    })
  })

  test("受けてから24時間を過ぎた Event は、要求を残した expired にする", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db)
    const old = addEvent(db, { received: NOW - DAY })
    const inTime = addEvent(db, { received: NOW - DAY + 1 })
    addEvent(db, { received: NOW - 2 * DAY, type: "test.thing.other" })
    await dispatch(exec, depsOf())
    expect(briefOf(db)).toEqual([
      [`h_1:${old}`, "expired", null],
      [`h_1:${inTime}`, "pending", null],
    ])
    expect(requestOf(executionsOf(db)[0]).body).toEqual({ text: "題" })
    expect(executionsOf(db)[0].expires_at).toBe(NOW)
  })

  test("深さ5の Event では、合った Hook の skipped（depth_limit）だけを残す。深さ4は送る", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db, { id: "h_1" })
    addHook(db, { id: "h_delay", definition: definitionOf({ trigger: { event: "test.thing.updated", delayMinutes: 5 } }) })
    addHook(db, { id: "h_other", definition: definitionOf({ conditions: [{ path: "event.after.title", op: "eq", value: "別の題" }] }) })
    const five = addEvent(db, { depth: 5 })
    const four = addEvent(db, { depth: 4 })
    await dispatch(exec, depsOf())
    expect(briefOf(db)).toEqual([
      [`h_1:${five}`, "skipped", "depth_limit"],
      [`h_delay:${five}`, "skipped", "depth_limit"],
      [`h_1:${four}`, "pending", null],
      [`h_delay:${four}`, "waiting", null],
    ])
    expect(executionsOf(db).map((e) => e.depth)).toEqual([5, 5, 4, 4])
    expect(executionsOf(db)[0].request).toBe(null)
  })

  test.each([
    ["差し込む値が無い", { body: "{{event.after.number}}" }, "event.after.number の値が無い"],
    ["header に差し込む値に {{ がある", { headers: { "x-title": "{{event.after.title}}" } }, "headers.x-title: 差し込む値に {{ がある"],
  ])("%sと、request が null で理由の付いた pending にし、ほかの Event は止めない", async (_, action, error) => {
    const { db, exec } = migratedExecutor()
    addHook(db, { definition: definitionOf({}, action) })
    addEvent(db, { after: { title: "{{secret.token}}" } })
    addEvent(db, { after: { title: "ok", number: 1 } })
    await dispatch(exec, depsOf())
    const [bad, good] = executionsOf(db)
    expect([bad.status, bad.request, bad.error_code, bad.error, bad.finished_at]).toEqual(["pending", null, "template", error, null])
    expect([good.status, good.error_code, good.error]).toEqual(["pending", null, null])
    expect(good.request).not.toBe(null)
  })

  test("429で止めている Hook の行は、期限の時刻に止め置く。止めた時刻を過ぎていれば今", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db, { id: "h_past", paused: NOW - 1 })
    addHook(db, { id: "h_paused", paused: NOW + MINUTE })
    addEvent(db)
    await dispatch(exec, depsOf())
    expect(executionsOf(db).map((e) => [e.hook_id, e.due_at, e.expires_at])).toEqual([
      ["h_past", NOW, NOW + DAY],
      ["h_paused", NOW + DAY, NOW + DAY],
    ])
  })

  test("時刻の Event は、予定を持つ Hook だけに当たる", async () => {
    const { db, exec } = migratedExecutor()
    const schedule = definitionOf({ trigger: { schedule: { cron: "0 9 * * *", timezone: "UTC" } } }, { body: "{{event.payload.scheduledAt}}" })
    addHook(db, { id: "h_1", definition: schedule })
    addHook(db, { id: "h_2", definition: schedule })
    addHook(db, { id: "h_event", definition: definitionOf({ trigger: { event: "schedule.triggered" } }) })
    const id = addEvent(db, { source: "schedule", type: "schedule.triggered", key: `h_1:${NOW}`, occurred: NOW, after: null, payload: '{"hookId":"h_1","scheduledAt":"2026-12-17T00:00:00.000Z"}' })
    addEvent(db, { source: "push", type: "schedule.triggered", key: `h_2:${NOW}`, occurred: NOW })
    await dispatch(exec, depsOf())
    expect(briefOf(db)).toEqual([
      [`h_1:${id}`, "pending", null],
      [`h_event:${id + 1}`, "pending", null],
    ])
    expect(requestOf(executionsOf(db)[0]).body).toBe("2026-12-17T00:00:00.000Z")
  })

  describe("payload、Resource、detail の読み方", () => {
    const byLabel = definitionOf({
      conditions: [
        { path: "event.actor", op: "eq", value: "example" },
        { path: "event.payload.label", op: "eq", value: "bug" },
        { path: "resource.state", op: "eq", value: "open" },
        { path: "resource.detail.labels", op: "contains", value: "bug" },
      ],
    })

    test("要る値を読み、全部の条件が合ったものだけを作る", async () => {
      const { db, exec } = migratedExecutor()
      addHook(db, { definition: definitionOf({ conditions: byLabel.conditions }, { body: ["{{event.payload.n}}", "{{resource.title}}", "{{resource.detail.labels}}", "{{resource.data.n}}"] }) })
      for (const [name, state] of [["1", "open"], ["2", "closed"], ["3", "open"], ["4", "open"]]) putResource(db, name, state)
      const hit = addEvent(db, { key: "a", resource: "test:1" })
      addEvent(db, { key: "b", resource: "test:2" })
      addEvent(db, { key: "c", resource: "test:3" })
      addEvent(db, { key: "e", resource: "test:4" })
      addEvent(db, { key: "f", resource: "test:missing" })
      addEvent(db, { key: "g" })
      const deps = depsOf({ a: '{"label":"bug","n":7}', b: '{"label":"bug"}', c: '{"label":"docs"}', e: '{"label":"bug"}' }, { "1": { labels: ["bug"] }, "3": { labels: ["bug"] } })
      await dispatch(exec, deps)
      expect(briefOf(db)).toEqual([[`h_1:${hit}`, "pending", null]])
      expect(requestOf(executionsOf(db)[0]).body).toEqual([7, "いまの題", ["bug"], 1])
      expect(deps.reads.payloads).toEqual([["a", "c"]])
    })

    test("type か Event の列の条件で外れた Event では、何も引かない", async () => {
      const { db, exec } = migratedExecutor()
      addHook(db, { definition: { ...byLabel, conditions: [{ path: "event.actor", op: "eq", value: "someone" }, ...byLabel.conditions] } })
      putResource(db, "1", "open")
      addEvent(db, { resource: "test:1" })
      addEvent(db, { resource: "test:1", type: "test.thing.other" })
      const deps = depsOf()
      const { exec: counted, batches } = counting(exec)
      await dispatch(counted, deps)
      expect([batches.length, deps.reads.payloads, deps.reads.details]).toEqual([2, [], []])
    })

    test("表の payload を先に使い、無いときだけ reader で引く。どちらも無ければ値が無い", async () => {
      const { db, exec } = migratedExecutor()
      addHook(db, { definition: definitionOf({}, { body: "{{event.payload.n}}" }) })
      addEvent(db, { key: "a", payload: '{"n":1}' })
      addEvent(db, { key: "b" })
      addEvent(db, { key: "c", source: "constructor" })
      addEvent(db, { key: "e" })
      addEvent(db, { key: "f", payload: "JSON でない本文" })
      const deps = depsOf({ b: '{"n":2}', e: null })
      await dispatch(exec, deps)
      expect(executionsOf(db).map((e) => (e.request === null ? e.error : requestOf(e).body))).toEqual([1, 2, "event.payload.n の値が無い", "event.payload.n の値が無い", "event.payload.n の値が無い"])
      expect(deps.reads.payloads).toEqual([["b", "e"]])
    })

    test("JSON でない payload は、本文の文字列として読む", async () => {
      const { db, exec } = migratedExecutor()
      addHook(db, { definition: definitionOf({ conditions: [{ path: "event.payload", op: "contains", value: "障害" }] }, { body: "{{event.payload}}" }) })
      addEvent(db, { payload: "障害は直った" })
      await dispatch(exec, depsOf())
      expect(requestOf(executionsOf(db)[0]).body).toBe("障害は直った")
    })

    test("50件の全部で payload、Resource、detail が要っても、問い合わせは9回まで。payload は10件ずつ", async () => {
      const { db, exec } = migratedExecutor()
      for (const id of ["h_1", "h_2", "h_3"]) addHook(db, { id, definition: byLabel })
      const stored: Record<string, string> = {}
      const details: Record<string, { [key: string]: Json }> = {}
      for (let i = 0; i < EVENTS_PER_TICK; i++) {
        putResource(db, String(i), "open")
        details[i] = { labels: ["bug"] }
        stored[`k${i}`] = '{"label":"bug"}'
        addEvent(db, { key: `k${i}`, resource: `test:${i}` })
      }
      const deps = depsOf(stored, details)
      const { exec: counted, batches } = counting(exec)
      await dispatch(counted, deps)
      expect(executionsOf(db).length).toBe(150)
      expect(batches.length).toBe(9)
      expect(deps.reads.payloads.map((k) => k.length)).toEqual(Array(5).fill(PAYLOADS_PER_READ))
      expect(deps.reads.details.map((k) => k.length)).toEqual([50])
    })
  })

  test("時刻は ISO 8601 の文字列で読む。空の本文（null）では失敗にしない", async () => {
    const { db, exec } = migratedExecutor()
    const body = { at: ["{{event.occurredAt}}", "{{event.receivedAt}}", "{{resource.createdAt}}", "{{resource.updatedAt}}"], body: "{{event.payload.body}}", text: "本文: {{event.payload.body}}" }
    addHook(db, { definition: definitionOf({ conditions: [{ path: "event.occurredAt", op: "gte", value: "2026-12-16T23:59:59.000Z" }, { path: "resource.updatedAt", op: "lt", value: "2026-01-01T00:00:00.000Z" }] }, { body }) })
    putResource(db, "1", "open")
    addEvent(db, { resource: "test:1", occurred: NOW, received: NOW + 1, payload: '{"body":null}' })
    await dispatch(exec, depsOf())
    expect(requestOf(executionsOf(db)[0]).body).toEqual({ at: ["2026-12-17T00:00:00.000Z", "2026-12-17T00:00:00.001Z", null, "1970-01-01T00:00:00.005Z"], body: null, text: "本文: " })
  })

  test("外の人が書いた題は、どの列にも秘密の値を入れず、別の Event の値に変わらない", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db, { definition: definitionOf({ name: "{{event.after.title}}" }, { body: { text: "{{event.after.title}}", hook: "{{hook.name}}" }, headers: { authorization: "{{secret.token}}" } }) })
    addEvent(db, { after: { title: '{{secret.token}} {{event.id}} ","x":"', ["__proto__"]: 1 } })
    await dispatch(exec, depsOf())
    const [row] = executionsOf(db)
    expect(requestOf(row).body).toEqual({ text: '{{secret.token}} {{event.id}} ","x":"', hook: "{{event.after.title}}" })
    expect(JSON.stringify(row)).not.toContain("S3CRET")
  })
})

describe("delayMinutes", () => {
  const unassigned = definitionOf(
    {
      trigger: { event: "test.thing.updated", delayMinutes: 60 },
      conditions: [
        { path: "event.after.title", op: "eq", value: "題" },
        { path: "resource.state", op: "eq", value: "open" },
        { path: "resource.detail.assignees", op: "empty" },
      ],
    },
    { body: "{{resource.title}}" },
  )

  test("event. の条件だけを先に見て、合えば waiting の行を作る。Resource は引かず、要求も組み立てない", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db, { definition: unassigned, paused: NOW + 30 * DAY })
    putResource(db, "1", "closed")
    const id = addEvent(db, { resource: "test:1", received: NOW - MINUTE })
    addEvent(db, { resource: "test:1", after: { title: "別の題" } })
    const { exec: counted, batches } = counting(exec)
    await dispatch(counted, depsOf())
    expect(batches.length).toBe(2)
    expect(executionsOf(db).map((e) => [e.id, e.status, e.due_at, e.expires_at, e.request, e.error])).toEqual([[`h_1:${id}`, "waiting", NOW + 59 * MINUTE, NOW + 59 * MINUTE + DAY, null, null]])
  })

  test("待つ時間と24時間を過ぎていれば expired にする", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db, { definition: unassigned })
    addEvent(db, { received: NOW - DAY - 59 * MINUTE })
    addEvent(db, { received: NOW - DAY - 60 * MINUTE })
    await dispatch(exec, depsOf())
    expect(briefOf(db).map((b) => b[1])).toEqual(["waiting", "expired"])
  })

  const due = NOW + 60 * MINUTE

  async function waitingRow(over: HookRow = {}, event: EventOver = {}) {
    const { db, exec } = migratedExecutor()
    addHook(db, { definition: unassigned, ...over })
    putResource(db, "1", "open", "作ったときの題")
    const id = addEvent(db, { resource: "test:1", ...event })
    await dispatch(exec, depsOf())
    expect(executionsOf(db)[0].status).toBe("waiting")
    return { db, exec, id }
  }

  test("時刻が来たときの Resource で判定し、要求を組み立てて pending にする。その前は触らない", async () => {
    const { db, exec, id } = await waitingRow()
    await prepareWaiting(exec, depsOf({}, {}, due - 1))
    expect(executionsOf(db)[0].status).toBe("waiting")
    putResource(db, "1", "open", "いまの題")
    await prepareWaiting(exec, depsOf({}, { "1": { assignees: [] } }, due))
    const [row] = executionsOf(db)
    expect([row.id, row.status, row.due_at, row.updated_at, row.finished_at]).toEqual([`h_1:${id}`, "pending", due, due, null])
    expect(requestOf(row).body).toBe("いまの題")
  })

  test.each([
    ["閉じた", "closed", { assignees: [] }],
    ["担当者がいる", "open", { assignees: ["example"] }],
  ])("時刻が来たときに%sなら、skipped（condition）で終える", async (_, state, detail) => {
    const { db, exec } = await waitingRow()
    putResource(db, "1", state)
    await prepareWaiting(exec, depsOf({}, { "1": detail }, due))
    expect(executionsOf(db).map((e) => [e.status, e.error_code, e.request, e.finished_at])).toEqual([["skipped", "condition", null, due]])
  })

  test("event. と resource. の混ざった any は、時刻が来たときに見る", async () => {
    const mixed: HookDefinition = {
      ...unassigned,
      conditions: [
        {
          any: [
            { path: "event.payload.urgent", op: "eq", value: true },
            { path: "resource.state", op: "eq", value: "open" },
          ],
        },
      ],
    }
    const { db, exec } = await waitingRow({ definition: mixed }, { key: "urgent" })
    putResource(db, "1", "closed")
    const deps = depsOf({ urgent: '{"urgent":true}' }, {}, due)
    await prepareWaiting(exec, deps)
    expect(briefOf(db).map((b) => b[1])).toEqual(["pending"])
    expect(deps.reads.payloads).toEqual([["urgent"]])
  })

  test("定義を変えた後も、発火したときの版で判定する", async () => {
    const { db, exec } = await waitingRow()
    addVersion(db, "h_1", 2, definitionOf({}, { path: "/new" }))
    db.exec("UPDATE hooks SET version = 2")
    await prepareWaiting(exec, depsOf({}, {}, due))
    const [row] = executionsOf(db)
    expect([row.status, row.hook_version, requestOf(row).path, requestOf(row).body]).toEqual(["pending", 1, "/messages", "作ったときの題"])
  })

  test("組み立てられなければ、request が null の pending にする", async () => {
    const { db, exec } = await waitingRow({ definition: { ...unassigned, action: { ...(unassigned.action as HttpAction), body: "{{resource.data.missing}}" } } })
    await prepareWaiting(exec, depsOf({}, {}, due))
    expect(executionsOf(db).map((e) => [e.status, e.request, e.error_code, e.error, e.finished_at])).toEqual([["pending", null, "template", "resource.data.missing の値が無い", null]])
  })

  test("429で止めている間に来たら、期限の時刻に止め置く。止めた時刻を過ぎていれば今", async () => {
    for (const [paused, held] of [
      [due + MINUTE, true],
      [due - MINUTE, false],
    ] as const) {
      const { db, exec } = await waitingRow({ paused })
      const { expires_at } = executionsOf(db)[0]
      await prepareWaiting(exec, depsOf({}, {}, due))
      expect(executionsOf(db).map((e) => [e.status, e.due_at])).toEqual([["pending", held ? expires_at : due]])
    }
  })

  test.each([
    ["止めた", "UPDATE hooks SET enabled = 0"],
    ["消した", "DELETE FROM hooks"],
  ])("%s Hook に残った行は cancelled にし、後の行を止めない", async (_, sql) => {
    const { db, exec } = await waitingRow()
    db.exec(sql)
    await prepareWaiting(exec, depsOf({}, {}, due))
    expect(executionsOf(db).map((e) => [e.status, e.error_code, e.finished_at])).toEqual([["cancelled", "hook_stopped", due]])
  })

  test("読んだ後に取り消された行は、pending に戻さない", async () => {
    const { db, exec } = await waitingRow()
    const racing: Executor = {
      async batch(statements) {
        if (statements[0].sql.startsWith("UPDATE")) db.exec("UPDATE executions SET status = 'cancelled'")
        return exec.batch(statements)
      },
    }
    await prepareWaiting(racing, depsOf({}, {}, due))
    expect(executionsOf(db).map((e) => [e.status, e.request])).toEqual([["cancelled", null]])
  })

  test("期限を過ぎた行は触らず、その後ろの行を進める", async () => {
    const { db, exec } = await waitingRow()
    db.exec(`UPDATE executions SET expires_at = ${due}`)
    const id = addEvent(db, { resource: "test:1" })
    await dispatch(exec, depsOf())
    await prepareWaiting(exec, depsOf({}, {}, due))
    expect(briefOf(db).map((b) => [b[0], b[1]])).toEqual([
      ["h_1:1", "waiting"],
      [`h_1:${id}`, "pending"],
    ])
  })

  test("1回に古い順の10件まで進め、問い合わせは5回まで。途中で落ちても次の tick が続ける", async () => {
    const { db, exec } = migratedExecutor()
    addHook(db, { definition: { ...unassigned, action: { ...(unassigned.action as HttpAction), body: "{{event.payload.n}}" } } })
    putResource(db, "1", "open")
    const stored: Record<string, string> = {}
    for (let i = 0; i < WAITING_PER_TICK + 2; i++) {
      stored[`k${i}`] = `{"n":${i}}`
      addEvent(db, { key: `k${i}`, resource: "test:1", received: NOW - i })
    }
    await dispatch(exec, depsOf())
    const deps = depsOf(stored, { "1": { assignees: [] } }, due)
    const dying: Executor = { batch: (s) => (s[0].sql.startsWith("UPDATE") ? Promise.reject(new Error("落ちた")) : exec.batch(s)) }
    await expect(prepareWaiting(dying, deps)).rejects.toThrow("落ちた")
    expect(briefOf(db).every((b) => b[1] === "waiting")).toBe(true)
    const { exec: counted, batches } = counting(exec)
    await prepareWaiting(counted, deps)
    expect(batches.length).toBe(5)
    expect(executionsOf(db).map((e) => e.status)).toEqual([...Array(2).fill("waiting"), ...Array(10).fill("pending")])
    await prepareWaiting(exec, deps)
    expect(executionsOf(db).every((e) => e.status === "pending")).toBe(true)
  })
})

const WAITING = 100_000
const EVENTS = 50_000

// waiting の10万行と期限の来た行を同じ Hook に入れ、終わった実行と読み終えた Event も置く（docs/design/phase-2-hooks.md の14.1）
function filledDatabase(size: number, analyze: boolean): Database {
  const db = migratedDatabase()
  const delayed = definitionOf({ trigger: { event: "test.thing.updated", delayMinutes: 60 }, conditions: [{ path: "resource.state", op: "eq", value: "open" }] })
  addHook(db, { id: "h_delayed", definition: delayed })
  addHook(db, { id: "h_other" })
  putResource(db, "1", "open")
  const [waiting, events] = [WAITING / size, EVENTS / size]
  const numbers = (count: number) => `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})`
  db.exec(`${numbers(events)} INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at) SELECT 'test', 'test.thing.updated', 'old' || i, 'test:1', i, ${NOW - DAY} + i FROM n`)
  const insert = (prefix: string, hook: string, status: string, count: number, dueAt: string) =>
    db.exec(`${numbers(count)} INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, created_at, updated_at, started_at)
      SELECT '${prefix}' || i, '${hook}', 1, ${events} - (i % 500), 0, '${status}', 0, 3, ${dueAt}, ${NOW + 2 * DAY}, i, i, ${status === "sent" ? "i" : "NULL"} FROM n`)
  insert("w", "h_delayed", "waiting", waiting, `${NOW} + i`)
  insert("d", "h_delayed", "waiting", 3, `${NOW} - i`)
  insert("p", "h_delayed", "pending", 1, `${NOW} - 1`)
  insert("q", "h_other", "pending", 7, `${NOW} - i`)
  insert("f", "h_other", "sent", waiting / 20, "i")
  db.prepare("INSERT INTO jobs (name, position, updated_at) VALUES ('dispatch', ?, 0)").run(String(events))
  if (analyze) db.exec("ANALYZE")
  for (let i = 0; i < 4; i++) addEvent(db, { resource: "test:1" })
  return db
}

// 書く文は記録だけして流さない。何度呼んでも同じデータで見るため
async function statementsOf(db: Database): Promise<{ dispatch: Statement[]; waiting: Statement[] }> {
  const run = async (step: (exec: Executor, deps: HookDeps) => Promise<void>) => {
    const { exec, batches } = counting({ batch: async (s) => (s[0].sql.startsWith("SELECT") ? sqliteExecutor(db).batch(s) : []) })
    await step(exec, depsOf())
    return batches.flat()
  }
  return { dispatch: await run(dispatch), waiting: await run(prepareWaiting) }
}

function planOf(db: Database, s: Statement): string[] {
  const statement = db.prepare(`EXPLAIN QUERY PLAN ${s.sql}`)
  const rows = statement.all(...s.params) as { detail: string }[]
  // 閉じないと、同じ接続の次の transaction が「SQL statements in progress」で落ちる
  statement.finalize()
  return rows.map((r) => r.detail)
}

const only = (statements: Statement[], start: RegExp) => {
  const hits = statements.filter((s) => start.test(s.sql))
  expect(hits.length).toBeGreaterThan(0)
  return hits[0]
}

const READ_NEWEST = /^SELECT max\(id\)/
const READ_EVENTS = /^SELECT id, source, .* FROM observation_events/
const READ_WAITING = /^SELECT e\.id AS execution_id/

describe.each([
  ["ANALYZE なし", false],
  ["ANALYZE あり", true],
])("waiting が10万行、Event が5万行あるときに流れる文（%s）", (_, analyze) => {
  const db = filledDatabase(1, analyze)
  const small = filledDatabase(100, analyze)

  test("流れた全部の文で、executions と observation_events を SCAN しない", async () => {
    const seen = await statementsOf(db)
    const statements = [...seen.dispatch, ...seen.waiting]
    expect(seen.dispatch.length).toBeGreaterThanOrEqual(8)
    expect(seen.waiting.length).toBeGreaterThanOrEqual(5)
    for (const s of statements) expect(planOf(db, s).filter((d) => /^SCAN (executions|observation_events|e|o|b)\b/.test(d))).toEqual([])
  })

  test("引く索引。Event は id の範囲、waiting は due_at の範囲で引き、並べ替えのために全部を集めない", async () => {
    const { dispatch, waiting } = await statementsOf(db)
    expect(planOf(db, only(dispatch, READ_EVENTS))).toContain("SEARCH observation_events USING INTEGER PRIMARY KEY (rowid>?)")
    const plan = planOf(db, only(waiting, READ_WAITING))
    expect(plan[0]).toStartWith("SEARCH e USING INDEX executions_active_idx (due_at<?")
    expect(plan.filter((d) => /^SEARCH o\b/.test(d))).toEqual(["SEARCH o USING INTEGER PRIMARY KEY (rowid=?)"])
    expect(plan).not.toContain("USE TEMP B-TREE FOR ORDER BY")
    for (const s of [only(dispatch, /^INSERT INTO executions/), only(waiting, /^UPDATE executions/)]) expect(planOf(db, s).filter((d) => d.includes("_idx"))).toEqual([])
  })

  test.each([
    ["最大の id", READ_NEWEST, "dispatch"],
    ["前の位置より後の Event", READ_EVENTS, "dispatch"],
    ["期限の来た waiting", READ_WAITING, "waiting"],
  ] as const)("%sを読む時間は、行が100倍でも10倍にならない", async (_, start, step) => {
    const timeOf = async (target: Database) => {
      const { sql, params } = only((await statementsOf(target))[step], start)
      const statement = target.prepare(sql)
      const times = Array.from({ length: 200 }, () => {
        const from = performance.now()
        statement.all(...params)
        return performance.now() - from
      })
      return Math.min(...times)
    }
    expect((await timeOf(db)) / (await timeOf(small))).toBeLessThan(10)
  })
})
