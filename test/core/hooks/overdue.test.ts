import type { Database } from "bun:sqlite"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { dispatch, EVENTS_PER_TICK } from "../../../src/core/hooks/dispatch"
import { createHook, deleteHook, readHooks, updateHook } from "../../../src/core/hooks/store"
import type { HookDefinition, HookDeps, HttpAction } from "../../../src/core/hooks/types"
import type { Executor, Statement } from "../../../src/core/types"
import type { HookEnv } from "../../../src/server/hook-env"
import { tick } from "../../../src/server/tick"
import { showAll } from "../../helpers/boundaries"
import { migratedExecutor, sqliteD1 } from "../../helpers/sqlite"

const NOW = Date.parse("2026-12-17T00:00:00Z")
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const TRACK = { id: "id", path: "/runs/{{run.id}}", state: "state", states: { succeeded: ["done"], failed: ["failed"] } }

const definitionOf = (name: string, event = "test.asked", over: Partial<HttpAction> = {}): HookDefinition => ({
  name,
  trigger: { event },
  conditions: [],
  action: { type: "http", target: "notify", method: "POST", path: "/work", body: { text: "頼む" }, ...over },
})
const TELL = definitionOf("知らせる", "execution.expired", {
  path: "/tell",
  body: { hook: "{{event.after.hookName}}", execution: "{{event.after.executionId}}", status: "{{event.after.status}}", count: "{{event.after.count}}" },
})

const spies: { mockRestore: () => void }[] = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

type Row = Record<string, unknown>

/** Hook を作った25時間後に、その間の Event をまとめて読む */
function world() {
  const { db, exec } = migratedExecutor()
  const clock = { t: NOW }
  const told: Row[] = []
  const deps: HookDeps = {
    targets: { notify: { origin: "https://notify.example.com" } },
    secrets: {},
    readers: {},
    boundaries: showAll(["test", "execution"]),
    fetch: async () => new Response("ok"),
    now: () => clock.t,
    log: () => {},
  }
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit) => {
      if (url.endsWith("/tell")) told.push(JSON.parse(init.body as string) as Row)
      return new Response("ok")
    }) as unknown as typeof fetch),
    spyOn(Date, "now").mockImplementation(() => clock.t),
    spyOn(console, "error").mockImplementation(() => {}),
  )
  const env = { DB: sqliteD1(db).binding, HOOK_TARGETS: '{"notify":{"origin":"https://notify.example.com"}}', HOOK_SECRETS: "{}" } as HookEnv
  const all = (sql: string) => db.query(sql).all() as Row[]
  return {
    db,
    exec,
    deps,
    clock,
    told,
    all,
    hook: async (definition: HookDefinition) => {
      const created = await createHook(exec, { definition, enabled: true, createdBy: null }, NOW)
      if (!created.ok) throw new Error(created.error)
      return created.hook.id
    },
    dispatch: async (over: Executor = exec) => {
      await dispatch(over, deps)
      clock.t += MINUTE
    },
    ticks: async (count: number) => {
      for (let i = 0; i < count; i++) {
        await tick(env, clock.t)
        clock.t += MINUTE
      }
    },
    events: () => all("SELECT type, resource_id, cause_execution_id, depth, after FROM observation_events WHERE source = 'execution' ORDER BY id").map((e): Row => ({ ...e, after: JSON.parse(e.after as string) })),
    held: () => all("SELECT name, position FROM jobs WHERE name LIKE 'expired:%' ORDER BY name").map((j) => ({ name: j.name, count: JSON.parse(j.position as string).count })),
    expired: () => all("SELECT id FROM executions WHERE status = 'expired' ORDER BY event_id").map((e) => e.id),
  }
}

let keys = 0
function addEvents(db: Database, count: number, { received = NOW, depth = null, type = "test.asked" }: { received?: number; depth?: number | null; type?: string } = {}): void {
  const add = db.prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at, depth) VALUES ('test', ?, ?, ?, ?, ?, ?)")
  db.transaction(() => {
    for (let i = 0; i < count; i++) add.run(type, `k${++keys}`, `test:${keys}`, received, received, depth)
  })()
}

const countsOf = (w: Pick<ReturnType<typeof world>, "events">) => w.events().map((e) => [(e.after as Row).hookName, (e.after as Row).count])

describe("届いた時点で期限を過ぎていた Event の実行（track の無い Hook）", () => {
  test("1件なら、その実行と対象を入れた execution.expired を1つ書く", async () => {
    const w = world()
    const hookId = await w.hook(definitionOf("頼む"))
    addEvents(w.db, 1)
    w.clock.t += 25 * HOUR
    await w.dispatch()
    const [id] = w.expired()
    expect(w.events()).toEqual([
      {
        type: "execution.expired",
        resource_id: `test:${keys}`,
        cause_execution_id: id,
        depth: 1,
        after: { executionId: id, hookId, hookName: "頼む", status: "expired", runState: null, runId: null, url: null, artifactUrls: [], error: null, responseStatus: null, count: 1 },
      },
    ])
    expect(w.held()).toEqual([])
  })

  test("何回の dispatch に分かれても、続いた分を Hook ごとに1つにまとめ、最後の実行と合計の件数を入れる", async () => {
    const w = world()
    const a = await w.hook(definitionOf("a"))
    const b = await w.hook(definitionOf("b", "test.other"))
    addEvents(w.db, 70)
    addEvents(w.db, 40, { type: "test.other" })
    addEvents(w.db, 10)
    w.clock.t += 25 * HOUR
    addEvents(w.db, 3, { received: w.clock.t })
    await w.dispatch()
    expect([w.events(), w.held()]).toEqual([[], [{ name: `expired:${a}`, count: 50 }]])
    await w.dispatch()
    expect(w.events()).toEqual([])
    await w.dispatch()
    const lastOf = (hook: string) => w.all(`SELECT id FROM executions WHERE hook_id = '${hook}' AND status = 'expired' ORDER BY event_id DESC LIMIT 1`)[0].id
    expect(w.events().map((e) => [e.resource_id, e.cause_execution_id, (e.after as Row).executionId, (e.after as Row).hookName, (e.after as Row).count]).sort()).toEqual(
      [
        [null, lastOf(a), lastOf(a), "a", 80],
        [null, lastOf(b), lastOf(b), "b", 40],
      ].sort(),
    )
    expect(w.held()).toEqual([])
    expect(w.all("SELECT count(*) AS n FROM executions WHERE status = 'pending'")).toEqual([{ n: 3 }])
  })

  test.each([EVENTS_PER_TICK, 2 * EVENTS_PER_TICK])("ちょうど %i 件で終わり、次の dispatch が0件でも、溜めた分を書いて行を消す", async (count) => {
    const w = world()
    await w.hook(definitionOf("頼む"))
    addEvents(w.db, count)
    w.clock.t += 25 * HOUR
    for (let i = 0; i < count / EVENTS_PER_TICK; i++) await w.dispatch()
    expect([w.events().length, w.held().map((h) => h.count)]).toEqual([0, [count]])
    await w.dispatch()
    expect([countsOf(w), w.held()]).toEqual([[["頼む", count]], []])
    for (let i = 0; i < 3; i++) await w.dispatch()
    expect(countsOf(w)).toEqual([["頼む", count]])
  })

  test("別の時期にまた溜まれば、別の Event になる", async () => {
    const w = world()
    await w.hook(definitionOf("頼む"))
    for (const count of [3, 60]) {
      addEvents(w.db, count, { received: w.clock.t })
      w.clock.t += 25 * HOUR
      for (let i = 0; i < 3; i++) await w.dispatch()
    }
    expect(countsOf(w)).toEqual([["頼む", 3], ["頼む", 60]])
  })
})

describe("やり直し", () => {
  const failing = (exec: Executor, start: string): Executor => ({
    batch: (statements) => exec.batch(statements.map((s) => (s.sql.startsWith(start) ? { sql: "SELECT * FROM 無い表", params: [] } : s))),
  })

  test("件数を足した後、位置か Event を書く前に落ちると何も残らず、流し直しても件数と Event は1回分", async () => {
    const w = world()
    await w.hook(definitionOf("頼む"))
    addEvents(w.db, 70)
    w.clock.t += 25 * HOUR
    await expect(w.dispatch(failing(w.exec, "INSERT INTO jobs (name, position, updated_at) VALUES ('dispatch'"))).rejects.toThrow()
    expect([w.expired(), w.held(), w.events()]).toEqual([[], [], []])
    await w.dispatch()
    expect(w.held().map((h) => h.count)).toEqual([50])
    await expect(w.dispatch(failing(w.exec, "INSERT INTO observation_events"))).rejects.toThrow()
    expect([w.expired().length, w.held().map((h) => h.count), w.events()]).toEqual([50, [50], []])
    await w.dispatch()
    await w.dispatch()
    expect([countsOf(w), w.held()]).toEqual([[["頼む", 70]], []])
  })

  test.each([
    ["同じ Event だけ", 0],
    ["遅れた側が先の側より多く", 7],
  ])("2つの tick が%s読んでも、件数を二重に足さない", async (_, more) => {
    const w = world()
    await w.hook(definitionOf("頼む"))
    addEvents(w.db, 60)
    w.clock.t += 25 * HOUR
    await w.dispatch()
    const seen = Number(w.all("SELECT max(id) AS id FROM observation_events")[0].id)
    addEvents(w.db, more)
    // 先の側は、後から届いた Event をまだ読んでいない
    const batches: number[] = []
    const ahead: Executor = {
      batch: async (statements) => {
        batches.push(statements.length)
        const results = await w.exec.batch(statements)
        if (batches.length > 1) return results
        const [hooks, newest, events] = results
        return [hooks, { ...newest, rows: [{ ...newest.rows[0], m: seen }] }, { ...events, rows: events.rows.filter((e) => Number(e.id) <= seen) }]
      },
    }
    let read = false
    const behind: Executor = {
      batch: async (statements) => {
        const results = await w.exec.batch(statements)
        if (!read) {
          read = true
          await dispatch(ahead, w.deps)
        }
        return results
      },
    }
    await dispatch(behind, w.deps)
    await w.dispatch()
    expect(batches.length).toBe(2)
    expect(countsOf(w).reduce((sum, [, count]) => sum + (count as number), 0)).toBe(60 + more)
    expect([w.expired().length, w.held()]).toEqual([60 + more, []])
  })
})

describe("溜めている途中で Hook が変わる", () => {
  async function halfway() {
    const w = world()
    const id = await w.hook(definitionOf("前の名前"))
    addEvents(w.db, 70)
    w.clock.t += 25 * HOUR
    await w.ticks(1)
    expect(w.held()).toEqual([{ name: `expired:${id}`, count: 50 }])
    return { ...w, id }
  }

  test.each([
    ["ほかの Hook が動いている", true],
    ["有効な Hook が無くなる", false],
  ])("止めるか消しても、溜めた分は Event になり、行は残らない（%s）", async (_, others) => {
    for (const change of ["stop", "delete"]) {
      const w = await halfway()
      if (others) await w.hook(definitionOf("ほか", "test.nothing"))
      if (change === "delete") expect(await deleteHook(w.exec, w.id, w.clock.t)).toBe(true)
      else w.db.query("UPDATE hooks SET enabled = 0 WHERE id = ?").run(w.id)
      await w.ticks(3)
      expect([change, countsOf(w), w.held()]).toEqual([change, [["前の名前", 50]], []])
    }
  })

  test("版が変わっても、前の版の分と合わせて1つになり、最後の実行を作った版の名前を入れる", async () => {
    const w = await halfway()
    expect(await updateHook(w.exec, w.id, { version: 1, definition: definitionOf("後の名前"), createdBy: null }, w.clock.t)).toMatchObject({ ok: true })
    await w.ticks(2)
    expect([countsOf(w), w.held()]).toEqual([[["後の名前", 70]], []])
  })
})

describe("track のある Hook", () => {
  test("届いた時点で期限を過ぎていても、execution.failed が1件ずつできるだけで、execution.expired はできない", async () => {
    const w = world()
    await w.hook(definitionOf("追う", "test.asked", { track: TRACK }))
    addEvents(w.db, 3)
    w.clock.t += 25 * HOUR
    await w.ticks(4)
    expect(w.events().map((e) => [e.type, (e.after as Row).status, "count" in (e.after as Row)])).toEqual(Array(3).fill(["execution.failed", "expired", false]))
    expect(w.held()).toEqual([])
  })
})

describe("知らせる Hook", () => {
  test.each([
    [1, 1050],
    [5, 250],
    [1, 3000],
    [2, 6000],
  ])("track の無い Hook %i 個に古い Event %i 件が溜まっても、Hook ごとに1回だけ送り、既定の maxPerHour で止まらない", async (hooks, count) => {
    const w = world()
    for (let i = 0; i < hooks; i++) await w.hook(definitionOf(`h${i}`))
    const tell = await w.hook(TELL)
    addEvents(w.db, count)
    w.clock.t += 25 * HOUR
    await w.ticks(count / EVENTS_PER_TICK + 10)
    expect(countsOf(w)).toEqual(Array.from({ length: hooks }, () => [expect.any(String), count]))
    expect(w.told.map((t) => [t.hook, t.status, t.count]).sort()).toEqual(Array.from({ length: hooks }, (_, i) => [`h${i}`, "expired", count]))
    expect(w.all(`SELECT enabled, stopped_reason FROM hooks WHERE id = '${tell}'`)).toEqual([{ enabled: 1, stopped_reason: null }])
    expect(w.held()).toEqual([])
  }, 60_000)

  test("execution.expired から始まる Hook の期限が切れ続けても、深さ5で終わる。まとめた分の深さは、いちばん深い実行に1を足す", async () => {
    const w = world()
    await w.hook(TELL)
    await w.hook(definitionOf("頼む"))
    addEvents(w.db, 1, { depth: 2 })
    addEvents(w.db, 1, { depth: 0 })
    for (let i = 0; i < 8; i++) {
      w.clock.t += 25 * HOUR
      await w.dispatch()
    }
    expect(w.events().map((e) => [(e.after as Row).hookName, e.depth])).toEqual([["頼む", 3], ["知らせる", 4], ["知らせる", 5]])
    expect(w.all("SELECT status, error_code, depth FROM executions ORDER BY rowid DESC LIMIT 1")).toEqual([{ status: "skipped", error_code: "depth_limit", depth: 5 }])
    expect(w.held()).toEqual([])
  })
})

test("GET /api/hooks の jobs に、溜めている行は出ない", async () => {
  const w = world()
  await w.hook(definitionOf("頼む"))
  addEvents(w.db, 50)
  w.clock.t += 25 * HOUR
  await w.ticks(1)
  expect(w.held().length).toBe(1)
  expect((await readHooks(w.exec)).jobs.map((j) => j.name)).toEqual(["tick"])
})

test.each([
  ["ANALYZE なし", false],
  ["ANALYZE あり", true],
])("実行と Event が10万行あっても、溜める文と書く文は executions、observation_events、jobs、hook_versions を SCAN しない（%s）", async (_, analyze) => {
  const w = world()
  const hookId = await w.hook(definitionOf("頼む"))
  w.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000)
    INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at) SELECT 'test', 'test.old', 'old' || i, i, i FROM n`)
  w.db.exec(`INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, created_at, updated_at)
    SELECT 'x' || id, '${hookId}', 1, id, 0, 'expired', 0, 3, id, id, id, id FROM observation_events`)
  w.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100) INSERT INTO jobs (name, updated_at) SELECT 'poll:' || i, 0 FROM n`)
  w.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100) INSERT INTO hook_versions (hook_id, version, definition, created_at) SELECT 'h_' || (i % 10), i, '{}', 0 FROM n`)
  if (analyze) w.db.exec("ANALYZE")
  addEvents(w.db, 3)
  w.clock.t += 25 * HOUR
  const seen: Statement[] = []
  await w.dispatch({ batch: (statements) => (seen.push(...statements), w.exec.batch(statements)) })
  expect(countsOf(w)).toEqual([["頼む", 3]])
  const written = seen.filter(({ sql }) => sql.includes("expired:"))
  expect(written.length).toBe(4)
  for (const { sql, params } of written) {
    const explained = w.db.prepare(`EXPLAIN QUERY PLAN ${sql}`)
    const plan = (explained.all(...params) as { detail: string }[]).map((r) => r.detail)
    explained.finalize()
    expect([sql.slice(0, 40), plan.filter((d) => /^SCAN (executions|observation_events|jobs|e|o|v)\b/.test(d))]).toEqual([sql.slice(0, 40), []])
  }
})
