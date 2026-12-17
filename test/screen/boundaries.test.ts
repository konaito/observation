import { describe, expect, test } from "bun:test"
import { parseSettings, voidConfig } from "../../lib/settings"
import { ANY_SOURCE, exposeScope, isUnknownSource, type Boundaries, type Sides } from "../../src/core/boundary"
import type { Json } from "../../src/core/types"
import { aiBoundaries, personBoundaries, sourceBoundaries } from "../../src/sources/boundaries"
import example from "../../observation.config.example.json"

const env = voidConfig(parseSettings(example)).worker?.vars as Record<string, string>
type JsonObject = { [key: string]: Json }

/** 決まりの path を全部持つ値を作り、決まりの無い名前も各段に足す */
function scopeWith(source: string, boundaries: Boundaries): Sides {
  const event: JsonObject = { id: 7, type: "x.changed", source, deduplicationKey: "d", resourceId: `${source}:r`, actor: "someone", occurredAt: "O", receivedAt: "R", before: { a: 1 }, after: { b: [1, { c: "外" }] }, payload: { extra: "足された項目", nested: { deep: ["‮"] } } }
  const resource: JsonObject = { id: `${source}:r`, source, type: "thing", externalId: "r", title: "題", url: "https://example.com/r", state: "open", data: { extra: true }, createdAt: null, updatedAt: "U", detail: { labels: ["a"] } }
  const sides: Record<string, JsonObject> = { event, resource }
  const paths = (boundaries[source]?.rules ?? []).map((rule) => rule.path).filter((path) => /^(event|resource)\./.test(path))
  for (const path of paths.sort((a, b) => b.length - a.length)) {
    const [root, ...rest] = path.replace(/\*\*$/, "deep").replaceAll("*", "x0").split(".")
    let at = sides[root]
    rest.forEach((key, i) => {
      const last = i === rest.length - 1
      const here = at[key]
      if (last) {
        if (here === undefined) at[key] = { inside: `${path} の値`, more: 1 }
        return
      }
      if (typeof here !== "object" || here === null || Array.isArray(here)) at[key] = { extra: "足された項目" }
      at = at[key] as JsonObject
    })
  }
  return { event, resource }
}

describe("personBoundaries（docs/design/phase-6-dashboard.md の7.1）", () => {
  const person = personBoundaries(env)
  const source = sourceBoundaries(env)

  test("sourceBoundaries の全部の source と、当たる source の無い値の行を持つ", () => {
    expect(Object.keys(person).sort()).toEqual([...Object.keys(source), ANY_SOURCE].sort())
    expect(Object.keys(source)).not.toContain(ANY_SOURCE)
    expect(source).toEqual(sourceBoundaries(env))
  })

  for (const name of Object.keys(sourceBoundaries(env)))
    test(`${name}: 残した値を全部出し、未信頼の印は sourceBoundaries と同じ`, () => {
      const scope = scopeWith(name, source)
      const forPerson = exposeScope(structuredClone(scope), person)
      const forHook = exposeScope(structuredClone(scope), source)
      expect(forPerson.scope).toEqual(scope)
      for (const path of forHook.untrusted) expect({ path, marked: forPerson.untrusted.includes(path) }).toEqual({ path, marked: true })
      // 両方が出す値では、印が同じ。人にだけ出す値の印は、決まりのとおりに足される
      const shownToHook = (path: string) => {
        const [root, ...rest] = path.split(".")
        let at: Json | undefined = forHook.scope[root as "event" | "resource"] as Json
        for (const key of rest) at = typeof at === "object" && at !== null ? (at as JsonObject)[key] : undefined
        return at !== undefined
      }
      expect(forPerson.untrusted.filter(shownToHook).sort()).toEqual([...forHook.untrusted].sort())
    })

  test("withheld の決まりの値も出し、未信頼の印を残す", () => {
    const scope = scopeWith("slack", source)
    expect(exposeScope(structuredClone(scope), source).scope.event.payload).not.toHaveProperty("text")
    const forPerson = exposeScope(structuredClone(scope), person)
    expect(forPerson.scope.event.payload).toHaveProperty("text")
    expect(forPerson.untrusted).toContain("event.payload.text")
    expect(forPerson.untrusted).toContain("resource.data.text")
  })

  test("設定から外した source の値は、全部を出し、全部を未信頼にする", () => {
    const scope = scopeWith("removed-source", source)
    const { scope: shown, untrusted } = exposeScope(structuredClone(scope), person)
    expect(shown).toEqual(scope)
    const own = ["event.id", "event.source", "event.receivedAt", "resource.source"]
    const all = [...Object.keys(scope.event).map((k) => `event.${k}`), ...Object.keys(scope.resource ?? {}).map((k) => `resource.${k}`)]
    expect(untrusted.sort()).toEqual(all.filter((path) => !own.includes(path)).sort())
  })

  test("Hook、API、AI の境界は、当たる source の無い値を前と同じく出さない", () => {
    const scope = scopeWith("removed-source", source)
    const { scope: shown } = exposeScope(structuredClone(scope), source)
    expect(Object.keys(shown.event).sort()).toEqual(["deduplicationKey", "id", "occurredAt", "receivedAt", "resourceId", "source", "type"])
    expect(Object.keys(shown.resource ?? {}).sort()).toEqual(["createdAt", "externalId", "id", "source", "state", "type", "updatedAt"])
    expect(isUnknownSource(source, "removed-source")).toBe(true)
    expect(isUnknownSource(aiBoundaries(env), "removed-source")).toBe(true)
    expect(Object.keys(aiBoundaries(env))).not.toContain(ANY_SOURCE)
    expect(isUnknownSource(person, "removed-source")).toBe(false)
  })
})
