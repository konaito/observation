// path の値を AI に渡せるかを、値を見ずに source の決まりだけで決める。値の有る無しや当たり外れで答えを変えると、出さない値の形を当てられる
import { exposeScope, isUnknownSource, type AiBoundaries, type Boundary } from "../../core/boundary"
import { readPath } from "../../core/hooks/template"
import type { Json } from "../../core/types"

export type Side = "event" | "resource"
export type Usability = { usable: boolean; untrusted: boolean }

// どの決まりにも名前の無い段。決まりの無い段を出さない source で、条件が下の全部を読むときに見つける
const PROBE = "__probe__"
const LEAF = "x"

const isWildcard = (segment: string) => segment === "*" || segment === "**"

const sideOf = (path: string): Side | null => (path.startsWith("event.") ? "event" : path.startsWith("resource.") ? "resource" : null)

/** 決まりの path のうち、segments の下に入るものを、segments から先の段にして返す */
function below(boundary: Boundary, segments: string[]): string[][] {
  const patterns = [...boundary.rules.map((rule) => rule.path), ...boundary.expose].map((path) => path.split("."))
  return patterns.flatMap((pattern) => {
    if (pattern.length <= segments.length) return []
    const matches = segments.every((segment, i) => pattern[i] === segment || isWildcard(pattern[i]))
    return matches ? [pattern.slice(segments.length)] : []
  })
}

/** 決まりが名前を挙げた段を全部持つ値。* と名前の無い段は PROBE の名前で作る */
function probe(patterns: string[][]): Json {
  if (patterns.length === 0) return LEAF
  const keys = new Set([PROBE, ...patterns.map(([head]) => (isWildcard(head) ? PROBE : head))])
  return Object.fromEntries(
    [...keys].map((key) => [key, probe(patterns.filter(([head]) => head === key || isWildcard(head)).flatMap(([, ...rest]) => (rest.length > 0 ? [rest] : [])))]),
  )
}

const nest = (segments: string[], value: Json): Json => segments.reduceRight<Json>((inner, key) => ({ [key]: inner }), value)

const holds = (marked: string[], path: string) => marked.some((m) => m === path || m.startsWith(`${path}.`) || path.startsWith(`${m}.`))

/**
 * source の決まりで、path の値とその下の全部を AI に渡せるか。決まりの無い source は、どの path も渡さない。
 * path の source は、event. なら Event の、resource. なら Resource の source を渡す
 */
export function usability(boundaries: AiBoundaries, path: string, source: string): Usability {
  const side = sideOf(path)
  if (side === null || isUnknownSource(boundaries, source)) return { usable: false, untrusted: false }
  const segments = path.split(".")
  const key = segments[1]
  if (key === undefined || key === "source") return { usable: key === "source", untrusted: false }
  const value = probe(below(boundaries[source], segments))
  const filled = nest(segments.slice(1), value) as Record<string, Json>
  const sides = side === "event" ? { event: { ...filled, source }, resource: null } : { event: { source }, resource: { ...filled, source } }
  const exposed = exposeScope(sides, boundaries)
  const usable = JSON.stringify(readPath(exposed.scope, path)) === JSON.stringify(value)
  return { usable, untrusted: usable && holds(exposed.untrusted, path) }
}

/** scope の段の名前（src/core/hooks/dispatch.ts の eventValue と resourceValue、読み込む payload と detail） */
export const SIDE_KEYS: Record<Side, string[]> = {
  event: ["id", "source", "type", "deduplicationKey", "resourceId", "actor", "occurredAt", "receivedAt", "before", "after", "payload"],
  resource: ["id", "source", "type", "externalId", "title", "url", "state", "data", "createdAt", "updatedAt", "detail"],
}

/** describe が返す、その source で差し込みと判定に使える path。上の段が使えれば、下の段は並べない */
export function usablePaths(boundaries: AiBoundaries, source: string): { usable: string[]; untrusted: string[] } {
  const named = [...boundaries[source].rules.map((rule) => rule.path), ...boundaries[source].expose].filter((path) => sideOf(path) !== null && !path.split(".").some(isWildcard))
  const candidates = [...new Set([...(["event", "resource"] as const).flatMap((side) => SIDE_KEYS[side].map((key) => `${side}.${key}`)), ...named])]
  const usable: string[] = []
  const untrusted: string[] = []
  for (const path of candidates.sort((a, b) => a.split(".").length - b.split(".").length)) {
    if (usable.some((u) => path.startsWith(`${u}.`))) continue
    const verdict = usability(boundaries, path, source)
    if (!verdict.usable) continue
    usable.push(path)
    if (verdict.untrusted) untrusted.push(path)
  }
  return { usable, untrusted }
}
