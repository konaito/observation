import { expect, test } from "bun:test"
import { SENDS_PER_TICK, sendDue } from "../../../src/core/hooks/send"
import type { HookDefinition, HookDeps, HttpAction } from "../../../src/core/hooks/types"
import type { Statement } from "../../../src/core/types"
import before from "../../fixtures/send-untracked-before.json"
import { migratedExecutor } from "../../helpers/sqlite"

const NOW = Date.parse("2026-12-17T00:00:00Z")
const HOUR = 3_600_000

const RESPONSES: Record<string, () => Response> = {
  accepted: () => Response.json({ run: { id: "r1", state: "queued" } }, { status: 202 }),
  conflict: () => Response.json({ error: "動いている" }, { status: 409 }),
  rejected: () => new Response("no", { status: 400 }),
  broken: () => new Response("", { status: 503 }),
  limited: () => new Response("", { status: 429, headers: { "retry-after": "600" } }),
}

const definitionOf = (name: string): HookDefinition => ({
  name,
  trigger: { event: "test.thing.updated" },
  conditions: [],
  action: { type: "http", target: "notify", method: "POST", path: `/${name}`, headers: { authorization: "Bearer {{secret.token}}" }, body: { text: "題" }, acceptStatus: [409] },
})

/** Hook ごとに違う応答を返す1回の送信の段で、流れた batch と、送った要求 */
async function sendEach() {
  const { db, exec } = migratedExecutor()
  Object.keys(RESPONSES).forEach((name, i) => {
    const action = definitionOf(name).action as HttpAction
    const request = { target: action.target, method: action.method, path: action.path, headers: action.headers, body: action.body, acceptStatus: action.acceptStatus }
    db.prepare("INSERT INTO hooks (id, version, enabled, after_event_id, active_since, created_at, updated_at) VALUES (?, 1, 1, 0, 0, 0, 0)").run(name)
    db.prepare("INSERT INTO hook_versions (hook_id, version, definition, created_at) VALUES (?, 1, ?, 0)").run(name, JSON.stringify(definitionOf(name)))
    db.prepare(
      "INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, request, created_at, updated_at) VALUES (?, ?, 1, ?, 0, 'pending', 0, 3, ?, ?, ?, 0, 0)",
    ).run(`${name}:1`, name, i, NOW - 10 + i, NOW + HOUR, JSON.stringify(request))
  })
  const batches: Statement[][] = []
  const sent: object[] = []
  const deps: HookDeps = {
    targets: { notify: { origin: "https://notify.example.com" } },
    secrets: { notify: { token: "t-0123" } },
    readers: {},
    boundaries: {},
    fetch: async (url, init) => {
      const headers = Object.fromEntries([...(new Headers(init.headers) as unknown as Iterable<[string, string]>)])
      sent.push({ url, method: init.method, headers, body: init.body, redirect: init.redirect })
      return RESPONSES[new URL(url).pathname.slice(1)]()
    },
    now: () => NOW,
    log: () => {},
  }
  await sendDue({ batch: (statements) => (batches.push(statements), exec.batch(statements)) }, deps)
  const rows = db.query("SELECT * FROM executions ORDER BY id").all()
  // 取る文の RETURNING は読む列だけなので比べない
  const written = batches.map((statements) => statements.map(({ sql, params }) => ({ sql: sql.startsWith("UPDATE executions SET status = 'sending'") ? sql.split("\nRETURNING ")[0] : sql, params })))
  return JSON.parse(JSON.stringify({ batches: written, sent, rows })) as typeof before
}

// 記録は SENDS_PER_TICK が8の版で取った。6にした後は、5件を送った後に空振りする取る文が、3つの送り手で3回から1回に減る（docs/design/phase-5-ai.md の12章）
const RECORDED_SENDS_PER_TICK = 8

// 記録の後に #55 で2つの文を変えた。Hook の上限を読む文に paused_until の列を足した。429 の結果の batch の、同じ Hook の pending を paused_until へ送る文を、期限の時刻に止め置く文に替えた。どちらも値は変えていない
const READ_LIMITS = "SELECT h.id, json_extract(v.definition, '$.policy.maxPerHour') AS max_per_hour"
const SHIFTED = "UPDATE executions SET due_at = ?1"
const HELD = "UPDATE executions SET due_at = expires_at"
// #152 で、期限の来た track の無い実行を execution.expired の Event にする文を、expired にする文の直前に足した。この記録には期限の来た行が無いので、何も書かない
const EXPIRED_EVENT = "INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth)\nSELECT 'execution', 'execution.expired'"
const EXPIRING = "UPDATE executions SET status = 'expired'"

test("track の無い Hook では、送信の段の batch の数、書く文と値、送る要求、残る行が、track を読む前の版（main の 876f080）と同じ", async () => {
  const fewer = RECORDED_SENDS_PER_TICK - SENDS_PER_TICK
  const dropped = before.batches.slice(before.batches.length - fewer)
  expect(dropped.map((statements) => statements.map(({ sql }) => sql.startsWith("UPDATE executions SET status = 'sending'")))).toEqual(Array(fewer).fill([true]))
  const after = await sendEach()
  const now = (start: string) => after.batches.flat().filter(({ sql }) => sql.startsWith(start))
  const then = (start: string) => before.batches.flat().filter(({ sql }) => sql.startsWith(start))
  expect([now(READ_LIMITS).length, then(READ_LIMITS).length, now(HELD).length, then(SHIFTED).length]).toEqual([1, 1, 1, 1])
  expect([now(EXPIRED_EVENT).map((s) => s.params), then(EXPIRED_EVENT).length, then(EXPIRING).length]).toEqual([[[NOW]], 0, 1])
  expect(now(READ_LIMITS)[0].sql).toBe(then(READ_LIMITS)[0].sql.replace(" AS max_per_hour\n", " AS max_per_hour, h.paused_until\n"))
  const replaced = { [then(READ_LIMITS)[0].sql]: now(READ_LIMITS)[0].sql }
  const recorded = before.batches
    .slice(0, before.batches.length - fewer)
    .map((statements) =>
      statements.flatMap((s) => [
        ...(s.sql.startsWith(EXPIRING) ? now(EXPIRED_EVENT) : []),
        s.sql.startsWith(SHIFTED) ? { sql: now(HELD)[0].sql, params: s.params } : { sql: replaced[s.sql] ?? s.sql, params: s.params },
      ]),
    )
  expect(after).toEqual({ ...before, batches: recorded })
})
