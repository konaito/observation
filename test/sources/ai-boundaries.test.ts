import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { exposeScope, isUnknownSource, type AiBoundaries } from "../../src/core/boundary"
import { aiBoundariesOf, type HookDeps, type Scope } from "../../src/core/hooks/types"
import type { Caller } from "../../src/server/access"
import type { ToolCall } from "../../src/server/mcp/tools"
import { aiAccessOf, KINDS, withDefaults, type SourceKind, type SourceSetting } from "../../src/sources/kinds"
import { aiBoundaries, hiddenSources, sourceBoundaries } from "../../src/sources/boundaries"

const GOOGLE: SourceKind[] = ["gmail", "gcal", "meeting"]
const kinds = Object.keys(KINDS) as SourceKind[]
const env = (...sources: { id: string; kind: SourceKind; aiAccess?: boolean; expose?: string[] }[]) => ({
  SOURCES: JSON.stringify(sources.map((s) => withDefaults({ credential: "default", ...s } as unknown as SourceSetting))),
  ACCESS_EVENT_CLIENTS: "a.access=ci",
})

/** 条件と差し込みが読める path を、全部埋めた scope。値は path そのもの */
const filled = (eventSource: string, resourceSource: string): Scope => {
  const side = (root: string, keys: string[], trees: string[]) => Object.fromEntries([...keys.map((k) => [k, `${root}.${k}`]), ...trees.map((k) => [k, { a: `${root}.${k}.a`, b: [{ c: `${root}.${k}.b.0.c` }] }])])
  return {
    event: { ...side("event", ["id", "type", "deduplicationKey", "resourceId", "actor", "occurredAt", "receivedAt"], ["before", "after", "payload"]), source: eventSource },
    resource: { ...side("resource", ["id", "type", "externalId", "title", "url", "state", "createdAt", "updatedAt"], ["data", "detail"]), source: resourceSource },
    hook: { id: "h_1", name: "example" },
    execution: { id: "h_1:1" },
  }
}
/** その種類の決まりにある path にも値を入れる。* は名前が何でも当たるので w にする */
function withRulePaths(scope: Scope, kind: SourceKind): Scope {
  const copy = structuredClone(scope)
  for (const { path } of KINDS[kind].rules) {
    const keys = path.split(".").map((key) => (key.startsWith("*") ? "w" : key))
    const last = keys.pop() as string
    let at = copy as unknown as Record<string, unknown>
    for (const key of keys) at = (typeof at[key] === "object" && at[key] !== null ? at[key] : (at[key] = {})) as Record<string, unknown>
    at[last] ??= path
  }
  return copy
}
const ALWAYS_EVENT = ["deduplicationKey", "id", "occurredAt", "receivedAt", "resourceId", "source", "type"]
const ALWAYS_RESOURCE = ["createdAt", "externalId", "id", "source", "state", "type", "updatedAt"]
const keysOf = (value: object | null) => Object.keys(value ?? {}).sort()

describe("aiAccess の既定", () => {
  test("Google の3種だけが false", () => {
    expect(kinds.filter((kind) => !aiAccessOf({ kind }))).toEqual(GOOGLE)
  })

  test("設定に書けば、どの種類でも既定より優先する", () => {
    for (const kind of kinds) for (const aiAccess of [true, false]) expect(aiAccessOf({ kind, aiAccess })).toBe(aiAccess)
  })

  test("書かない source の SOURCES には、aiAccess のキーを足さない", () => {
    for (const source of JSON.parse(env(...kinds.map((kind) => ({ id: kind, kind }))).SOURCES)) expect(source).not.toHaveProperty("aiAccess")
  })
})

describe("aiBoundaries", () => {
  const given = env(...kinds.map((kind) => ({ id: kind, kind })), { id: "gmail-open", kind: "gmail", aiAccess: true }, { id: "slack-closed", kind: "slack", aiAccess: false })

  test("aiAccess が false の source の決まりだけを除き、ほかは sourceBoundaries と同じ", () => {
    expect(hiddenSources(given)).toEqual([...GOOGLE, "slack-closed"])
    const expected = Object.fromEntries(Object.entries(sourceBoundaries(given)).filter(([source]) => ![...GOOGLE, "slack-closed"].includes(source)))
    expect(aiBoundaries(given)).toEqual(expected as never)
    expect(Object.keys(sourceBoundaries(given))).toEqual(expect.arrayContaining(hiddenSources(given)))
  })

  test("isUnknownSource は、hiddenSources の source でちょうど true になる", () => {
    const boundaries = aiBoundaries(given)
    expect(Object.keys(sourceBoundaries(given)).filter((source) => isUnknownSource(boundaries, source))).toEqual(hiddenSources(given))
  })

  test("設定から外した source と、継承した名前も、決まりが無いと答える", () => {
    for (const source of ["removed", "constructor", "__proto__", "", null, undefined]) expect(isUnknownSource(aiBoundaries(given), source)).toBe(true)
  })

  // 組み込みの source が「決まりが無い」になると、MCP から消え、判定は judge_withheld になる
  test.each(["github", "execution", "intervention", "schedule", "hook", "source", "judgment", "watch", "manual", "ci"])("組み込みの %s は、AI に渡す", (source) => {
    for (const vars of [given, { ACCESS_EVENT_CLIENTS: "a.access=ci" }]) expect(isUnknownSource(aiBoundaries(vars), source)).toBe(false)
  })

  test("sources の無い導入先では、sourceBoundaries と同じ", () => {
    for (const vars of [{}, { SOURCES: "[]" }, { ACCESS_EVENT_CLIENTS: "a.access=ci" }]) expect(aiBoundaries(vars)).toEqual(sourceBoundaries(vars) as never)
  })
})

describe("aiAccess が false の source の値", () => {
  // expose に全部の path を書いても、AI には渡さない
  test.each(kinds)("%s の scope から残るキーは、決まった集合とちょうど同じ", (kind) => {
    const vars = env({ id: "closed", kind, aiAccess: false, expose: KINDS[kind].rules.map((r) => r.path) })
    const scope = withRulePaths(filled("closed", "closed"), kind)
    const { scope: left } = exposeScope(scope, aiBoundaries(vars))
    expect([keysOf(left.event), keysOf(left.resource)]).toEqual([ALWAYS_EVENT, ALWAYS_RESOURCE])
    for (const key of ALWAYS_EVENT) expect(left.event[key]).toBe(scope.event[key])
    for (const key of ALWAYS_RESOURCE) expect(left.resource?.[key]).toBe(scope.resource![key])
    const shown = exposeScope(scope, sourceBoundaries(vars)).scope
    expect(keysOf(shown.event).length + keysOf(shown.resource).length).toBeGreaterThan(ALWAYS_EVENT.length + ALWAYS_RESOURCE.length)
  })

  test("例の設定のように expose に書いた議事録の本文も、aiAccess を書くまで残らない", () => {
    const expose = ["event.payload.text"]
    const scope: Scope = { ...filled("notes", "notes"), event: { ...filled("notes", "notes").event, payload: { text: "本文" } } }
    const payload = (aiAccess?: boolean) => exposeScope(scope, aiBoundaries(env({ id: "notes", kind: "meeting", expose, ...(aiAccess !== undefined && { aiAccess }) }))).scope.event.payload ?? null
    expect([payload(), payload(false), payload(true)]).toEqual([null, null, { text: "本文" }])
  })

  test("別の source の Event が指す Resource も、Resource の側の source で決める", () => {
    const boundaries = aiBoundaries(env({ id: "closed", kind: "slack", aiAccess: false }))
    const { scope } = exposeScope(filled("ci", "closed"), boundaries)
    expect(keysOf(scope.event)).toEqual(keysOf(filled("ci", "closed").event))
    expect(keysOf(scope.resource)).toEqual(ALWAYS_RESOURCE)
    expect(keysOf(exposeScope(filled("closed", "ci"), boundaries).scope.event)).toEqual(ALWAYS_EVENT)
  })
})

describe("HookDeps に aiBoundaries が無いとき", () => {
  test("どの source の値も AI に渡さない", () => {
    for (const source of ["github", "ci", "gmail"]) expect(isUnknownSource(aiBoundariesOf({}), source)).toBe(true)
  })

  // ふつうの Boundaries を AiBoundaries に使う書き方は型で断る。型を外す書き方が増えたら、ここで見る
  test("aiBoundaries を読むのは aiBoundariesOf だけで、AiBoundaries を作るのは boundariesForAi だけ", () => {
    const src = join(import.meta.dir, "../../src")
    const lines = (readdirSync(src, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f)).flatMap((f) => readFileSync(join(src, f), "utf8").split("\n").map((line) => `${f}: ${line.trim()}`))
    expect(lines.filter((line) => /\.aiBoundaries\b/.test(line))).toEqual(["core/hooks/types.ts: export const aiBoundariesOf = (deps: Pick<HookDeps, \"aiBoundaries\">): AiBoundaries => deps.aiBoundaries ?? boundariesForAi({}, [])"])
    expect(lines.filter((line) => /\bas (?:unknown as )?AiBoundaries\b/.test(line)).map((line) => line.split(":")[0])).toEqual(["core/boundary.ts"])
  })
})

// bun test は型を見ない。下の @ts-expect-error は、型の誤りでなくなると bun run typecheck が落ちる
describe("境界の取り違えは型の誤りになる", () => {
  test("AI に送る値の境界に、Hook と読む API の境界は渡せない", () => {
    const toHooks = (deps: HookDeps): HookDeps => ({
      ...deps,
      // @ts-expect-error sourceBoundaries には、aiAccess が false の source の決まりも入っている
      aiBoundaries: sourceBoundaries({}),
    })
    // @ts-expect-error aiBoundaries が無いときに、deps.boundaries へ落ちてはいけない
    const fallback = (deps: HookDeps): AiBoundaries => deps.aiBoundaries ?? deps.boundaries
    const toTools = (call: ToolCall): ToolCall => ({
      ...call,
      // @ts-expect-error MCP の道具が読む境界も同じ
      read: { ...call.read, boundaries: sourceBoundaries({}) },
    })
    // @ts-expect-error role の無い agent は、読むだけか提案もできるかが決まらない
    const agent: Caller = { kind: "agent", id: "owner@example.com", source: null }
    expect([typeof toHooks, typeof fallback, typeof toTools, agent.kind]).toEqual(["function", "function", "function", "agent"])
  })
})
