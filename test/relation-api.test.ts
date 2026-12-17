import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Glob } from "bun"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { HookDefinition } from "../src/core/hooks/types"
import { purgeExpired } from "../src/core/retention"
import { record } from "../src/core/store"
import type { Statement } from "../src/core/types"
import type { Agent, Caller } from "../src/server/access"
import { addHook } from "../src/server/hook-api"
import { hookDeps } from "../src/server/hook-env"
import { linkRules } from "../src/server/links"
import { addRelation, PERSON_ORIGIN, PERSON_RELATIONS_MAX, removeRelation } from "../src/server/relation-api"
import { tick } from "../src/server/tick"
import { github } from "../src/sources/github/adapter"
import { toObservation } from "../src/sources/github/map"
import { readers } from "../src/sources/registry"
import { migratedDatabase, sqliteD1, sqliteExecutor } from "./helpers/sqlite"

const DAY = 24 * 60 * 60_000
const NOW = Date.UTC(2026, 11, 17, 3)
const ME: Caller = { kind: "person", id: "me@example.com", source: "manual" }
const TOKEN: Caller = { kind: "token", id: "example.access", source: "ci" }
const AGENTS: Agent[] = [
  { kind: "agent", id: "ai@example.com", source: null, role: "read" },
  { kind: "agent", id: "ai@example.com", source: null, role: "propose" },
]

const A = "test:acme/app#1"
const B = "test:acme/app#2"
const RELATED = { fromId: A, toId: B, type: "related" }

function addResources(db: Database, ids: string[], observedAt = NOW) {
  const insert = db.prepare("INSERT INTO resources (id, source, type, external_id, data, updated_at, observed_at) VALUES (?1, ?2, 'thing', ?3, '{}', 1, ?4)")
  for (const id of ids) insert.run(id, id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1), observedAt)
}

function world(ids: string[] = [A, B]) {
  const db = migratedDatabase()
  addResources(db, ids)
  const exec = sqliteExecutor(db)
  const relations = () => db.query("SELECT from_id, origin, to_id, type FROM resource_relations ORDER BY rowid").all() as { from_id: string; origin: string; to_id: string; type: string }[]
  const events = () => db.query("SELECT * FROM observation_events ORDER BY id").all() as Record<string, unknown>[]
  return { db, exec, relations, events, add: (input: unknown, caller = ME, now = NOW) => addRelation(exec, caller, input, now), remove: (input: unknown, caller = ME, now = NOW) => removeRelation(exec, caller, input, now) }
}

const typesOf = (events: Record<string, unknown>[]) => events.map((event) => event.type)

describe("関連を足す、外す（docs/design/phase-6-dashboard.md の9.2）", () => {
  test("足すと、manual.person の行が1つと、誰がいつ書いたかの Event が1つできる", async () => {
    const w = world()
    expect(await w.add(RELATED)).toEqual({ status: 201, body: { relation: { ...RELATED, origin: PERSON_ORIGIN }, added: true } })
    expect(w.relations()).toEqual([{ from_id: A, origin: "manual.person", to_id: B, type: "related" }])
    expect(w.events()).toEqual([
      {
        id: 1,
        source: "manual",
        type: "manual.relation.added",
        dedup_key: expect.stringMatching(/^relation:[0-9a-f-]{36}$/),
        resource_id: A,
        actor: "me@example.com",
        occurred_at: NOW,
        received_at: NOW,
        before: null,
        after: JSON.stringify({ toId: B, type: "related" }),
        payload: null,
        cause_execution_id: null,
        depth: 0,
      },
    ])
  })

  test("同じ関連を2回足しても、同時に足しても、行と Event は1つ", async () => {
    const w = world()
    await w.add(RELATED)
    expect(await w.add(RELATED)).toMatchObject({ status: 200, body: { added: false } })
    expect([w.relations().length, w.events().length]).toEqual([1, 1])

    const raced = world()
    const replies = await Promise.all([raced.add(RELATED), raced.add(RELATED), raced.add(RELATED)])
    expect(replies.map(({ body }) => body.added).sort()).toEqual([false, false, true])
    expect([raced.relations().length, raced.events().length]).toEqual([1, 1])
  })

  test("type か相手が違えば、別の関連になる", async () => {
    const w = world([A, B, "other:3"])
    for (const input of [RELATED, { ...RELATED, type: "billed_by" }, { ...RELATED, toId: "other:3" }, { fromId: B, toId: A, type: "related" }]) expect((await w.add(input)).status).toBe(201)
    expect([w.relations().length, w.events().length]).toEqual([4, 4])
  })

  test("外すと行が消え、Event が1つ増える。無い関連を外しても Event は増えず、足し直すとまた1つ増える", async () => {
    const w = world()
    expect(await w.remove(RELATED)).toMatchObject({ status: 200, body: { removed: false } })
    expect(w.events()).toEqual([])
    await w.add(RELATED)
    expect(await w.remove(RELATED)).toMatchObject({ status: 200, body: { removed: true } })
    expect(await w.remove(RELATED)).toMatchObject({ status: 200, body: { removed: false } })
    expect(w.relations()).toEqual([])
    expect(w.events()[1]).toMatchObject({ source: "manual", type: "manual.relation.removed", resource_id: A, actor: "me@example.com", after: JSON.stringify({ toId: B, type: "related" }), depth: 0 })
    await w.add(RELATED)
    expect(typesOf(w.events())).toEqual(["manual.relation.added", "manual.relation.removed", "manual.relation.added"])
  })

  test("外すのは人の行だけで、Adapter が書いた同じ関連は残る", async () => {
    const w = world()
    w.db.prepare("INSERT INTO resource_relations (from_id, origin, to_id, type) VALUES (?, 'test.body', ?, 'related')").run(A, B)
    expect(await w.remove(RELATED)).toMatchObject({ body: { removed: false } })
    await w.add(RELATED)
    await w.remove(RELATED)
    expect(w.relations().map(({ origin }) => origin)).toEqual(["test.body"])
  })
})

describe("断るもの（9.2）。断ったときは、D1 を変えない", () => {
  const unchanged = (w: ReturnType<typeof world>) => expect([w.relations(), w.events()]).toEqual([[], []])

  test("サービストークンと AI の呼び手は、足せず、外せない", async () => {
    for (const caller of [TOKEN, ...AGENTS]) {
      const w = world()
      expect((await w.add(RELATED, caller)).status).toBe(403)
      unchanged(w)
      await w.add(RELATED)
      expect((await w.remove(RELATED, caller)).status).toBe(403)
      expect([w.relations().length, w.events().length]).toEqual([1, 1])
    }
  })

  test("resources に無い相手と自分自身は400、無い Resource から足すのは404", async () => {
    const w = world()
    expect(await w.add({ ...RELATED, toId: "test:acme/app#9" })).toMatchObject({ status: 400, body: { details: [{ path: "toId" }] } })
    expect(await w.add({ ...RELATED, toId: A })).toMatchObject({ status: 400, body: { details: [{ path: "toId" }] } })
    expect((await w.add({ ...RELATED, fromId: "test:acme/app#9" })).status).toBe(404)
    unchanged(w)
  })

  test("type は英小文字で始まる40文字まで。知らないキーと空の id も400", async () => {
    const w = world()
    for (const type of ["", "Related", "1st", "_a", "a-b", "a b", "関連", "a".repeat(41), "related\n", undefined, 3]) expect([type, (await w.add({ ...RELATED, type })).status]).toEqual([type, 400])
    for (const input of [null, [], "x", { ...RELATED, toId: "" }, { ...RELATED, toId: 3 }, { ...RELATED, origin: "github.body" }]) {
      expect((await w.add(input)).status).toBe(400)
      expect((await w.remove(input)).status).toBe(400)
    }
    unchanged(w)
    for (const type of ["a", "a1_b", "a".repeat(40)]) expect([type, (await w.add({ ...RELATED, type })).status]).toEqual([type, 201])
  })

  test("人の関連は1つの Resource から50件まで。51件目は409で、もうある関連と、ほかの Resource からは足せる", async () => {
    const others = Array.from({ length: PERSON_RELATIONS_MAX + 1 }, (_, i) => `test:n${i}`)
    const w = world([A, B, ...others])
    const fill = w.db.prepare("INSERT INTO resource_relations (from_id, origin, to_id, type) VALUES (?, 'test.body', ?, 'mentions')")
    for (const id of others) fill.run(A, id)
    for (const toId of others.slice(0, PERSON_RELATIONS_MAX)) expect((await w.add({ ...RELATED, toId })).status).toBe(201)
    const before = [w.relations(), w.events()]
    expect((await w.add(RELATED)).status).toBe(409)
    expect(await w.add({ ...RELATED, toId: others[0] })).toMatchObject({ status: 200, body: { added: false } })
    expect([w.relations(), w.events()]).toEqual(before)
    expect((await w.add({ fromId: B, toId: A, type: "related" })).status).toBe(201)
    await w.remove({ ...RELATED, toId: others[0] })
    expect((await w.add(RELATED)).status).toBe(201)
  })

  test("見てから書くまでの間に相手が消えたら、行も Event も書かず、400にする", async () => {
    const w = world()
    let batches = 0
    const exec = {
      batch(statements: Statement[]) {
        batches += 1
        if (batches === 2) w.db.prepare("DELETE FROM resources WHERE id = ?").run(B)
        return w.exec.batch(statements)
      },
    }
    expect(await addRelation(exec, ME, RELATED, NOW)).toMatchObject({ status: 400, body: { details: [{ path: "toId" }] } })
    expect(batches).toBe(2)
    unchanged(w)
  })
})

describe("人の関連と、ほかの書き手", () => {
  const pullRequest = (updatedAt: string, body: string) => ({
    action: "edited",
    installation: { id: 1 },
    repository: { full_name: "example/repo", owner: { login: "example" } },
    sender: { login: "someone" },
    pull_request: { number: 2, title: "t", state: "open", body, updated_at: updatedAt, created_at: "2026-12-01T00:00:00Z", html_url: "https://github.com/example/repo/pull/2", user: { login: "someone" }, head: { ref: "b" } },
  })

  test("GitHub の Adapter が関連を入れ直しても、人の関連は残る", async () => {
    const w = world(["test:other"])
    const deliver = async (id: string, at: string, body: string) => {
      await record(w.exec, github, toObservation(id, "pull_request", pullRequest(at, body), linkRules({}), NOW), NOW)
    }
    const pull = "github:example/repo#2"
    await deliver("d1", "2026-12-01T00:00:00Z", "Closes #1")
    expect((await w.add({ fromId: pull, toId: "test:other", type: "billed_by" })).status).toBe(201)
    const adapters = () => w.relations().filter(({ origin }) => origin !== PERSON_ORIGIN).map(({ to_id }) => to_id)
    expect(adapters()).toEqual(["github:example/repo#1"])
    await deliver("d2", "2026-12-02T00:00:00Z", "Closes #3")
    expect(adapters()).toEqual(["github:example/repo#3"])
    await deliver("d3", "2026-12-03T00:00:00Z", "")
    expect(w.relations()).toEqual([{ from_id: pull, origin: PERSON_ORIGIN, to_id: "test:other", type: "billed_by" }])
  })

  test("保持期間で元の Resource が消えると人の関連も消え、書いた記録は残る。相手だけが消えたときは、関連が残り、外せる", async () => {
    const w = world([])
    addResources(w.db, ["old:a", "old:b"], NOW - 40 * DAY)
    addResources(w.db, [A])
    await w.add({ fromId: "old:a", toId: A, type: "related" })
    await w.add({ fromId: A, toId: "old:b", type: "related" })
    await purgeExpired(w.exec, [{ source: "old", retentionDays: 30 }], NOW)
    expect(w.db.query("SELECT id FROM resources").all()).toEqual([{ id: A }])
    expect(w.relations()).toEqual([{ from_id: A, origin: PERSON_ORIGIN, to_id: "old:b", type: "related" }])
    expect(typesOf(w.events())).toEqual(["manual.relation.added", "manual.relation.added"])
    expect(await w.remove({ fromId: A, toId: "old:b", type: "related" })).toMatchObject({ body: { removed: true } })
    expect(w.relations()).toEqual([])
  })

  test("足した Event は Hook のきっかけになる", async () => {
    const w = world()
    const env = { DB: sqliteD1(w.db).binding, HOOK_TARGETS: JSON.stringify({ guarded: { origin: "https://guarded.example.com", approval: true } }) }
    const definition: HookDefinition = { name: "関連が足されたら知らせる", trigger: { event: "manual.relation.added" }, conditions: [{ path: "event.after.type", op: "eq", value: "billed_by" }], action: { type: "http", target: "guarded", method: "POST", path: "/messages", body: { to: "{{event.after.toId}}", by: "{{event.actor}}" } } }
    expect((await addHook(w.exec, hookDeps(env, readers), ME, { definition, enabled: true })).status).toBe(201)
    await w.add(RELATED, ME, Date.now())
    await w.add({ ...RELATED, type: "billed_by" }, ME, Date.now())
    await tick(env, Date.now())
    const made = w.db.query("SELECT event_id, status, request FROM executions").all() as { event_id: number; status: string; request: string }[]
    expect(made.map(({ event_id, status }) => [event_id, status])).toEqual([[2, "waiting"]])
    expect(JSON.parse(made[0].request).body).toEqual({ to: B, by: "me@example.com" })
  })
})

const root = join(import.meta.dir, "..")

test("関連を書く関数を使うのは、Resource の画面だけ。REST の口にも MCP の道具にも無い", () => {
  const files = ["src", "routes", "crons", "middleware"].flatMap((dir) => [...new Glob("**/*.{ts,tsx}").scanSync(join(root, dir))].map((file) => `${dir}/${file}`))
  const using = files.filter((file) => /relation-api"|\b(?:addRelation|removeRelation)\b/.test(readFileSync(join(root, file), "utf8"))).sort()
  expect(using).toEqual(["routes/(screen)/resources/[id].tsx", "src/server/relation-api.ts", "src/server/screen/observed.tsx"])
})

test("関連を足す、外す、の文は、大きい表を全部読まない", async () => {
  const w = world()
  const sent: Statement[] = []
  const exec = { batch: (statements: Statement[]) => (sent.push(...statements), w.exec.batch(statements)) }
  await addRelation(exec, ME, RELATED, NOW)
  await removeRelation(exec, ME, RELATED, NOW)
  expect(sent.length).toBe(6)
  for (const analyzed of [false, true]) {
    if (analyzed) w.db.run("ANALYZE")
    for (const { sql, params } of sent) {
      const plan = (w.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map(({ detail }) => detail)
      expect({ sql, scans: plan.filter((step) => /^SCAN (?:resources|resource_relations|observation_events)\b/.test(step)) }).toEqual({ sql, scans: [] })
    }
  }
})
