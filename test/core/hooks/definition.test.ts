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

const parse = (over: object, action: object = {}) => parseDefinition({ ...minimal, ...over, action: { ...minimal.action, ...action } }, targets, null)

const wrongAt = (over: object, action: object = {}) => {
  const result = parse(over, action)
  return result.ok ? [] : result.errors.map((e) => e.path)
}

const condition = (over: object) => ({ conditions: [{ path: "event.type", op: "eq", value: "x", ...over }] })

describe("通る定義", () => {
  test("設計の例と、4つの要素だけの定義", () => {
    expect(parseDefinition(bugLabel, targets, null)).toEqual({ ok: true, value: bugLabel as never })
    expect(parseDefinition(minimal, targets, null)).toEqual({ ok: true, value: minimal as never })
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

describe("path の秘密の値", () => {
  test.each(["/api/webhooks/{{secret.discord_id}}/{{secret.discord-token}}", "/{{secret.token}}", "/bot{{secret.token}}/send?chat={{event.resourceId}}", "/send?key={{secret.token}}"])("%s を登録できる", (path) => {
    expect(parse({}, { path })).toEqual({ ok: true, value: { ...minimal, action: { ...minimal.action, path } } as never })
  })

  test("body の {{secret.…}} は、path に書けるようになっても断る", () => {
    expect(parse({}, { path: "/a/{{secret.token}}", body: { a: "{{secret.token}}" } })).toEqual({ ok: false, errors: [{ path: "action.body.a", message: "{{secret.<名前>}} は path と headers にだけ書ける" }] })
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
    const result = parseDefinition(input, targets, null)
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
    const result = parseDefinition(input, targets, null)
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
    [{ path: "/a/{{secret.a.b}}" }, "action.path"],
    [{ path: "/a/{{secret}}" }, "action.path"],
    [{ path: "/a/{{secret.}}" }, "action.path"],
    [{ path: "/a/{{ secret.token }}" }, "action.path"],
    [{ path: "{{secret.token}}/a" }, "action.path"],
    [{ path: "/{{secret.token}}/../a" }, "action.path"],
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

const track = {
  id: "run.id",
  path: "/api/runs/{{run.id}}",
  state: ["run.error.kind", "run.state"],
  states: { queued: ["queued"], running: ["starting", "running"], needs_input: ["needs-input"], succeeded: ["done"], failed: ["failed"], cancelled: ["cancelled"] },
  url: "run.threadUrl",
  artifactUrls: ["run.prUrl"],
  question: "run.error.message",
  error: "run.error.message",
}
const errorsOf = (over: object, action: object = {}) => {
  const result = parse(over, action)
  return result.ok ? [] : result.errors
}
const checked = (over: object, action: object = {}) => errorsOf(over, action).map((e) => e.path)

describe("action.track の検査", () => {
  const trackErrors = (over: object) => checked({}, { track: { ...track, ...over } })

  test("設計の例と、必須のキーだけの形は、誤りが無い", () => {
    const { id, path, states } = track
    expect(trackErrors({})).toEqual([])
    expect(trackErrors({ errorCode: "run.error.code", retryAt: "run.error.resetAt" })).toEqual([])
    expect(checked({}, { track: { id, path, state: "status", states: { succeeded: ["true"], failed: ["1"] } } })).toEqual([])
    expect(trackErrors({ path: "/a/{{run.id}}/b?again={{run.id}}", state: Array.from({ length: 5 }, (_, i) => `s.${i}`), artifactUrls: Array(10).fill("a.0.url"), states })).toEqual([])
  })

  test("必須のキーが無ければ、全部を一度に返す", () => {
    expect(checked({}, { track: {} })).toEqual(["id", "path", "state", "states"].map((k) => `action.track.${k}`))
    expect(trackErrors({ states: {} })).toEqual(["action.track.states.succeeded", "action.track.states.failed"])
    expect(trackErrors({ states: { succeeded: ["done"] } })).toEqual(["action.track.states.failed"])
  })

  test.each([
    [{ id: "" }, "id"],
    [{ id: "run..id" }, "id"],
    [{ id: "{{run.id}}" }, "id"],
    [{ id: ["run.id"] }, "id"],
    [{ path: "/api/runs" }, "path"],
    [{ path: "/api/runs/{{ run.id }}" }, "path"],
    [{ path: "/api/runs/{{run.id}" }, "path"],
    [{ path: "/api/{{event.after.title}}/{{run.id}}" }, "path"],
    [{ path: "/api/{{secret.token}}/{{run.id}}" }, "path"],
    [{ path: "api/runs/{{run.id}}" }, "path"],
    [{ path: "//evil.example.com/{{run.id}}" }, "path"],
    [{ path: "/api/../{{run.id}}" }, "path"],
    [{ path: 1 }, "path"],
    [{ state: [] }, "state"],
    [{ state: Array(6).fill("run.state") }, "state"],
    [{ state: ["run.state", ""] }, "state.1"],
    [{ states: [] }, "states"],
    [{ states: { ...track.states, unknown: ["lost"] } }, "states.unknown"],
    [{ states: { ...track.states, done: ["done"] } }, "states.done"],
    [{ states: { ...track.states, queued: [] } }, "states.queued"],
    [{ states: { ...track.states, queued: "queued" } }, "states.queued"],
    [{ states: { ...track.states, queued: [true] } }, "states.queued.0"],
    [{ states: { ...track.states, failed: ["failed", "done"] } }, "states.failed.1"],
    [{ states: { ...track.states, queued: ["queued", "queued"] } }, "states.queued.1"],
    [{ url: "" }, "url"],
    [{ question: null }, "question"],
    [{ error: "a b" }, "error"],
    [{ errorCode: "" }, "errorCode"],
    [{ retryAt: 5 }, "retryAt"],
    [{ artifactUrls: "run.prUrl" }, "artifactUrls"],
    [{ artifactUrls: Array(11).fill("run.prUrl") }, "artifactUrls"],
    [{ artifactUrls: ["run.prUrl", 1] }, "artifactUrls.1"],
    [{ every: 5 }, "every"],
  ])("%j", (over, path) => {
    expect(trackErrors(over)).toEqual([`action.track.${path}`])
  })

  test("オブジェクトでない track", () => {
    for (const value of [null, true, [], "run.id"]) expect(errorsOf({}, { track: value })).toContainEqual({ path: "action.track", message: "オブジェクトにする" })
  })
})

describe("policy の承認、確認、クールダウンの検査", () => {
  test.each([
    [{ approval: "true" }, "approval"],
    [{ approval: null }, "approval"],
    [{ review: 1 }, "review"],
    [{ cooldownMinutes: 0 }, "cooldownMinutes"],
    [{ cooldownMinutes: 1_441 }, "cooldownMinutes"],
    [{ cooldownMinutes: 1.5 }, "cooldownMinutes"],
  ])("%j", (policy, path) => {
    expect(checked({ policy }, { track })).toEqual([`policy.${path}`])
  })

  test("境目の値は通る", () => {
    for (const policy of [{ approval: true, review: true, cooldownMinutes: 1 }, { approval: false, review: false, cooldownMinutes: 1_440 }]) expect(checked({ policy }, { track })).toEqual([])
  })

  test("review は、終わりの分からない track の無い定義では断る", () => {
    expect(errorsOf({ policy: { review: true } })).toContainEqual({ path: "policy.review", message: "action.track の無い定義には書けない" })
    expect(checked({ policy: { review: false } })).toEqual([])
  })

  test("stopOnRunFailures は true か false で、true は track の無い定義では断る", () => {
    for (const value of [true, false]) expect(checked({ policy: { stopOnRunFailures: value } }, { track })).toEqual([])
    for (const value of ["true", 1, null]) expect(checked({ policy: { stopOnRunFailures: value } }, { track })).toEqual(["policy.stopOnRunFailures"])
    expect(errorsOf({ policy: { stopOnRunFailures: true } })).toContainEqual({ path: "policy.stopOnRunFailures", message: "action.track の無い定義には書けない" })
    expect(checked({ policy: { stopOnRunFailures: false } })).toEqual([])
  })

  test("時刻で決まった命令の run を頼み、run の失敗で止める定義が通る", () => {
    const scheduledRun = {
      name: "日報の送信の回",
      trigger: { schedule: { cron: "0 10,20 * * *", timezone: "Asia/Tokyo" } },
      conditions: [],
      action: {
        type: "http",
        target: "runner",
        method: "POST",
        path: "/api/runs",
        headers: {
          "cf-access-client-id": "{{secret.clientId}}",
          "cf-access-client-secret": "{{secret.clientSecret}}",
          authorization: "Bearer {{secret.token}}",
          "accept-language": "ja",
          "idempotency-key": "{{event.deduplicationKey}}",
        },
        body: { repo: "example/report", task: "send", source: "observation-schedule" },
        acceptStatus: [409],
        track: {
          id: "run.id",
          path: "/api/runs/{{run.id}}",
          state: ["run.error.kind", "run.state"],
          states: { queued: ["queued"], running: ["starting", "running"], succeeded: ["done"], failed: ["failed"], cancelled: ["cancelled"] },
          error: "run.error.message",
        },
      },
      policy: { maxPerHour: 2, stopOnRunFailures: true },
    }
    expect(parseDefinition(scheduledRun, { runner: { origin: "https://runner.example.com" } }, null)).toEqual({ ok: true, value: scheduledRun as never })
  })
})

describe("AI が真偽を答える条件（judge）の検査", () => {
  const judge = { question: "追加の見積もりを求めているか", fields: ["event.payload.subject", "event.payload.body"] }
  const semantic = { path: "judgment.match", op: "eq", value: true, judge }
  const errorsOf = (conditions: unknown[]) => {
    const result = parse({ conditions })
    return result.ok ? [] : result.errors
  }
  const wrong = (conditions: unknown[]) => errorsOf(conditions).map((e) => e.path)
  const withJudge = (over: object) => [{ ...semantic, judge: { ...judge, ...over } }]

  test("形の正しい条件は通る。設定の ai と鍵の有無は、定義の検査でなく API が見る", () => {
    expect(errorsOf([semantic])).toEqual([])
    expect(errorsOf([{ path: "event.type", op: "exists" }, semantic])).toEqual([])
    for (const fields of [["event.type"], ["event.payload"], Array.from({ length: 8 }, (_, i) => `resource.data.f${i}`)]) expect(errorsOf(withJudge({ fields }))).toEqual([])
    for (const question of ["a", "あ".repeat(500), "𠮷".repeat(500)]) expect(errorsOf(withJudge({ question }))).toEqual([])
  })

  test("2つ目の judge と、any の中の judge を断る", () => {
    expect(wrong([semantic, semantic])).toEqual(["conditions.1.judge"])
    expect(wrong([{ any: [semantic] }])).toEqual(["conditions.0.any.0.judge"])
    expect(errorsOf([{ any: [semantic, { path: "event.type", op: "exists" }] }]).length).toBeGreaterThan(0)
  })

  test.each([
    [{ ...semantic, path: "event.type" }, "conditions.0.path"],
    [{ ...semantic, path: "judgment.reason" }, "conditions.0.path"],
    [{ ...semantic, op: "empty", value: undefined }, "conditions.0.op"],
    [{ ...semantic, op: "exists" }, "conditions.0.op"],
    [{ ...semantic, value: false }, "conditions.0.value"],
    [{ ...semantic, value: "true" }, "conditions.0.value"],
    [{ ...semantic, value: undefined }, "conditions.0.value"],
    [{ ...semantic, not: true }, "conditions.0.not"],
    [{ ...semantic, not: false }, "conditions.0.not"],
    [{ ...semantic, ignoreCase: true }, "conditions.0.ignoreCase"],
    [{ ...semantic, judge: null }, "conditions.0.judge"],
    [{ ...semantic, judge: "x" }, "conditions.0.judge"],
    [{ ...semantic, judge: { ...judge, model: "x" } }, "conditions.0.judge.model"],
    [{ ...semantic, judge: { fields: judge.fields } }, "conditions.0.judge.question"],
    [{ ...semantic, judge: { ...judge, question: " " } }, "conditions.0.judge.question"],
    [{ ...semantic, judge: { ...judge, question: "あ".repeat(501) } }, "conditions.0.judge.question"],
    [{ ...semantic, judge: { question: "a" } }, "conditions.0.judge.fields"],
    [{ ...semantic, judge: { ...judge, fields: [] } }, "conditions.0.judge.fields"],
    [{ ...semantic, judge: { ...judge, fields: "event.type" } }, "conditions.0.judge.fields"],
    [{ ...semantic, judge: { ...judge, fields: Array.from({ length: 9 }, (_, i) => `event.payload.f${i}`) } }, "conditions.0.judge.fields"],
    [{ ...semantic, judge: { ...judge, fields: ["event.type", "event.type"] } }, "conditions.0.judge.fields.1"],
    ...["secret.token", "judgment.reason", "hook.name", "execution.id", "event.payload..a", "event", "payload.subject", 1, null].map((path): [object, string] => [{ ...semantic, judge: { ...judge, fields: [path] } }, "conditions.0.judge.fields.0"]),
  ])("%j は %s を断る", (condition, path) => {
    expect(wrong([condition])).toContain(path)
  })

  test("fields の path は、合わせて1,024バイトまで", () => {
    const room = 1_024 - JSON.stringify(["event.payload."]).length
    expect(wrong(withJudge({ fields: [`event.payload.${"a".repeat(room)}`] }))).toEqual([])
    expect(wrong(withJudge({ fields: [`event.payload.${"a".repeat(room + 1)}`] }))).toEqual(["conditions.0.judge.fields"])
    expect(wrong(withJudge({ fields: [`event.payload.${"<".repeat(Math.ceil(room / 6))}<`] }))).toEqual(["conditions.0.judge.fields"])
  })

  test("judgment. は、judge の無い条件にも、差し込みにも書けない", () => {
    expect(wrong([{ path: "judgment.match", op: "eq", value: true }])).toEqual(["conditions.0.path"])
    expect(wrongAt({}, { body: { text: "{{judgment.reason}}" } })).toEqual(["action.body.text"])
    expect(wrongAt({}, { headers: { "x-reason": "{{judgment.reason}}" } })).toEqual(["action.headers.x-reason"])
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
    expect(() => parseDefinition(JSON.parse(input), targets, null)).not.toThrow()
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
