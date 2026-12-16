import type { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { d1Executor } from "../../../src/core/d1"
import { record } from "../../../src/core/store"
import type { Executor } from "../../../src/core/types"
import { summarize } from "../../../src/server/github"
import { linkRules } from "../../../src/server/links"
import { github } from "../../../src/sources/github/adapter"
import { EVENTS_PER_STATEMENT } from "../../../src/sources/github/backfill-sql"
import { CATCH_UP_EVERY_MS, CATCH_UP_SETTLE_MS, catchUpEvents } from "../../../src/sources/github/catch-up"
import { githubReader } from "../../../src/sources/github/reader"
import { migratedExecutor } from "../../helpers/sqlite"

const NOW = Date.parse("2026-12-17T00:00:00Z")
const OLD = NOW - CATCH_UP_SETTLE_MS
const payload = JSON.parse(readFileSync(join(import.meta.dir, "../../fixtures/issues-opened.json"), "utf8")) as Record<string, any>

// routes/webhook/github.ts が events に書く行
function addDelivery(db: Database, id: string, receivedAt: number, raw: string | null = JSON.stringify(payload)): void {
  const s = summarize("issues", payload, linkRules({}).names)
  db.prepare(
    "INSERT INTO events (delivery_id, event, action, installation_id, account, repo, number, kind, title, state, actor, item_updated_at, received_at, payload, payload_bytes) VALUES (?, 'issues', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
  ).run(id, s.action, s.installationId, s.account, s.repo, s.number, s.kind, s.title, s.state, s.actor, s.itemUpdatedAt, receivedAt, raw)
}
const observed = (exec: Executor, id: string, receivedAt: number) => record(exec, github, github.normalize({ deliveryId: id, event: "issues", raw: "", bytes: 0, payload }, {}, receivedAt), receivedAt)

const inCore = (db: Database) => (db.query("SELECT dedup_key FROM observation_events ORDER BY id").all() as { dedup_key: string }[]).map((r) => r.dedup_key)
const jobOf = (db: Database) => db.query("SELECT name, position, next_at FROM jobs").all()
const idOf = (db: Database, id: string) => (db.query("SELECT id FROM events WHERE delivery_id = ?").get(id) as { id: number }).id

test("初めて動くときは位置を覚えるだけで、それより前の欠けは写さない", async () => {
  const { db, exec } = migratedExecutor()
  addDelivery(db, "before", OLD)
  addDelivery(db, "fresh", OLD + 1)
  await catchUpEvents(exec, NOW)
  expect([inCore(db), jobOf(db)]).toEqual([[], [{ name: "catchup:github", position: "1", next_at: NOW + CATCH_UP_EVERY_MS }]])
})

test("events にあって Core に無い行だけを写す。受けてから2分たっていない行は、次に回す", async () => {
  const { db, exec } = migratedExecutor()
  await catchUpEvents(exec, NOW - CATCH_UP_EVERY_MS)
  addDelivery(db, "kept", OLD)
  await observed(exec, "kept", OLD)
  addDelivery(db, "lost", OLD)
  addDelivery(db, "fresh", OLD + 1)
  await catchUpEvents(exec, NOW)
  expect(inCore(db)).toEqual(["kept", "lost"])
  await catchUpEvents(exec, NOW + CATCH_UP_EVERY_MS)
  expect(inCore(db)).toEqual(["kept", "lost", "fresh"])
  const [kept, lost] = db.query("SELECT type, resource_id, actor, occurred_at, received_at, after FROM observation_events ORDER BY id LIMIT 2").all()
  expect(lost).toEqual(kept)
})

test("5分たつまでは、読むだけで何も書かない", async () => {
  const { db, exec } = migratedExecutor()
  await catchUpEvents(exec, NOW)
  addDelivery(db, "lost", NOW - CATCH_UP_SETTLE_MS)
  const before = jobOf(db)
  let batches = 0
  await catchUpEvents({ batch: (s) => (batches++, exec.batch(s)) }, NOW + CATCH_UP_EVERY_MS - 1)
  expect([inCore(db), jobOf(db), batches]).toEqual([[], before, 1])
})

test("1回に写す範囲は5,000行まで。残りがあれば、5分を待たずに次の tick が続ける", async () => {
  const { db, exec } = migratedExecutor()
  await catchUpEvents(exec, NOW - CATCH_UP_EVERY_MS)
  db.transaction(() => {
    for (let i = 1; i <= EVENTS_PER_STATEMENT + 1; i++) addDelivery(db, `d${i}`, OLD, null)
  })()
  await catchUpEvents(exec, NOW)
  expect([inCore(db).length, jobOf(db)]).toEqual([EVENTS_PER_STATEMENT, [{ name: "catchup:github", position: String(EVENTS_PER_STATEMENT), next_at: NOW }]])
  await catchUpEvents(exec, NOW + 60_000)
  expect(inCore(db).length).toBe(EVENTS_PER_STATEMENT + 1)
})

test("写す文が失敗すると、位置も進まない。2つの tick が重なっても1行で、遅れた方は位置を戻さない", async () => {
  const { db, exec } = migratedExecutor()
  await catchUpEvents(exec, NOW - CATCH_UP_EVERY_MS)
  addDelivery(db, "lost", OLD)
  db.exec("CREATE TRIGGER stop BEFORE INSERT ON observation_events BEGIN SELECT RAISE(ABORT, 'stop'); END")
  await expect(catchUpEvents(exec, NOW)).rejects.toThrow("stop")
  expect(jobOf(db)).toMatchObject([{ position: "0" }])
  db.exec("DROP TRIGGER stop")

  let count = 0
  const late: Executor = {
    async batch(statements) {
      if (++count === 2) {
        addDelivery(db, "later", OLD)
        await catchUpEvents(exec, NOW)
      }
      return exec.batch(statements)
    },
  }
  await catchUpEvents(late, NOW)
  expect([inCore(db), jobOf(db)]).toMatchObject([["lost", "later"], [{ position: String(idOf(db, "later")) }]])
})

test("reader は、record が書いた行の鍵で、届いた本文とラベルと担当者を引く", async () => {
  const { db, exec } = migratedExecutor()
  addDelivery(db, "d1", NOW)
  addDelivery(db, "too-large", NOW, null)
  await observed(exec, "d1", NOW)
  const s = summarize("issues", payload, linkRules({}).names)
  db.prepare("INSERT INTO item_meta (key, labels, assignees, body, updated_at) VALUES (?, ?, ?, NULL, 'x')").run(`${s.repo}#${s.number}`, JSON.stringify(["bug", "急ぎ"]), JSON.stringify(["example"]))
  const { dedup_key } = db.query("SELECT dedup_key FROM observation_events").get() as { dedup_key: string }
  const { external_id } = db.query("SELECT external_id FROM resources").get() as { external_id: string }

  const payloads = await githubReader.payloads(exec, [dedup_key, "too-large", "none"])
  expect([...payloads]).toEqual([["d1", JSON.stringify(payload)], ["too-large", null]])
  expect([...(await githubReader.details(exec, [external_id, "none"]))]).toEqual([[external_id, { labels: ["bug", "急ぎ"], assignees: ["example"] }]])
})

test("鍵が無ければ D1 を呼ばない", async () => {
  const exec = d1Executor(new Proxy({}, { get: () => { throw new Error("D1 を呼んだ") } }) as D1Database)
  expect([(await githubReader.payloads(exec, [])).size, (await githubReader.details(exec, [])).size]).toEqual([0, 0])
})
