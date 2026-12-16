import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { PURGED_EVENTS_MAX, PURGED_RESOURCES_MAX } from "../src/core/retention"
import { countSql, CREDENTIAL, currentOf, main, parseArgs, purgeSql, refusal, RESERVED_SOURCE, roundsFor, SOURCE_ID, type Current, type Deps, type Options, type Run } from "../scripts/purge-source"
import { migratedDatabase } from "./helpers/sqlite"

const root = join(import.meta.dir, "..")
const T0 = Date.parse("2026-12-17T01:00:00Z")
const OLD = "old-mail"
const KEPT = "gmail"

const options = (changed: Partial<Options> = {}): Options => ({ source: OLD, credential: null, remote: false, apply: false, ...changed })
const nothing: Current = { sources: [], pushed: [] }

describe("引数", () => {
  test.each([
    [["--source", OLD], options()],
    [["--apply", "--source", OLD, "--remote"], options({ apply: true, remote: true })],
    [["--source", OLD, "--credential", "freee:old"], options({ credential: "freee:old" })],
  ])("%j を読む", (args, expected) => {
    expect(parseArgs(args)).toEqual(expected)
  })

  test.each([
    [[], "--source が無い"],
    [["--apply"], "--source が無い"],
    [["--source"], "--source の値が無い"],
    [["--source", "--apply"], "--source の値が無い"],
    [["--source", OLD, "--source", KEPT], "--source を2回書いている"],
    [["--source", OLD, "--force"], "知らない引数: --force"],
    [["--source", OLD, "x"], "知らない引数: x"],
  ])("%j を断る", (args, error) => {
    expect(parseArgs(args)).toBe(error)
  })
})

describe("断る id", () => {
  const settingsText = readFileSync(join(root, "lib/settings.ts"), "utf8")
  const constant = (name: string) => new RegExp(`\\nconst ${name} = (.+)\\n`).exec(settingsText)?.[1]

  test("写した正規表現と名前が lib/settings.ts と同じ", () => {
    expect(constant("RESERVED_SOURCE")).toBe(String(RESERVED_SOURCE))
    expect(constant("SOURCE_ID")).toBe(String(SOURCE_ID))
    expect(constant("CREDENTIAL")).toBe(String(CREDENTIAL))
    expect(constant("RETENTION_POLLER")).toBe('"retention"')
  })

  test.each(["github", "github-2", "github-acme", "schedule", "watch", "manual", "hook", "source", "execution", "intervention", "retention"])("%s は GitHub か Worker の source なので断る", (id) => {
    expect(refusal(options({ source: id }), nothing)).toContain("消さない")
  })

  test.each(["Gmail", "a", "1mail", "mail;drop", "mail'x", "x".repeat(33)])("%j は id の形でないので断る", (id) => {
    expect(refusal(options({ source: id }), nothing)).toContain("id の形")
  })

  test("いまの sources と access.eventClients にある id を断る", () => {
    const current: Current = { sources: [{ id: KEPT, kind: "gmail", credential: "default" }], pushed: ["ci"] }
    expect(refusal(options({ source: KEPT }), current)).toBe(`${KEPT} は、いまの設定の sources にある。設定から外して出し直してから流す`)
    expect(refusal(options({ source: "ci" }), current)).toBe("ci は、いまの設定の access.eventClients にある。動いている送り手の行なので消さない")
    expect(refusal(options(), current)).toBeNull()
    expect(refusal(options({ source: "github2" }), current)).toBeNull()
  })

  test("--credential は、いまの sources が使っていれば、使っている id を並べて断る", () => {
    const current: Current = {
      sources: [
        { id: "freee-main", kind: "freee", credential: "default" },
        { id: "freee-sub", kind: "freee", credential: "default" },
        { id: "slack", kind: "slack", credential: "other" },
      ],
      pushed: [],
    }
    expect(refusal(options({ credential: "freee:default" }), current)).toBe("freee:default は freee-main、freee-sub が使っている")
    expect(refusal(options({ credential: "freee:old" }), current)).toBeNull()
    expect(refusal(options({ credential: "slack:default" }), current)).toBeNull()
    for (const bad of ["freee", "freee:", "unknown:default", "freee:Default", "freee:a:b", ":default"]) expect(refusal(options({ credential: bad }), current)).toContain("<種類>:<名前>")
  })

  test("設定の vars から、既定を埋めた sources と eventClients の source を読む", () => {
    const vars = {
      SOURCES: JSON.stringify([{ id: "freee-main", kind: "freee", credential: "default", retentionDays: 90, expose: [], everyMinutes: 15, companyId: 1, lookbackDays: 180 }]),
      ACCESS_EVENT_CLIENTS: `${"0".repeat(32)}.access=ci,${"1".repeat(32)}.access=deploy`,
    }
    expect(currentOf(vars)).toEqual({ sources: [{ id: "freee-main", kind: "freee", credential: "default" }], pushed: ["ci", "deploy"] })
    expect(currentOf({})).toEqual(nothing)
  })
})

type Row = Record<string, unknown>

function sqliteRun(db: Database): Run {
  return async (sql) => {
    const before = (db.query("SELECT total_changes() AS n").get() as { n: number }).n
    const rows = db.query(sql).all() as Row[]
    return { rows, changes: (db.query("SELECT total_changes() AS n").get() as { n: number }).n - before }
  }
}

/** 消す source と残す source に、Event、Resource、関連、jobs、source_credentials を入れる。Resource の観測の時刻は全部同じにし、並びの揺れで関連が残らないことを見る */
function seeded(events: number, resources: number) {
  const db = migratedDatabase()
  const insertEvent = db.prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at) VALUES (?, 'x.changed', ?, NULL, ?, ?)")
  const insertResource = db.prepare("INSERT INTO resources (id, source, type, external_id, state, data, updated_at, observed_at) VALUES (?, ?, 'thing', ?, NULL, '{}', ?, ?)")
  const insertRelation = db.prepare("INSERT INTO resource_relations (from_id, origin, to_id, type) VALUES (?, 'x.refs', ?, 'refs')")
  for (const source of [OLD, KEPT]) {
    for (let i = 0; i < events; i++) insertEvent.run(source, `${source}/${i}`, T0 + i, T0 + i)
    for (let i = 0; i < resources; i++) insertResource.run(`${source}:r${i}`, source, `r${i}`, T0, T0)
    // 先頭の1件と、LIMIT の外になる最後の1件から関連を出す。ほかの source の Resource への関連も、ほかの source から来る関連も入れる
    for (const i of new Set([0, resources - 1])) insertRelation.run(`${source}:r${i}`, `${source}:r1`)
    insertRelation.run(`${source}:r0`, `${source === OLD ? KEPT : OLD}:r0`)
  }
  db.exec(`INSERT INTO jobs (name, position, updated_at) VALUES ('poll:${OLD}', '{}', ${T0}), ('poll:${KEPT}', '{}', ${T0})`)
  db.exec(`INSERT INTO source_credentials (name, version, secret_fingerprint, ciphertext, iv, updated_at) VALUES ('freee:old', 1, 'f', 'c', 'i', ${T0}), ('freee:default', 1, 'f', 'c', 'i', ${T0})`)
  const counts = (source: string) => ({
    events: (db.query("SELECT count(*) AS n FROM observation_events WHERE source = ?").get(source) as { n: number }).n,
    resources: (db.query("SELECT count(*) AS n FROM resources WHERE source = ?").get(source) as { n: number }).n,
    relations: (db.query("SELECT count(*) AS n FROM resource_relations WHERE from_id LIKE ?").get(`${source}:%`) as { n: number }).n,
    jobs: (db.query("SELECT count(*) AS n FROM jobs WHERE name = ?").get(`poll:${source}`) as { n: number }).n,
  })
  const credentials = () => (db.query("SELECT name FROM source_credentials ORDER BY name").all() as { name: string }[]).map((r) => r.name)
  return { db, counts, credentials }
}

function deps(run: Run, vars: Record<string, string> = {}) {
  const log = { out: [] as string[], err: [] as string[], statements: [] as string[] }
  const d: Deps = {
    readVars: () => vars,
    runFor: () => async (sql) => {
      log.statements.push(sql)
      return run(sql)
    },
    out: (line) => log.out.push(line),
    err: (line) => log.err.push(line),
  }
  return { deps: d, log }
}

describe("数えると消す", () => {
  test("--apply が無ければ、1文で数えるだけで何も消さない", async () => {
    const t = seeded(5, 3)
    const { deps: d, log } = deps(sqliteRun(t.db))
    expect(await main(["--source", OLD, "--credential", "freee:old"], d)).toBe(0)
    expect(log.statements).toHaveLength(1)
    expect(log.out).toEqual([`手元の D1 の ${OLD}: Event 5、Resource 3、関連 3、jobs 1、source_credentials 1`, "--apply が無いので消していない"])
    expect(t.counts(OLD)).toEqual({ events: 5, resources: 3, relations: 3, jobs: 1 })
  })

  test("その source の行だけを全部消す。上限を超える数でも、関連は残らず、ほかの source の行は変わらない", async () => {
    const events = PURGED_EVENTS_MAX * 2 + 50
    const resources = PURGED_RESOURCES_MAX * 2 + 1
    const t = seeded(events, resources)
    const kept = t.counts(KEPT)
    const { deps: d, log } = deps(sqliteRun(t.db))
    expect(await main(["--source", OLD, "--apply", "--credential", "freee:old"], d)).toBe(0)
    expect(t.counts(OLD)).toEqual({ events: 0, resources: 0, relations: 0, jobs: 0 })
    expect(t.counts(KEPT)).toEqual(kept)
    // ほかの source から、消した Resource を指す関連は、その source の言い分なので残す
    expect(t.db.query("SELECT count(*) AS n FROM resource_relations WHERE to_id LIKE ?").get(`${OLD}:%`)).toEqual({ n: 1 })
    expect(t.credentials()).toEqual(["freee:default"])
    expect(log.out.at(-1)).toBe("残り: Event 0、Resource 0、関連 0、jobs 0、source_credentials 0")
    const rounds = roundsFor({ events, resources, relations: 0, jobs: 0, credentials: 0 })
    // 数える1文、消す回の3文ずつ、残りを数える1文、jobs と source_credentials の2文、最後に数える1文
    expect(log.statements.length).toBeLessThanOrEqual(1 + rounds * 3 + 1 + 2 + 1)
    expect(log.err).toEqual([])
  })

  test("--credential が無ければ source_credentials に触らない", async () => {
    const t = seeded(1, 1)
    const { deps: d, log } = deps(sqliteRun(t.db))
    expect(await main(["--source", OLD, "--apply"], d)).toBe(0)
    expect(t.credentials()).toEqual(["freee:default", "freee:old"])
    expect(log.statements.some((s) => s.includes("source_credentials"))).toBe(false)
  })

  test.each([
    [["--source", "github", "--apply"], {}, 1],
    [["--source", KEPT, "--apply"], { SOURCES: JSON.stringify([{ id: KEPT, kind: "gmail", credential: "default" }]) }, 1],
    [["--source", "ci", "--apply"], { ACCESS_EVENT_CLIENTS: `${"0".repeat(32)}.access=ci` }, 1],
    [["--source", OLD, "--apply", "--credential", "freee:default"], { SOURCES: JSON.stringify([{ id: "freee-main", kind: "freee", credential: "default" }]) }, 1],
    [["--source", OLD, "--apply", "--force"], {}, 2],
  ])("%j は D1 を1回も呼ばずに断る", async (args, vars, code) => {
    const t = seeded(1, 1)
    const { deps: d, log } = deps(sqliteRun(t.db), vars)
    expect(await main(args, d)).toBe(code)
    expect(log.statements).toEqual([])
    expect(log.err.length).toBeGreaterThan(0)
    expect(t.counts(OLD).events).toBe(1)
  })

  test("設定が読めなければ、D1 を呼ばずに止める", async () => {
    const { deps: d, log } = deps(sqliteRun(migratedDatabase()))
    d.readVars = () => {
      throw new Error("observation.config.json が無い")
    }
    expect(await main(["--source", OLD, "--remote"], d)).toBe(2)
    expect(log.statements).toEqual([])
  })
})

describe("止める条件", () => {
  test("消している間も Event が書かれ続けると、数えた数から出した回数で止める", async () => {
    const t = seeded(PURGED_EVENTS_MAX + 1, 1)
    const inner = sqliteRun(t.db)
    let written = 0
    const run: Run = async (sql) => {
      const result = await inner(sql)
      if (sql.startsWith("DELETE FROM observation_events")) t.db.exec(`INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at) VALUES ('${OLD}', 'x.changed', 'late/${written++}', ${T0}, ${T0})`)
      return result
    }
    const { deps: d, log } = deps(run)
    expect(await main(["--source", OLD, "--apply"], d)).toBe(1)
    const rounds = roundsFor({ events: PURGED_EVENTS_MAX + 1, resources: 1, relations: 0, jobs: 0, credentials: 0 })
    expect(log.statements.filter((s) => s.startsWith("DELETE FROM observation_events"))).toHaveLength(rounds)
    expect(log.err).toEqual([expect.stringContaining(`${rounds} 回流しても0件の回にならない`)])
    expect(t.counts(OLD).jobs).toBe(1)
  })

  test("0件の回の後に行が残れば、jobs を消さずに理由を出して止める", async () => {
    const t = seeded(3, 2)
    const inner = sqliteRun(t.db)
    // Resource の文が行に当たらない版
    const run: Run = async (sql) => (sql.startsWith("DELETE FROM resources") ? { rows: [], changes: 0 } : inner(sql))
    const { deps: d, log } = deps(run)
    expect(await main(["--source", OLD, "--apply", "--credential", "freee:old"], d)).toBe(1)
    expect(log.err).toEqual([expect.stringContaining("1回で0件だったのに、Event 0、Resource 2、関連 0 が残っている")])
    expect(t.counts(OLD)).toMatchObject({ resources: 2, jobs: 1 })
    expect(t.credentials()).toEqual(["freee:default", "freee:old"])
  })
})

describe("文", () => {
  test("値は引用して埋め、消す文は source で絞って上限を付け、表を全部読まない", () => {
    const db = migratedDatabase()
    const sql = purgeSql("a'b")
    for (const statement of [sql.events, sql.relations, sql.resources]) {
      expect(statement).toContain("source = 'a''b'")
      expect(statement).toMatch(/LIMIT \d+/)
    }
    for (const statement of [sql.events, sql.relations, sql.resources, sql.job, sql.credential("freee:old"), countSql("a'b", "freee:old")]) {
      const plan = (db.query(`EXPLAIN QUERY PLAN ${statement}`).all() as { detail: string }[]).map((r) => r.detail)
      expect(plan.filter((d) => /\bSCAN (observation_events|resources|resource_relations|jobs|source_credentials)\b/.test(d) && !/USING (COVERING )?INDEX/.test(d))).toEqual([])
    }
  })
})
