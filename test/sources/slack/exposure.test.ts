import type { Database } from "bun:sqlite"
import { beforeAll, expect, test } from "bun:test"
import { tryHook } from "../../../src/core/hooks/try"
import type { HookDefinition } from "../../../src/core/hooks/types"
import { ingest } from "../../../src/core/intake"
import type { Executor, Json } from "../../../src/core/types"
import { hookDeps } from "../../../src/server/hook-env"
import { repoNames } from "../../../src/server/repos"
import { githubIdFromUrl } from "../../../src/sources/github/url"
import { readers } from "../../../src/sources/registry"
import { slackAdapter } from "../../../src/sources/slack/adapter"
import { slackRules } from "../../../src/sources/slack/boundary"
import { migratedExecutor } from "../../helpers/sqlite"
import { callback, changed, CHANNEL, deletedEvent, posted, rateLimited, SECRET, signed, T0 } from "./fake-slack"

// test/sources/exposure.test.ts と同じ形で、Slack の Adapter が書いた Event と Resource から、Hook が送る要求に何が入るかを見る
const SOURCE = { id: "slack", kind: "slack" as const, credential: "default", retentionDays: 90, workspace: "example", channels: [CHANNEL], includeBots: false }

/** 既定では、要求のどこにも出てはいけない文。本文と、本文の中の URL */
const PRIVATE = ["ひみつ", "vendor.example"]
/** 残してもいけない文。人の名前とファイル */
const NEVER_KEPT = ["Alice", "secret.pdf"]

let db: Database
let exec: Executor
let events: { id: number; type: string }[]

beforeAll(async () => {
  ;({ db, exec } = migratedExecutor())
  const resourceIdFromUrl = (url: string) => githubIdFromUrl(url, { names: repoNames(""), allowed: new Set(["example"]) })
  const adapter = slackAdapter({ ...SOURCE, expose: [] }, { credential: { ok: true, value: { signingSecret: SECRET } }, resourceIdFromUrl, now: () => T0 })
  const deliver = async (body: { [key: string]: Json }) => expect(await ingest(adapter, signed(JSON.stringify(body)), undefined, exec, T0)).toEqual({ status: 200, body: { ok: true, stored: true } })
  const text = "ひみつの本文 <https://vendor.example/x|見て> <https://github.com/example/repo/issues/1>"
  await deliver(callback(posted({ text, thread_ts: "1355517000.000001", user_profile: { real_name: "Alice" }, files: [{ id: "F0123456789", name: "secret.pdf" }] })))
  await deliver(callback(changed({ message: { type: "message", user: "U123ABC456", text: "ひみつの本文（直した）", ts: "1355517523.000005", edited: { user: "U123ABC456", ts: "1358878755.000001" } } })))
  await deliver(callback(posted({ text: "ひみつの別の本文", ts: "1355517600.000001", event_ts: "1355517600.000001" })))
  await deliver(callback(deletedEvent({ deleted_ts: "1355517600.000001", ts: "1358878800.000001", previous_message: { type: "message", user: "U123ABC456", text: "ひみつの別の本文", ts: "1355517600.000001" } })))
  await deliver(rateLimited())
  events = db.query("SELECT id, type FROM observation_events WHERE source = 'slack' ORDER BY id").all() as typeof events
})

async function requestOf(event: (typeof events)[number], body: Json, expose: string[] = []) {
  const definition: HookDefinition = { name: "example", trigger: { event: event.type }, conditions: [], action: { type: "http", target: "notify", method: "POST", path: "/m", body } }
  const env = { DB: null as unknown as D1Database, HOOK_TARGETS: '{"notify":{"origin":"https://notify.example.com"}}', SOURCES: JSON.stringify([{ ...SOURCE, expose }]) }
  const [result] = await tryHook(exec, hookDeps(env, readers), { id: "h_1", definition }, event.id)
  return result
}

const ALWAYS = [...["id", "type", "source", "deduplicationKey", "resourceId", "occurredAt", "receivedAt"].map((n) => `event.${n}`), ...["id", "type", "externalId", "state", "createdAt", "updatedAt"].map((n) => `resource.${n}`)]
const TREES = ["event.before", "event.after", "event.payload", "resource.data"]
const FIELDS = [...slackRules.map((r) => r.path), "event.payload.files", "resource.data.files", "resource.title"]

/** Event か Resource に値のある path */
const present = async (event: (typeof events)[number], paths: string[]) => {
  const everything = { slack: { rules: [{ path: "**", exposed: true, untrusted: false }], expose: [] } }
  const found: string[] = []
  for (const path of paths) {
    const deps = { ...hookDeps({ DB: null as unknown as D1Database }, readers), boundaries: everything }
    const definition: HookDefinition = { name: "example", trigger: { event: event.type }, conditions: [], action: { type: "http", target: "notify", method: "POST", path: "/m", body: `{{${path}}}` } }
    const [{ request }] = await tryHook(exec, deps, { id: "h_1", definition }, event.id)
    if (request && request.body !== null) found.push(path)
  }
  return found
}

test("見る Event は、Adapter が書いた投稿、編集、削除と上限の知らせ。本文は残り、名前とファイルは残らない", () => {
  expect(events.map((e) => e.type)).toEqual(["slack.message.received", "slack.message.edited", "slack.message.received", "slack.message.deleted", "slack.delivery.rate_limited"])
  const stored = JSON.stringify([db.query("SELECT * FROM observation_events").all(), db.query("SELECT * FROM resources").all()])
  for (const text of PRIVATE) expect([text, stored.includes(text)]).toEqual([text, true])
  for (const text of NEVER_KEPT) expect([text, stored.includes(text)]).toEqual([text, false])
})

test("既定では、本文を木ごと差し込んでも出さない。出す値には印を付けない", async () => {
  for (const event of events) {
    const values = await present(event, [...ALWAYS, ...FIELDS.filter((p) => slackRules.some((r) => r.path === p && r.exposed))])
    expect(values.length).toBeGreaterThan(event.type === "slack.delivery.rate_limited" ? 5 : 10)
    const bodies: Json[] = [Object.fromEntries(values.map((p) => [p, `{{${p}}}`])), ...(await present(event, TREES)).map((tree) => `{{${tree}}}`)]
    const results = await Promise.all(bodies.map((body) => requestOf(event, body)))
    for (const { request, error } of results) if (request === null) expect(error).toContain("の決まりで出さない")
    expect(results.filter(({ request }) => request !== null).length).toBeGreaterThanOrEqual(1)
    for (const text of PRIVATE) expect([event.type, text, JSON.stringify(results.map((r) => r.request)).includes(text)]).toEqual([event.type, text, false])
    for (const { request } of results) if (request) expect(request).not.toHaveProperty("untrusted")
  }
})

test("本文は、1つずつ差し込むと失敗になり、expose に書くと出て、未信頼の印が付く", async () => {
  const seen = new Set<string>()
  for (const event of events) {
    for (const rule of slackRules.filter((r) => !r.exposed)) {
      if ((await present(event, [rule.path])).length === 0) continue
      seen.add(rule.path)
      expect(await requestOf(event, { v: `{{${rule.path}}}` })).toMatchObject({ request: null, error: `${rule.path} は、source slack の決まりで出さない。出すなら、設定の sources の expose に書く` })
      const { request } = await requestOf(event, { v: `{{${rule.path}}}`, id: "{{event.id}}" }, [rule.path])
      expect([rule.path, request?.untrusted]).toEqual([rule.path, ["/v"]])
    }
  }
  expect([...seen].sort()).toEqual(slackRules.filter((r) => !r.exposed).map((r) => r.path).sort())
})

test("expose で本文を出しても、ほかの出さない値は出ず、木で出すと本文だけに印が付く", async () => {
  const edited = events.find((e) => e.type === "slack.message.edited")!
  const { request } = await requestOf(edited, { text: "{{event.payload.text}}", whole: "{{event.payload}}", data: "{{resource.data.text}}" }, ["event.payload.text"])
  expect(request).toBeNull()
  const both = await requestOf(edited, { text: "{{event.payload.text}}", whole: "{{event.payload}}", data: "{{resource.data.text}}" }, ["event.payload.text", "resource.data.text"])
  expect(both.request).toMatchObject({ body: { text: "ひみつの本文（直した）", whole: { text: "ひみつの本文（直した）", channel: CHANNEL, ts: "1355517523.000005" }, data: "ひみつの本文（直した）" }, untrusted: ["/text", "/whole", "/data"] })
  const deleted = events.find((e) => e.type === "slack.message.deleted")!
  const gone = await requestOf(deleted, { whole: "{{event.payload}}", data: "{{resource.data}}" }, ["event.payload.text", "resource.data.text"])
  expect(JSON.stringify(gone)).not.toContain("ひみつ")
})
