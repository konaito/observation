import type { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Boundaries } from "../../../src/core/boundary"
import { dispatch, prepareWaiting } from "../../../src/core/hooks/dispatch"
import { runHook } from "../../../src/core/hooks/store"
import { tryHook } from "../../../src/core/hooks/try"
import type { HookDefinition, HookDeps, PreparedRequest } from "../../../src/core/hooks/types"
import { migratedExecutor } from "../../helpers/sqlite"

const NOW = 1_800_000_000_000
const MINUTE = 60_000
const SECRET_SUBJECT = "ひみつの件名"

const boundaries: Boundaries = {
  mail: {
    rules: [
      { path: "event.payload.id", exposed: true, untrusted: false },
      { path: "event.payload.subject", exposed: false, untrusted: true },
      { path: "resource.title", exposed: false, untrusted: true },
      { path: "resource.url", exposed: true, untrusted: false },
    ],
    expose: [],
  },
  result: { rules: [{ path: "**", exposed: true, untrusted: true }], expose: [] },
}

const definitionOf = (body: string, over: Partial<HookDefinition> = {}): HookDefinition => ({
  name: "example",
  trigger: { event: ["mail.thread.received", "result.done"] },
  // 出さない値も、条件では読める
  conditions: [{ path: "resource.title", op: "contains", value: "ひみつ" }],
  action: { type: "http", target: "notify", method: "POST", path: "/m", body: { v: body } },
  ...over,
})

const depsOf = (given: Boundaries = boundaries, now = NOW): HookDeps => ({
  targets: { notify: { origin: "https://notify.example.com" } },
  secrets: {},
  readers: {},
  boundaries: given,
  fetch: () => Promise.reject(new Error("送らない")),
  now: () => now,
  log: () => {},
})

function world(definition: HookDefinition, source = "mail") {
  const { db, exec } = migratedExecutor()
  db.prepare("INSERT INTO hooks (id, version, enabled, after_event_id, active_since, created_at, updated_at) VALUES ('h_1', 1, 1, 0, 0, 0, 0)").run()
  db.prepare("INSERT INTO hook_versions (hook_id, version, definition, created_at) VALUES ('h_1', 1, ?, 0)").run(JSON.stringify(definition))
  db.prepare("INSERT INTO resources (id, source, type, external_id, title, url, state, data, updated_at, observed_at) VALUES ('mail:t1', 'mail', 'thread', 't1', ?, 'https://example.com/t1', 'unread', '{}', 0, 0)").run(SECRET_SUBJECT)
  db.prepare("INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at, payload) VALUES (?, ?, 'k1', 'mail:t1', ?, ?, ?)").run(source, source === "mail" ? "mail.thread.received" : "result.done", NOW, NOW, JSON.stringify({ id: "m1", subject: SECRET_SUBJECT }))
  return { db, exec }
}

type Made = { request: PreparedRequest | null; error: string | null }
const executionOf = (db: Database): Made => {
  const row = db.query("SELECT request, error FROM executions").get() as { request: string | null; error: string | null }
  return { request: row.request === null ? null : (JSON.parse(row.request) as PreparedRequest), error: row.error }
}

/** Hook の要求を作る入口の全部 */
const ENTRIES: [name: string, make: (definition: HookDefinition, given?: Boundaries, source?: string) => Promise<Made>][] = [
  [
    "すぐの発火",
    async (definition, given, source) => {
      const { db, exec } = world(definition, source)
      await dispatch(exec, depsOf(given))
      return executionOf(db)
    },
  ],
  [
    "delayMinutes の後",
    async (definition, given, source) => {
      const { db, exec } = world({ ...definition, trigger: { ...definition.trigger, delayMinutes: 1 } as HookDefinition["trigger"] }, source)
      await dispatch(exec, depsOf(given))
      expect(executionOf(db)).toEqual({ request: null, error: null })
      await prepareWaiting(exec, depsOf(given, NOW + MINUTE))
      return executionOf(db)
    },
  ],
  [
    "試す",
    async (definition, given, source) => {
      const [{ request, error }] = await tryHook(world(definition, source).exec, depsOf(given), { id: "h_1", definition }, 1)
      return { request, error }
    },
  ],
  [
    "明示して動かす",
    async (definition, given, source) => {
      const started = await runHook(world(definition, source).exec, depsOf(given), "h_1", 1)
      return started.ok ? { request: started.execution.request && JSON.parse(started.execution.request), error: started.execution.error } : { request: null, error: started.error.replace("要求を組み立てられない: ", "") }
    },
  ],
]

test.each(ENTRIES)("%s: 出さない値を差し込む Hook は、値が無いのとは別の理由で組み立てない", async (_, make) => {
  for (const path of ["event.payload.subject", "resource.title"]) {
    expect(await make(definitionOf(`{{${path}}}`))).toEqual({ request: null, error: `${path} は、source mail の決まりで出さない。出すなら、設定の sources の expose に書く` })
  }
  expect(await make(definitionOf("{{event.payload.missing}}"))).toEqual({ request: null, error: "event.payload.missing の値が無い" })
})

test.each(ENTRIES)("%s: 木ごと差し込むと、出さない値を除いた残りになる", async (_, make) => {
  const { request } = await make(definitionOf("{{event.payload}}"))
  expect(request?.body).toEqual({ v: { id: "m1" } })
  expect(JSON.stringify(request)).not.toContain(SECRET_SUBJECT)
})

test.each(ENTRIES)("%s: expose に書いた値は、印を付けて出す", async (_, make) => {
  const given = { ...boundaries, mail: { ...boundaries.mail, expose: ["event.payload.subject"] } }
  expect((await make(definitionOf("件名: {{event.payload.subject}}"), given)).request).toMatchObject({ body: { v: `件名: ${SECRET_SUBJECT}` }, untrusted: ["/v"] })
})

test.each(ENTRIES)("%s: 決まりの渡し忘れは、source の名前の入った失敗になる", async (_, make) => {
  expect(await make(definitionOf("{{event.payload.id}}"), {})).toEqual({ request: null, error: "event.payload.id を出さない。source mail の境界の決まりが無い" })
})

test.each(ENTRIES)("%s: 別の source の Resource を指す Event では、Resource の値を Resource の source の決まりで決める", async (_, make) => {
  expect((await make(definitionOf("{{event.payload.subject}} {{resource.url}}"), undefined, "result")).request).toMatchObject({ body: { v: `${SECRET_SUBJECT} https://example.com/t1` }, untrusted: ["/v"] })
  expect(await make(definitionOf("{{resource.title}}"), undefined, "result")).toEqual({ request: null, error: "resource.title は、source mail の決まりで出さない。出すなら、設定の sources の expose に書く" })
})

test("境界を通さずに要求を組み立てる所が無い", () => {
  const src = join(import.meta.dir, "../../../src")
  const calls = (readdirSync(src, { recursive: true }) as string[])
    .filter((f) => /\.tsx?$/.test(f))
    .flatMap((f) => [...readFileSync(join(src, f), "utf8").matchAll(/(?<![\w.])prepare\(/g)].map(() => f))
  // 組み立てる関数そのものと、prepareWithin の中の1回
  expect(calls).toEqual(["core/hooks/template.ts", "core/hooks/template.ts"])
})
