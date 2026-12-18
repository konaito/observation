import { describe, expect, test } from "bun:test"
import type { Boundaries } from "../../../src/core/boundary"
import { parseDefinition } from "../../../src/core/hooks/definition"
import { clipContent, NOTIFY_UNSET } from "../../../src/core/hooks/notify"
import { actionPaths, prepareWithin } from "../../../src/core/hooks/template"
import type { HookDefinition, Notify, Scope, Targets } from "../../../src/core/hooks/types"
import { needsApproval } from "../../../src/core/interventions"

const targets: Targets = { discord: { origin: "https://discord.com" }, gate: { origin: "https://gate.example.com", approval: true } }
const notify: Notify = { kind: "discord", target: "discord", site: "https://observation.example.com" }
const base = { name: "知らせる", trigger: { event: "github.issue.labeled" }, conditions: [] }
const PATH = "/api/webhooks/{{secret.webhookId}}/{{secret.webhookToken}}?wait=true"

const scopeOf = (over: Partial<Scope> = {}): Scope => ({
  event: { id: 7, type: "github.issue.labeled", source: "github", after: { title: "題" } },
  resource: { id: "github:issue:1", source: "github", url: "https://github.com/example/app/issues/1", title: "題" },
  hook: { id: "h_1", name: "知らせる" },
  execution: { id: "h_1:7" },
  ...over,
})
const OPEN: Boundaries = { github: { rules: [{ path: "**", exposed: true, untrusted: true }], expose: [] } }
const prepared = (action: HookDefinition["action"], scope = scopeOf(), boundaries: Boundaries = OPEN, given: Notify | null = notify) => prepareWithin(boundaries, action, scope, given)

describe("定義の検査", () => {
  test("action を省くと type notify として保存する", () => {
    expect(parseDefinition(base, targets, notify)).toEqual({ ok: true, value: { ...base, action: { type: "notify" } } as never })
  })
  test("content にはテンプレートを書ける", () => {
    const definition = { ...base, action: { type: "notify", content: "{{hook.name}}: {{event.after.title}}" } }
    expect(parseDefinition(definition, targets, notify)).toEqual({ ok: true, value: definition as never })
  })
  test("既定の通知先が無ければ、省いた形も type notify も、理由を付けて断る", () => {
    for (const definition of [base, { ...base, action: { type: "notify" } }]) {
      const result = parseDefinition(definition, targets, null)
      expect(result.ok ? [] : result.errors.map((e) => [e.path, e.message.includes(NOTIFY_UNSET)])).toEqual([["action", true]])
    }
  })
  test("知らないキー、空の content、content の秘密の値、track の無い review を断る", () => {
    const wrong = (action: object, over: object = {}) => {
      const result = parseDefinition({ ...base, ...over, action }, targets, notify)
      return result.ok ? [] : result.errors.map((e) => e.path)
    }
    expect(wrong({ type: "notify", target: "discord", path: "/x" })).toEqual(["action.target", "action.path"])
    expect(wrong({ type: "notify", content: " " })).toEqual(["action.content"])
    expect(wrong({ type: "notify", content: 1 })).toEqual(["action.content"])
    expect(wrong({ type: "notify", content: "{{secret.webhookToken}}" })).toEqual(["action.content"])
    expect(wrong({ type: "notify", content: "{{event.nothing}}" })).toEqual(["action.content"])
    expect(wrong({ type: "notify" }, { policy: { review: true } })).toEqual(["policy.review"])
  })
  test("action に null を書いたら、省いたとはみなさない", () => {
    const result = parseDefinition({ ...base, action: null }, targets, notify)
    expect(result.ok).toBe(false)
  })
})

describe("組み立て", () => {
  test("content は Discord の webhook の決まりの要求になる", () => {
    expect(prepared({ type: "notify", content: "{{hook.name}}: {{event.after.title}}" })).toEqual({
      ok: true,
      request: {
        target: "discord",
        method: "POST",
        path: PATH,
        headers: { "user-agent": "DiscordBot (https://observation.example.com, 1.0)" },
        body: { content: "知らせる: 題", allowed_mentions: { parse: [] } },
        acceptStatus: [],
        untrusted: ["/content"],
      },
    })
  })
  test("content を省くと、Hook の名前、Event の種類、資源の URL の文になる", () => {
    const content = (scope: Scope) => {
      const made = prepared({ type: "notify" }, scope)
      return made.ok ? (made.request.body as { content: string }).content : made.error
    }
    expect(content(scopeOf())).toBe("知らせる: github.issue.labeled\nhttps://github.com/example/app/issues/1")
    expect(content(scopeOf({ resource: null }))).toBe("知らせる: github.issue.labeled")
    expect(content(scopeOf({ resource: { id: "x", source: "github", url: null } }))).toBe("知らせる: github.issue.labeled")
  })
  test("出さない値の資源の URL は、省いた文に入れない。書いた content に入れたら、今までどおり送らない", () => {
    const boundaries: Boundaries = { mail: { rules: [{ path: "resource.url", exposed: false, untrusted: true }], expose: [] } }
    const scope = scopeOf({ event: { id: 7, type: "mail.thread.received", source: "mail" }, resource: { id: "mail:t1", source: "mail", url: "https://example.com/t1" } })
    const made = prepared({ type: "notify" }, scope, boundaries)
    expect(made.ok && (made.request.body as { content: string }).content).toBe("知らせる: mail.thread.received")
    expect(prepared({ type: "notify", content: "{{resource.url}}" }, scope, boundaries).ok).toBe(false)
  })
  test("値1つの content は文字列にして送る", () => {
    const made = prepared({ type: "notify", content: "{{event.after}}" })
    expect(made.ok && (made.request.body as { content: string }).content).toBe('{"title":"題"}')
  })
  test("既定の通知先が無ければ組み立てない", () => {
    expect(prepared({ type: "notify" }, scopeOf(), OPEN, null)).toEqual({ ok: false, error: NOTIFY_UNSET })
  })
  test("site の無い設定でも user-agent を付ける", () => {
    const made = prepared({ type: "notify" }, scopeOf(), OPEN, { kind: "discord", target: "discord" })
    expect(made.ok && made.request.headers["user-agent"]).toBe("DiscordBot (https://observation.invalid, 1.0)")
  })
  test("省いた形は、資源も読ませる", () => {
    expect(actionPaths({ type: "notify" })).toEqual(["hook.name", "event.type", "resource.url"])
    expect(actionPaths({ type: "notify", content: "{{event.after.title}} {{hook.id}}" })).toEqual(["event.after.title", "hook.id"])
  })
})

describe("2,000 文字で切る", () => {
  test("上限までは変えない", () => {
    expect(clipContent("a".repeat(2000))).toBe("a".repeat(2000))
  })
  test("超えたら … で終え、UTF-16 で 2,000 以下にする", () => {
    const clipped = clipContent("a".repeat(2001))
    expect([clipped.length, clipped.endsWith("…")]).toEqual([2000, true])
  })
  test("2つで1文字の文字を割らない", () => {
    expect(clipContent(`${"a".repeat(1998)}😀${"b".repeat(10)}`)).toBe(`${"a".repeat(1998)}…`)
    expect(clipContent(`${"a".repeat(1997)}😀${"b".repeat(10)}`)).toBe(`${"a".repeat(1997)}😀…`)
  })
})

test("既定の通知先の宛先が承認を求めれば、notify の Hook も承認を待つ", () => {
  const definition: HookDefinition = { ...base, action: { type: "notify" } }
  expect([needsApproval(definition, targets, notify), needsApproval(definition, targets, { kind: "discord", target: "gate" }), needsApproval(definition, targets, null)]).toEqual([false, true, false])
})

test("64KB を超える値を差し込んでも、切ってから大きさを確かめるので送れる", () => {
  const made = prepared({ type: "notify", content: "{{event.after.title}}" }, scopeOf({ event: { id: 7, type: "github.issue.labeled", source: "github", after: { title: "a".repeat(70 * 1024) } } }))
  expect(made.ok && (made.request.body as { content: string }).content.length).toBe(2000)
})
