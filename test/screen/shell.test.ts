import type { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { readInterventions } from "../../src/core/interventions"
import { readShell } from "../../src/server/screen/shell"
import { migratedExecutor } from "../helpers/sqlite"
import { countingExecutor } from "./helpers"

const NOW = Date.parse("2026-12-17T00:00:00Z")
const DAY = 24 * 60 * 60_000

function add(db: Database, kind: string, { status = "pending", expiresAt = NOW + DAY, execution = "waiting" } = {}) {
  const id = crypto.randomUUID()
  db.prepare("INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, created_at, updated_at) VALUES (?1, 'h', 1, 1, 0, ?2, 0, 3, ?3, ?3, ?3, ?3)").run(id, execution, NOW)
  db.prepare("INSERT INTO interventions (id, execution_id, kind, status, created_at, expires_at) VALUES (?1 || ':' || ?2, ?1, ?2, ?3, ?4, ?5)").run(id, kind, status, NOW, expiresAt)
}

test("1回の batch、2文で読み、待っている介入だけを数える", async () => {
  const { db, exec } = migratedExecutor()
  db.prepare("INSERT INTO hook_versions (hook_id, version, definition, created_at) VALUES ('h', 1, '{\"name\":\"例\"}', 0)").run()
  const { exec: counted, counts } = countingExecutor(exec)
  expect(await readShell(counted, NOW)).toEqual({ waiting: 0, tickAt: null })
  expect(counts()).toEqual({ batches: 1, statements: 2 })

  add(db, "approval")
  add(db, "question", { execution: "sent" })
  add(db, "review", { execution: "sent" })
  add(db, "approval", { execution: "cancelled" })
  add(db, "question", { status: "resolved" })
  add(db, "question", { expiresAt: NOW })
  db.prepare("INSERT INTO jobs (name, updated_at) VALUES ('tick', ?), ('poll:a', ?)").run(NOW - 1000, NOW)
  expect(await readShell(exec, NOW)).toEqual({ waiting: 3, tickAt: NOW - 1000 })
  expect(await readInterventions(exec, { status: "pending", limit: 200 }, NOW)).toHaveLength(3)
})
test("51件で数えるのを止める", async () => {
  const { db, exec } = migratedExecutor()
  for (let i = 0; i < 60; i += 1) add(db, "approval")
  expect((await readShell(exec, NOW)).waiting).toBe(51)
})
