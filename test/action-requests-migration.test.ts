import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { migrationStatements, migrationTags } from "./helpers/sqlite"

const RENAME = "20261226175613_magical_hydra"
const COLUMNS = ["delivery_id", "repo", "number", "target_repo", "sender", "outcome", "http_status", "attempts", "reason", "run_id", "run_state", "branch", "thread_url", "pr_number", "pr_url", "requested_at", "updated_at"]

const ROWS: Record<string, unknown>[] = [
  { delivery_id: "d-accepted", repo: "example/app", number: 7, target_repo: "example/app", sender: "example", outcome: "accepted", http_status: 202, attempts: 1, reason: null, run_id: "r_0001", run_state: "done", branch: "yonabe/issue-7-abc123", thread_url: "https://yonabe.example.com/threads/x/r_0001", pr_number: 8, pr_url: "https://github.com/example/app/pull/8", requested_at: 1_797_000_000_000, updated_at: 1_797_000_060_000 },
  { delivery_id: "d-pending", repo: "example/app", number: 9, target_repo: "example/app", sender: "example", outcome: "pending", http_status: null, attempts: 0, reason: null, run_id: null, run_state: null, branch: null, thread_url: null, pr_number: null, pr_url: null, requested_at: 1_797_000_100_000, updated_at: 1_797_000_100_000 },
  { delivery_id: "d-rejected", repo: "example/old-name", number: 3, target_repo: "example/new-name", sender: null, outcome: "rejected", http_status: 422, attempts: 1, reason: "「example」に使う GitHub のトークンがありません（github_token_missing）\n2行目 ' \" `", run_id: null, run_state: null, branch: null, thread_url: null, pr_number: null, pr_url: null, requested_at: 1_797_000_200_000, updated_at: 1_797_000_200_001 },
  { delivery_id: "d-skipped", repo: "example/app", number: 7, target_repo: "example/app", sender: "someone", outcome: "skipped", http_status: null, attempts: 0, reason: "", run_id: null, run_state: null, branch: null, thread_url: null, pr_number: null, pr_url: null, requested_at: 1_797_000_300_000, updated_at: 1_797_000_300_000 },
]

function databaseBefore(tag: string): Database {
  const db = new Database(":memory:")
  for (const earlier of migrationTags().slice(0, migrationTags().indexOf(tag))) for (const sql of migrationStatements(earlier)) db.exec(sql)
  return db
}

const quoted = (db: Database, table: string) => db.query(`SELECT ${COLUMNS.map((c) => `quote("${c}") AS "${c}"`).join(", ")} FROM ${table} ORDER BY delivery_id`).all()
const columnsOf = (db: Database, table: string) => db.query(`PRAGMA table_info(${table})`).all()
const named = (db: Database, type: string) => (db.query("SELECT name FROM sqlite_master WHERE type = ? AND name LIKE '%\\_requests%' ESCAPE '\\' ORDER BY name").all(type) as { name: string }[]).map((r) => r.name)
const plan = (db: Database, sql: string) => (db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join(" / ")

function seeded(): Database {
  const db = databaseBefore(RENAME)
  const insert = db.prepare(`INSERT INTO yonabe_requests (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`)
  for (const row of ROWS) insert.run(...(COLUMNS.map((c) => row[c]) as never[]))
  return db
}

// Void は、ALTER TABLE … RENAME TO と DROP INDEX のあるマイグレーションを、この印の行が無いと手元でもデプロイでも当てない
const ALLOWED = "-- void:allow-destructive\n"

test("表の名前を変えるマイグレーションは、最後の1つで、ALTER TABLE … RENAME TO と索引の DROP、CREATE だけ。表は消さない", () => {
  expect(migrationTags().at(-1)).toBe(RENAME)
  expect(migrationStatements(RENAME)).toEqual([
    ALLOWED + "ALTER TABLE `yonabe_requests` RENAME TO `action_requests`;",
    "DROP INDEX `yonabe_requests_item_idx`;",
    "DROP INDEX `yonabe_requests_branch_idx`;",
    "CREATE INDEX `action_requests_item_idx` ON `action_requests` (`repo`,`number`,`requested_at`);",
    "CREATE INDEX `action_requests_branch_idx` ON `action_requests` (`repo`,`branch`);",
  ])
  expect(migrationStatements(RENAME).join("\n")).not.toMatch(/DROP\s+TABLE|DROP\s+COLUMN|DELETE|INSERT|UPDATE|TRUNCATE/i)
})

test("前の版の D1 にあった行は、数も、列も、値も型もそのまま、新しい名前の表に残る", () => {
  const db = seeded()
  const [rowsBefore, columnsBefore] = [quoted(db, "yonabe_requests"), columnsOf(db, "yonabe_requests")]
  expect(rowsBefore).toHaveLength(ROWS.length)
  for (const sql of migrationStatements(RENAME)) db.exec(sql)
  expect(quoted(db, "action_requests")).toEqual(rowsBefore)
  expect(columnsOf(db, "action_requests")).toEqual(columnsBefore)
  expect(db.query("SELECT * FROM action_requests ORDER BY delivery_id").all()).toEqual([...ROWS].sort((a, b) => String(a.delivery_id).localeCompare(String(b.delivery_id))) as never)
})

test("前の名前の表と索引は残らず、主キーと2つの索引は新しい名前の表で効く", () => {
  const db = seeded()
  expect([named(db, "table"), named(db, "index")]).toEqual([["yonabe_requests"], ["sqlite_autoindex_yonabe_requests_1", "yonabe_requests_branch_idx", "yonabe_requests_item_idx"]])
  for (const sql of migrationStatements(RENAME)) db.exec(sql)
  expect([named(db, "table"), named(db, "index")]).toEqual([["action_requests"], ["action_requests_branch_idx", "action_requests_item_idx", "sqlite_autoindex_action_requests_1"]])
  expect(() => db.exec("SELECT 1 FROM yonabe_requests")).toThrow("no such table: yonabe_requests")
  expect(() => db.exec("INSERT INTO action_requests (delivery_id, repo, number, target_repo, outcome, attempts, requested_at, updated_at) VALUES ('d-pending', 'example/app', 1, 'example/app', 'pending', 0, 0, 0)")).toThrow("UNIQUE constraint failed: action_requests.delivery_id")
  expect(plan(db, "SELECT * FROM action_requests WHERE repo = 'example/app' AND number = 7 ORDER BY requested_at DESC LIMIT 50")).toContain("USING INDEX action_requests_item_idx (repo=? AND number=?)")
  expect(plan(db, "UPDATE action_requests SET pr_number = 1 WHERE repo = 'example/app' AND branch = 'yonabe/issue-7-abc123'")).toContain("USING INDEX action_requests_branch_idx (repo=? AND branch=?)")
  expect(plan(db, "UPDATE action_requests SET outcome = 'accepted' WHERE delivery_id = 'd-pending' AND outcome = 'pending'")).toContain("USING INDEX sqlite_autoindex_action_requests_1 (delivery_id=?)")
})

test("同じマイグレーションを2回当てると、2回目は表が無いと言って止まり、行は変わらない", () => {
  const db = seeded()
  for (const sql of migrationStatements(RENAME)) db.exec(sql)
  const rows = quoted(db, "action_requests")
  expect(() => db.exec(migrationStatements(RENAME)[0])).toThrow("no such table: yonabe_requests")
  expect(quoted(db, "action_requests")).toEqual(rows)
})
