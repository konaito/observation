import { describe, expect, test } from "bun:test"
import { parseDefinition } from "../../../src/core/hooks/definition"

const targets = { notify: { origin: "https://notify.example.com" } }

const bugLabel = {
  name: "bugラベルを知らせる",
  trigger: { event: "github.issue.labeled" },
  conditions: [
    { path: "event.payload.label.name", op: "eq", value: "bug", ignoreCase: true },
    {
      any: [
        { path: "event.payload.repository.full_name", op: "eq", value: "example/app" },
        { path: "event.payload.repository.full_name", op: "eq", value: "example/site" },
      ],
    },
  ],
  action: {
    type: "http",
    target: "notify",
    method: "POST",
    path: "/messages",
    headers: { authorization: "Bearer {{secret.token}}" },
    body: { text: "{{event.after.title}}", number: "{{event.payload.issue.number}}" },
  },
  policy: { maxPerHour: 20, maxAttempts: 3 },
}

const minimal = { name: "a", trigger: { event: "test.thing.updated" }, conditions: [], action: { type: "http", target: "notify", method: "POST", path: "/m" } }

const parse = (over: object, action: object = {}) => parseDefinition({ ...minimal, ...over, action: { ...minimal.action, ...action } }, targets)

const wrongAt = (over: object, action: object = {}) => {
  const result = parse(over, action)
  return result.ok ? [] : result.errors.map((e) => e.path)
}

const condition = (over: object) => ({ conditions: [{ path: "event.type", op: "eq", value: "x", ...over }] })

describe("通る定義", () => {
  test("設計の例と、4つの要素だけの定義", () => {
    expect(parseDefinition(bugLabel, targets)).toEqual({ ok: true, value: bugLabel as never })
    expect(parseDefinition(minimal, targets)).toEqual({ ok: true, value: minimal as never })
  })

  test("時間を置く形、時刻で動かす形、Hook が止まったら知らせる形", () => {
    const resource = [
      { path: "resource.state", op: "eq", value: "open" },
      { path: "resource.detail.assignees", op: "empty" },
    ]
    expect(wrongAt({ trigger: { event: ["a.b", "c.d"], delayMinutes: 43_200 }, conditions: resource })).toEqual([])
    expect(wrongAt({ trigger: { schedule: { cron: "0 9 * * 1-5", timezone: "Asia/Tokyo" } } })).toEqual([])
    expect(wrongAt({ trigger: { event: "hook.stopped" } }, { body: { text: "Hookが止まった: {{event.after.name}}（{{event.after.reason}}）", id: "{{hook.id}} {{hook.name}} {{execution.id}}" } })).toEqual([])
  })
})

describe("知らないキーは、どの段でも断る", () => {
  test.each([
    [{ condition: [] }, {}, "condition"],
    [{ trigger: { event: "a", delayMinute: 5 } }, {}, "trigger.delayMinute"],
    [{ trigger: { schedule: { cron: "0 9 * * *", timezone: "UTC", tz: "UTC" } } }, {}, "trigger.schedule.tz"],
    [condition({ ignorecase: true }), {}, "conditions.0.ignorecase"],
    [{ conditions: [{ any: [{ path: "event.type", op: "exists" }], all: [] }] }, {}, "conditions.0.all"],
    [{ policy: { maxPerDay: 1 } }, {}, "policy.maxPerDay"],
    [{}, { url: "https://example.com" }, "action.url"],
    [JSON.parse('{"__proto__":{}}') as object, {}, "__proto__"],
  ])("%j %j", (over, action, path) => {
    const input = { ...minimal, action: { ...minimal.action, ...action } }
    for (const [key, value] of Object.entries(over)) Object.defineProperty(input, key, { value, enumerable: true, configurable: true })
    const result = parseDefinition(input, targets)
    expect(result.ok ? [] : result.errors).toEqual([{ path, message: "知らないキー" }])
  })
})

describe("断る値", () => {
  test.each([
    ["オブジェクトでない", null, [""]],
    ["配列", [], [""]],
    ["無い", undefined, [""]],
    ["空", {}, ["name", "trigger", "conditions", "action"]],
  ])("%s", (_, input, paths) => {
    const result = parseDefinition(input, targets)
    expect(result.ok ? [] : result.errors.map((e) => e.path)).toEqual(paths)
  })

  test.each([
    [{ name: " " }, "name"],
    [{ trigger: {} }, "trigger"],
    [{ trigger: { event: "a", schedule: { cron: "0 9 * * *", timezone: "UTC" } } }, "trigger"],
    [{ trigger: { event: [] } }, "trigger.event"],
    [{ trigger: { event: Array(11).fill("a") } }, "trigger.event"],
    [{ trigger: { event: ["a", 1] } }, "trigger.event.1"],
    [{ trigger: { event: "schedule.triggered" } }, "trigger.event"],
    [{ trigger: { event: "a", delayMinutes: 0 } }, "trigger.delayMinutes"],
    [{ trigger: { event: "a", delayMinutes: 43_201 } }, "trigger.delayMinutes"],
    [{ trigger: { event: "a", delayMinutes: 1.5 } }, "trigger.delayMinutes"],
    [{ trigger: { schedule: { cron: "0 9 * * *", timezone: "UTC" }, delayMinutes: 5 } }, "trigger.delayMinutes"],
    [{ conditions: {} }, "conditions"],
    [{ conditions: [{ any: [] }] }, "conditions.0.any"],
    [{ conditions: [{ any: [{ any: [{ path: "event.type", op: "exists" }] }] }] }, "conditions.0.any.0.any"],
    [condition({ op: "matches" }), "conditions.0.op"],
    [condition({ op: "constructor" }), "conditions.0.op"],
    [condition({ not: "true" }), "conditions.0.not"],
    [condition({ ignoreCase: 1 }), "conditions.0.ignoreCase"],
    [condition({ value: undefined }), "conditions.0.value"],
    [condition({ op: "exists" }), "conditions.0.value"],
    [condition({ op: "in", value: "x" }), "conditions.0.value"],
    [condition({ op: "gt", value: true }), "conditions.0.value"],
    [{ policy: { maxPerHour: 0 } }, "policy.maxPerHour"],
    [{ policy: { maxPerHour: 301 } }, "policy.maxPerHour"],
    [{ policy: { maxAttempts: 4 } }, "policy.maxAttempts"],
    [{ policy: 1 }, "policy"],
  ] as [object, string][])("%j", (over, path) => {
    expect(wrongAt(over)).toContain(path)
  })

  test.each(["type", "event", "event.", "event..type", "event.typo", "event.depth", "event.type.length", "event.constructor", "event.__proto__", "resource", "resource.source", "resource.labels", "hook.id", "execution.id", "secret.token", "event.after.a b", 1])("条件の path が %j", (path) => {
    expect(wrongAt(condition({ path }))).toEqual(["conditions.0.path"])
  })

  test.each([
    [{ type: "mail" }, "action.type"],
    [{ target: "other" }, "action.target"],
    [{ target: "constructor" }, "action.target"],
    [{ target: "__proto__" }, "action.target"],
    [{ method: "HEAD" }, "action.method"],
    [{ method: "GET", body: {} }, "action.body"],
    [{ path: "messages" }, "action.path"],
    [{ path: "//evil.example.com/a" }, "action.path"],
    [{ path: "/\\evil.example.com/a" }, "action.path"],
    [{ path: "/a/../b" }, "action.path"],
    [{ path: "/a/%2E%2e/b" }, "action.path"],
    [{ path: "/a b" }, "action.path"],
    [{ path: "/a/{{secret.token}}" }, "action.path"],
    [{ path: "/a/{{event.typo}}" }, "action.path"],
    [{ body: { a: ["{{secret.token}}"] } }, "action.body.a.0"],
    [{ body: "{{ event.type }}" }, "action.body"],
    [{ body: "{{event.type}" }, "action.body"],
    [{ body: "{{event.type}} {{#each}}" }, "action.body"],
    [{ body: { "{{event.type}}": 1 } }, "action.body.{{event.type}}"],
    [{ headers: [] }, "action.headers"],
    [{ headers: { "x-a": 1 } }, "action.headers.x-a"],
    [{ headers: { "x a": "1" } }, "action.headers.x a"],
    [{ headers: { Host: "a" } }, "action.headers.Host"],
    [{ headers: { "content-length": "1" } }, "action.headers.content-length"],
    [{ headers: { "X-Observation-Untrusted": "" } }, "action.headers.X-Observation-Untrusted"],
    [{ headers: { COOKIE: "a=1" } }, "action.headers.COOKIE"],
    [{ headers: { "x-a": "a\r\nb: c" } }, "action.headers.x-a"],
    [{ headers: { "x-a": "{{secret.a.b}}" } }, "action.headers.x-a"],
    [{ headers: { "x-a": "{{secret}}" } }, "action.headers.x-a"],
    [{ headers: { "x-a": "{{secret.{{event.type}}}}" } }, "action.headers.x-a"],
    [{ acceptStatus: 409 }, "action.acceptStatus"],
    [{ acceptStatus: [409, 99] }, "action.acceptStatus.1"],
  ])("action の %j", (action, path) => {
    expect(wrongAt({}, action)).toEqual([path])
  })

  test("誤りは全部を一度に返す", () => {
    expect(wrongAt({ name: "", trigger: {}, conditions: [{ path: "x", op: "y" }], policy: { maxAttempts: 9 } }, { target: "other", method: "X" })).toEqual([
      "name",
      "trigger",
      "conditions.0.path",
      "conditions.0.op",
      "action.target",
      "action.method",
      "policy.maxAttempts",
    ])
  })
})

describe("大きさ", () => {
  test("条件は any の中も数えて20個まで", () => {
    const c = { path: "event.type", op: "exists" }
    expect(wrongAt({ conditions: [...Array(18).fill(c), { any: [c, c] }] })).toEqual([])
    expect(wrongAt({ conditions: [...Array(19).fill(c), { any: [c, c] }] })).toEqual(["conditions"])
  })

  test("16KB まで。バイトで数える", () => {
    const base = new TextEncoder().encode(JSON.stringify({ ...minimal, name: "" })).length
    expect(wrongAt({ name: "a".repeat(16 * 1024 - base) })).toEqual([])
    expect(wrongAt({ name: "a".repeat(16 * 1024 - base + 1) })).toEqual([""])
    expect(wrongAt({ name: "題".repeat(6_000) })).toEqual([""])
  })

  test("16KB に収まるいちばん深い body でも投げない", () => {
    const depth = 8_000
    const input = `{"name":"a","trigger":{"event":"a"},"conditions":[],"action":{"type":"http","target":"notify","method":"POST","path":"/m","body":${"[".repeat(depth)}${"]".repeat(depth)}}}`
    expect(() => parseDefinition(JSON.parse(input), targets)).not.toThrow()
  })
})

describe("trigger.schedule", () => {
  const schedule = (cron: string, timezone: string | null = "UTC") => wrongAt({ trigger: { schedule: timezone === null ? { cron } : { cron, timezone } } })

  test.each(["*/5 * * * *", "0 9 * * 1-5", "0 0 29 2 *", "0,30 * * * *"])("%s は通る", (cron) => {
    expect(schedule(cron)).toEqual([])
  })

  test.each(["* * * * *", "*/4 * * * *", "*/7 * * * *", "0,3 9 * * *", "61 * * * *", "0 0 30 2 *", "@daily", "0 0 9 * * *", "2026-12-25T00:00:00", "a b c d e"])("%s は断る", (cron) => {
    expect(schedule(cron)).toEqual(["trigger.schedule"])
  })

  test("timezone は必ず書く。知らない名前は断る", () => {
    expect(schedule("0 9 * * *", null)).toEqual(["trigger.schedule.timezone"])
    expect(schedule("0 9 * * *", "")).toEqual(["trigger.schedule.timezone"])
    expect(schedule("0 9 * * *", "Asia/Tokio")).toEqual(["trigger.schedule"])
    expect(schedule("", "UTC")).toEqual(["trigger.schedule.cron"])
  })
})
