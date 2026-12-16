import { describe, expect, test } from "bun:test"
import { evaluate, needs } from "../../../src/core/hooks/conditions"
import type { Condition, HookDefinition, Scope } from "../../../src/core/hooks/types"
import type { Json } from "../../../src/core/types"

const scopeOf = (payload: string, resource: { [key: string]: Json } | null = null): Scope => ({
  event: { id: 7, type: "test.thing.updated", actor: null, payload: JSON.parse(payload) as Json },
  resource,
  hook: { id: "h_1", name: "example" },
  execution: { id: "h_1:7" },
})

const payload = JSON.stringify({
  title: "Fix the Build",
  count: 5,
  zero: 0,
  off: false,
  nothing: null,
  blank: "",
  none: [],
  empty: {},
  at: "2026-12-16T00:00:00Z",
  labels: ["bug", { name: "Docs" }],
  nested: { a: 1, b: [1, "X"] },
})

const holds = (condition: Partial<Condition> & { path: string; op: Condition["op"] }) => evaluate([{ ...condition, path: `event.payload.${condition.path}` }], scopeOf(payload)).matched

describe("9つの演算", () => {
  test.each([
    ["eq", "title", "Fix the Build", true],
    ["eq", "title", "fix the build", false],
    ["eq", "count", 5, true],
    ["eq", "count", "5", false],
    ["eq", "zero", false, false],
    ["eq", "nothing", null, true],
    ["eq", "nested", { b: [1, "X"], a: 1 }, true],
    ["eq", "nested", { b: [1, "X"] }, false],
    ["eq", "labels.1", { name: "Docs" }, true],
    ["in", "title", ["other", "Fix the Build"], true],
    ["in", "count", ["5"], false],
    ["in", "count", [4, 5], true],
    ["contains", "labels", "bug", true],
    ["contains", "labels", "bu", false],
    ["contains", "labels", { name: "Docs" }, true],
    ["contains", "title", "the", true],
    ["contains", "title", "THE", false],
    ["contains", "count", 5, false],
    ["gt", "count", 4, true],
    ["gt", "count", 5, false],
    ["gte", "count", 5, true],
    ["gte", "count", 6, false],
    ["lt", "count", 6, true],
    ["lt", "count", 5, false],
    ["lte", "count", 5, true],
    ["lte", "count", 4, false],
    ["gt", "at", "2026-12-15T23:59:59Z", true],
    ["lt", "at", "2026-12-15T23:59:59Z", false],
  ] as const)("%s %s %j -> %p", (op, path, value, expected) => {
    expect(holds({ path, op, value: value as Json })).toBe(expected)
  })

  test.each([
    ["title", true],
    ["zero", true],
    ["off", true],
    ["blank", true],
    ["none", true],
    ["nothing", false],
    ["missing", false],
  ])("exists %s -> %p", (path, expected) => {
    expect(holds({ path, op: "exists" })).toBe(expected)
  })

  test.each([
    ["missing", true],
    ["nothing", true],
    ["blank", true],
    ["none", true],
    ["zero", false],
    ["off", false],
    ["empty", false],
    ["title", false],
  ])("empty %s -> %p", (path, expected) => {
    expect(holds({ path, op: "empty" })).toBe(expected)
  })

  test.each(["gt", "gte", "lt", "lte"] as const)("%s は、型の違う値では偽", (op) => {
    expect(holds({ path: "count", op, value: "5" })).toBe(false)
    expect(holds({ path: "at", op, value: 5 })).toBe(false)
    expect(holds({ path: "nothing", op, value: 0 })).toBe(false)
    expect(holds({ path: "off", op, value: 0 })).toBe(false)
  })

  test.each([
    ["eq", "x"],
    ["eq", null],
    ["in", [null]],
    ["contains", "x"],
    ["gt", -1],
    ["gte", -1],
    ["lt", 1],
    ["lte", 1],
  ] as const)("値が無いときの %s %j は偽", (op, value) => {
    expect(holds({ path: "missing", op, value: value as Json })).toBe(false)
  })
})

describe("not、ignoreCase、any", () => {
  test("not は結果を逆にし、値が無いときの eq にも掛かる", () => {
    expect(holds({ path: "count", op: "eq", value: 5, not: true })).toBe(false)
    expect(holds({ path: "count", op: "eq", value: 6, not: true })).toBe(true)
    expect(holds({ path: "missing", op: "eq", value: 5, not: true })).toBe(true)
    expect(holds({ path: "nothing", op: "exists", not: true })).toBe(true)
  })

  test("ignoreCase は eq、in、contains、大小で、文字列の大文字と小文字を区別しない", () => {
    expect(holds({ path: "title", op: "eq", value: "FIX THE BUILD", ignoreCase: true })).toBe(true)
    expect(holds({ path: "title", op: "in", value: ["FIX THE BUILD"], ignoreCase: true })).toBe(true)
    expect(holds({ path: "title", op: "contains", value: "THE B", ignoreCase: true })).toBe(true)
    expect(holds({ path: "labels", op: "contains", value: "BUG", ignoreCase: true })).toBe(true)
    expect(holds({ path: "labels", op: "contains", value: { name: "docs" }, ignoreCase: true })).toBe(true)
    expect(holds({ path: "title", op: "lte", value: "fix the build", ignoreCase: true })).toBe(true)
    expect(holds({ path: "title", op: "gte", value: "fix the build", ignoreCase: true })).toBe(true)
    expect(holds({ path: "count", op: "eq", value: 5, ignoreCase: true })).toBe(true)
  })

  test("全部の組が成り立つと真。any の組は1つ成り立てばよい。結果は条件ごとに返す", () => {
    const yes: Condition = { path: "event.payload.count", op: "eq", value: 5 }
    const no: Condition = { path: "event.payload.count", op: "eq", value: 6 }
    const scope = scopeOf(payload)
    expect(evaluate([], scope)).toEqual({ matched: true, groups: [] })
    expect(evaluate([yes, { any: [no, yes] }], scope)).toEqual({
      matched: true,
      groups: [
        { matched: true, conditions: [{ condition: yes, matched: true }] },
        {
          matched: true,
          conditions: [
            { condition: no, matched: false },
            { condition: yes, matched: true },
          ],
        },
      ],
    })
    expect(evaluate([yes, { any: [no, no] }], scope).matched).toBe(false)
    expect(evaluate([no, yes], scope).matched).toBe(false)
  })
})

describe("path の読み方", () => {
  const reads = (path: string, text = payload, resource: { [key: string]: Json } | null = null) => evaluate([{ path, op: "exists" }], scopeOf(text, resource)).matched

  test("継承した名前と、文字列や配列の length は無い", () => {
    for (const name of ["__proto__", "constructor", "toString", "hasOwnProperty", "constructor.name", "__proto__.constructor"]) {
      expect(reads(`event.payload.${name}`)).toBe(false)
      expect(reads(`event.payload.title.${name}`)).toBe(false)
      expect(reads(`event.payload.labels.${name}`)).toBe(false)
      expect(reads(`event.${name}`)).toBe(false)
    }
    expect(reads("event.payload.title.length")).toBe(false)
    expect(reads("event.payload.title.0")).toBe(false)
    expect(reads("event.payload.labels.length")).toBe(false)
  })

  test("本文が自分で持つ __proto__ は、ただのキーとして読み、ほかの値を変えない", () => {
    const own = '{"__proto__":{"admin":true},"a":1}'
    expect(reads("event.payload.__proto__.admin", own)).toBe(true)
    expect(reads("event.payload.admin", own)).toBe(false)
  })

  test("配列は番号で引く", () => {
    expect(reads("event.payload.labels.1.name")).toBe(true)
    for (const index of ["2", "-1", "01", "1.0", " 1", "0x1", "1e0"]) expect(reads(`event.payload.labels.${index}`)).toBe(false)
  })

  test("Resource が無いときの resource. は値が無い", () => {
    expect(reads("resource.state")).toBe(false)
    expect(evaluate([{ path: "resource.detail.assignees", op: "empty" }], scopeOf(payload)).matched).toBe(true)
    expect(reads("resource.state", payload, { state: "open" })).toBe(true)
  })
})

describe("needs", () => {
  const definition = (over: Partial<HookDefinition>, action: Partial<HookDefinition["action"]> = {}): HookDefinition => ({
    name: "example",
    trigger: { event: "test.thing.updated" },
    conditions: [],
    action: { type: "http", target: "notify", method: "POST", path: "/messages", ...action },
    ...over,
  })

  test("条件、path、headers、body のどこで使っても読む", () => {
    const none = { payload: false, resource: false, detail: false }
    expect(needs(definition({ conditions: [{ path: "event.type", op: "exists" }] }, { body: { text: "{{event.after.title}} {{hook.id}}" } }))).toEqual(none)
    expect(needs(definition({ conditions: [{ any: [{ path: "event.type", op: "exists" }, { path: "event.payload.a", op: "exists" }] }] }))).toEqual({ ...none, payload: true })
    expect(needs(definition({}, { path: "/x/{{event.payload.number}}" }))).toEqual({ ...none, payload: true })
    expect(needs(definition({}, { headers: { "x-key": "{{event.payload.key}}" } }))).toEqual({ ...none, payload: true })
    expect(needs(definition({}, { body: { list: [{ deep: "n: {{event.payload.number}}" }] } }))).toEqual({ ...none, payload: true })
    expect(needs(definition({}, { body: "{{resource.title}}" }))).toEqual({ ...none, resource: true })
    expect(needs(definition({ conditions: [{ path: "resource.detail.labels", op: "contains", value: "bug" }] }))).toEqual({ ...none, resource: true, detail: true })
  })
})
