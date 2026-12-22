import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Hono, type Handler } from "hono"
import * as execution from "../routes/api/executions/[id]"
import * as executionRetry from "../routes/api/executions/[id]/retry"
import * as executions from "../routes/api/executions/index"
import * as hookRun from "../routes/api/hooks/[id]/run"
import type { Agent } from "../src/server/access"
import { toolCall } from "../src/server/mcp/handler"
import { callTool } from "../src/server/mcp/tools"
import { migratedDatabase, sqliteD1 } from "./helpers/sqlite"

const ROUTES = { "/api/executions": executions, "/api/executions/:id": execution, "/api/executions/:id/retry": executionRetry, "/api/hooks/:id/run": hookRun }
const RESET = Date.parse("2026-12-23T03:00:00Z")
const ISSUE = { id: "github:example/old#7", title: "ログインできない", url: "https://github.com/example/app/issues/7", repo: "example/app" }
const SOURCES = [
  { id: "mail", kind: "gmail", credential: "default", everyMinutes: 5, retentionDays: 90, expose: [], labels: ["INBOX"] },
  { id: "chat", kind: "slack", credential: "default", everyMinutes: 5, retentionDays: 90, expose: [], workspace: "example", channels: ["C0123456789"], includeBots: false },
]
const agent: Agent = { kind: "agent", id: "agent@example.com", source: null, role: "read" }

function world() {
  const db = migratedDatabase()
  const { binding, batches } = sqliteD1(db)
  const env = {
    DB: binding,
    HOOK_TARGETS: JSON.stringify({ jobs: { origin: "https://jobs.example.com" } }),
    REPO_ALIASES: "example/old=example/app",
    SOURCES: JSON.stringify(SOURCES),
    CF_ACCESS_MCP_AUD: "1".repeat(64),
  }
  const app = new Hono()
  app.use(async (c, next) => {
    c.set("caller" as never, { kind: "person", id: "me@example.com", source: "manual" } as never)
    await next()
  })
  for (const [path, handlers] of Object.entries(ROUTES)) for (const [method, handler] of Object.entries(handlers)) app.on(method, path, handler as unknown as Handler)
  const call = async (method: string, path: string, body?: unknown) => {
    batches.length = 0
    return (await (await app.request(`/api${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) }, env)).json()) as any
  }
  const both = async (id: string) => [(await call("GET", "/executions?limit=200")).executions.find((e: { id: string }) => e.id === id), (await call("GET", `/executions/${encodeURIComponent(id)}`)).execution]
  const mcp = async (id: string) => {
    const read = async (name: "list_executions" | "get_execution", args: object) => {
      const result = await callTool(toolCall(env, agent), name, args)
      if (!result.ok) throw new Error(result.error)
      return result.value as any
    }
    return [(await read("list_executions", {})).executions.find((e: { id: string }) => e.id === id), (await read("get_execution", { id })).execution]
  }
  addHook(db)
  return { db, batches, call, both, mcp }
}

function addHook(db: Database) {
  const definition = (name: string) => JSON.stringify({ name, trigger: { event: "github.issue.labeled" }, conditions: [], action: { type: "http", target: "jobs", method: "POST", path: "/runs", body: { a: 1 } } })
  db.prepare("INSERT INTO hooks (id, version, enabled, after_event_id, active_since, created_at, updated_at) VALUES ('h_1', 2, 1, 0, 0, 0, 0)").run()
  db.prepare("INSERT INTO hook_versions (hook_id, version, definition, created_at) VALUES ('h_1', 1, ?, 0), ('h_1', 2, ?, 0)").run(definition("前の名前"), definition("直しを頼む"))
}

function addResource(db: Database, id: string, { title = null, url = null, data = {} }: { title?: string | null; url?: string | null; data?: object } = {}) {
  db.prepare("INSERT INTO resources (id, source, type, external_id, title, url, state, data, updated_at, observed_at) VALUES (?, ?, 'thing', ?, ?, ?, 'open', ?, 1, 1)").run(id, id.split(":")[0], id.split(":")[1], title, url, JSON.stringify(data))
}
const addIssue = (db: Database) => addResource(db, ISSUE.id, { title: ISSUE.title, url: ISSUE.url, data: { repo: "example/old", number: 7 } })

let keys = 0
const addEvent = (db: Database, resource: string | null, source = resource?.split(":")[0] ?? "schedule", type = "github.issue.labeled"): number =>
  Number(db.prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at) VALUES (?, ?, ?, ?, 1, ?)").run(source, type, `k${++keys}`, resource, Date.now()).lastInsertRowid)

function addExecution(db: Database, event: number, result: object | null = null, version = 2): string {
  const id = `h_1:${event}`
  db.prepare(
    "INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, run_id, run_state, result, created_at, updated_at) VALUES (?, 'h_1', ?, ?, 0, 'sent', 1, 3, 1, 1, 'r1', 'failed', ?, 1, 1)",
  ).run(id, version, event, result === null ? null : JSON.stringify(result))
  return id
}

const RESULT = { url: null, artifactUrls: [], error: "上限に達した", checkError: null }

describe("実行の一覧と1件が、何の仕事か、失敗の符号、やり直せる時刻を返す（#157）", () => {
  test("きっかけの Resource、Hook の名前、符号、時刻が、一覧と1件で同じ形になる", async () => {
    const { db, both } = world()
    addIssue(db)
    const id = addExecution(db, addEvent(db, ISSUE.id), { ...RESULT, errorCode: "claude_limit", retryAt: RESET })
    for (const shown of await both(id)) {
      expect(shown).toMatchObject({ hookName: "直しを頼む", runErrorCode: "claude_limit", retryAt: "2026-12-23T03:00:00.000Z" })
      expect(shown.resource).toEqual(ISSUE)
      expect(shown).not.toHaveProperty("seq")
    }
  })

  test("足す前に書いた結果と、結果の無い実行では、符号と時刻が null", async () => {
    const { db, both } = world()
    for (const result of [RESULT, null]) for (const shown of await both(addExecution(db, addEvent(db, null), result))) expect(shown).toMatchObject({ resource: null, runErrorCode: null, retryAt: null })
  })

  test("Event が消えていれば null。Resource の行だけが無ければ、id だけを返す", async () => {
    const { db, both } = world()
    for (const shown of await both(addExecution(db, 999))) expect(shown.resource).toBeNull()
    for (const shown of await both(addExecution(db, addEvent(db, ISSUE.id)))) expect(shown.resource).toEqual({ id: ISSUE.id, title: null, url: null, repo: null })
  })

  test("Hook の名前は動いた版のもの。Hook を消しても返す", async () => {
    const { db, both } = world()
    const id = addExecution(db, addEvent(db, null), null, 1)
    db.exec("DELETE FROM hooks")
    for (const shown of await both(id)) expect(shown.hookName).toBe("前の名前")
  })

  test("source の決まりで出さない題は、null にする", async () => {
    const { db, both } = world()
    addResource(db, "mail:t1", { title: "ひみつの件名", url: "https://mail.example.com/t1", data: { repo: "ひみつ" } })
    addResource(db, "gone:1", { title: "ひみつの題", data: { repo: "ひみつ" } })
    for (const resource of ["mail:t1", "gone:1"]) for (const shown of await both(addExecution(db, addEvent(db, resource)))) expect(JSON.stringify(shown)).not.toContain("ひみつ")
  })

  test("run と retry の応答も、GET と同じ形", async () => {
    const { db, call } = world()
    addIssue(db)
    const ran = (await call("POST", "/hooks/h_1/run", { eventId: addEvent(db, ISSUE.id) })).execution
    expect(ran.resource).toEqual(ISSUE)
    expect((await call("GET", `/executions/${ran.id}`)).execution).toEqual(ran)
    db.prepare("UPDATE executions SET status = 'failed' WHERE id = ?").run(ran.id)
    expect((await call("POST", `/executions/${ran.id}/retry`)).execution).toMatchObject({ resource: ISSUE, hookName: "直しを頼む", runErrorCode: null, retryAt: null })
  })

  test("一覧の D1 の呼び出しは、件数によらず1回で1文。並びは変わらない", async () => {
    const { db, call, batches } = world()
    addIssue(db)
    const ids = Array.from({ length: 200 }, () => addExecution(db, addEvent(db, ISSUE.id)))
    for (const query of ["limit=1", "limit=200", "limit=200&runState=failed", "limit=200&hook=h_1"]) {
      const { executions } = await call("GET", `/executions?${query}`)
      expect(batches.map((b) => b.length)).toEqual([1])
      expect(executions.map((e: { id: string }) => e.id)).toEqual([...ids].reverse().slice(0, executions.length))
    }
  })
})

describe("/mcp の list_executions と get_execution", () => {
  test("見せる実行では同じ値を返し、外の人が書いた題と相手の符号に未信頼の印を付ける", async () => {
    const { db, mcp } = world()
    addIssue(db)
    const id = addExecution(db, addEvent(db, ISSUE.id), { ...RESULT, errorCode: "claude_limit", retryAt: RESET })
    for (const shown of await mcp(id)) {
      expect(shown).toMatchObject({ resource: ISSUE, hookName: "直しを頼む", runErrorCode: "claude_limit", retryAt: "2026-12-23T03:00:00.000Z", withheld: [] })
      expect(shown.untrusted).toEqual(expect.arrayContaining(["execution.resource.title", "execution.runErrorCode"]))
      expect(shown.untrusted).not.toContain("execution.resource.url")
    }
  })

  test("全部を未信頼にする source では、題、URL、repo の全部に印を付け、無い値には付けない", async () => {
    const { db, mcp } = world()
    addResource(db, "manual:1", { title: "題", url: "https://example.com/1", data: { repo: "example/app" } })
    addResource(db, "manual:2", { title: "題" })
    const marks = async (resource: string) => (await mcp(addExecution(db, addEvent(db, resource)))).map((e) => e.untrusted.filter((path: string) => path.startsWith("execution.resource")).sort())
    expect(await marks("manual:1")).toEqual(Array(2).fill(["execution.resource.repo", "execution.resource.title", "execution.resource.url"]))
    expect(await marks("manual:2")).toEqual(Array(2).fill(["execution.resource.title"]))
  })

  test("AI に渡さない source の実行では、Hook の名前だけを返し、ほかは withheld に入れる", async () => {
    const { db, mcp } = world()
    addResource(db, "mail:t1", { title: "ひみつの件名" })
    const id = addExecution(db, addEvent(db, "mail:t1"), { ...RESULT, errorCode: "ひみつ", retryAt: RESET })
    for (const shown of await mcp(id)) {
      expect(shown).toMatchObject({ hookName: "直しを頼む", untrusted: [] })
      expect(shown.withheld).toEqual(expect.arrayContaining(["execution.resource", "execution.runErrorCode", "execution.retryAt"]))
      expect(JSON.stringify(shown)).not.toMatch(/ひみつ|mail:t1/)
    }
  })
})
