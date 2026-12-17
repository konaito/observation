import type { Scope } from "./hooks/types"
import type { Json } from "./types"

/**
 * path は Hook の条件の path と同じ書き方で、* は1段の名前か番号、最後の ** は下の全部に当たる。
 * 決まりは、その path の値と、その下の全部に当たる。別の決まりがもっと長い path で当たれば、そちらで決まる。
 * 同じ長さの決まりが2つ当たれば、どれかが出さなければ出さず、どれかが未信頼なら未信頼にする
 */
export type FieldRule = { path: string; exposed: boolean; untrusted: boolean }

/** expose は、設定で出すと決めた path。その値と下の全部を出す */
export type Boundary = { rules: readonly FieldRule[]; expose: readonly string[] }

/** 鍵は source の値 */
export type Boundaries = Record<string, Boundary>

declare const forAi: unique symbol
/** AI に渡してよい source の決まりだけの境界。boundariesForAi のほかに作る道は無いので、ふつうの Boundaries を AI に送る値の境界に使うと型の誤りになる */
export type AiBoundaries = Boundaries & { readonly [forAi]: true }

/** hidden の source の決まりを除く */
export const boundariesForAi = (boundaries: Boundaries, hidden: readonly string[]): AiBoundaries => Object.fromEntries(Object.entries(boundaries).filter(([source]) => !hidden.includes(source))) as AiBoundaries

type Pattern = { segments: string[]; rule: FieldRule | null }
type Verdict = { exposed: boolean; untrusted: boolean; forced: boolean }
type JsonObject = { [key: string]: Json }

// 決まりが無い source の値は、誰が書いたかも分からない
const NO_BOUNDARY: Verdict = { exposed: false, untrusted: true, forced: false }
const NO_RULE: Verdict = { exposed: false, untrusted: false, forced: false }

// Observation が付ける値。どの source でも出し、印も付けない
const OWN = ["event.id", "event.source", "event.receivedAt", "resource.source"]
// 外部サービスの中身を持たないので、決まりが無くても出す。送り手が値を決める source もあるので、印は決まりに従う
const ALWAYS_EXPOSED = [
  ...["type", "deduplicationKey", "resourceId", "occurredAt"].map((name) => `event.${name}`),
  ...["id", "type", "externalId", "state", "createdAt", "updatedAt"].map((name) => `resource.${name}`),
]

const patternsOf = ({ rules, expose }: Boundary): Pattern[] => [
  ...rules.map((rule) => ({ segments: rule.path.split("."), rule })),
  ...expose.map((path) => ({ segments: path.split("."), rule: null })),
]

const isContainer = (value: Json): value is Json[] | JsonObject => typeof value === "object" && value !== null

const isWildcard = (segment: string) => segment === "*" || segment === "**"

// 段の配列で比べる。名前に . を含むキーを1つの文字列につなぐと、別の path の決まりに当たる
const under = (patterns: Pattern[], depth: number, key: string) => patterns.filter(({ segments }) => segments.length > depth && (segments[depth] === key || isWildcard(segments[depth])))

function judge(inherited: Verdict, patterns: Pattern[], depth: number): Verdict {
  const here = patterns.filter(({ segments }) => segments.length === depth)
  const rules = here.flatMap(({ rule }) => rule ?? [])
  const forced = inherited.forced || here.some(({ rule }) => rule === null)
  if (rules.length === 0) return { ...inherited, forced }
  return { exposed: rules.every((r) => r.exposed), untrusted: rules.some((r) => r.untrusted), forced }
}

/** untrusted は残した値のうち未信頼の値の path、withheld は除いた値の path */
type Marks = { untrusted: string[]; withheld: string[] }

/**
 * 残す値を返す。何も残らなければ undefined。marks に path を上から足す。
 * 入れ物ごと除いたときは、中の path を並べずに入れ物の path だけを withheld に足す。中のキーの名前と数を出さないため
 */
function filter(value: Json, path: string[], verdict: Verdict, patterns: Pattern[], marks: Marks): Json | undefined {
  const depth = path.length
  const deeper = patterns.filter(({ segments }) => segments.length > depth)
  const shown = verdict.exposed || verdict.forced
  if (!isContainer(value) || deeper.length === 0) {
    if (shown && verdict.untrusted) marks.untrusted.push(path.join("."))
    if (!shown && value !== null) marks.withheld.push(path.join("."))
    return shown ? value : undefined
  }
  const inner: Marks = { untrusted: marks.untrusted, withheld: [] }
  const visit = (key: string, child: Json) => {
    const next = under(deeper, depth, key)
    return filter(child, [...path, key], judge(verdict, next, depth + 1), next, inner)
  }
  const left = Array.isArray(value) ? keptItems(value, shown, visit) : keptEntries(value, shown, visit)
  if (left === undefined) marks.withheld.push(path.join("."))
  else marks.withheld.push(...inner.withheld)
  return left
}

type Visit = (key: string, child: Json) => Json | undefined

function keptItems(value: Json[], shown: boolean, visit: Visit): Json[] | undefined {
  const kept = value.map((child, i) => visit(String(i), child))
  // 番号がずれると、別の要素を読む
  return shown || kept.some((child) => child !== undefined) ? kept.map((child) => child ?? null) : undefined
}

function keptEntries(value: JsonObject, shown: boolean, visit: Visit): JsonObject | undefined {
  const kept = Object.entries(value).flatMap(([key, child]): [string, Json][] => {
    const left = visit(key, child)
    return left === undefined ? [] : [[key, left]]
  })
  // 代入で写すと、__proto__ という名前のキーが消える
  return shown || kept.length > 0 ? Object.fromEntries(kept) : undefined
}

/** Hook の外で読むときは、hook と execution が無い */
export type Sides = Pick<Scope, "event" | "resource">
export type Exposed<S extends Sides = Scope> = { scope: S; untrusted: string[] }

/** 当たる source が無い値の決まりの鍵。人に見せる境界だけが持つ */
export const ANY_SOURCE = "*"

const boundaryOf = (boundaries: Boundaries, source: Json | undefined): Boundary | undefined => {
  if (typeof source === "string" && Object.hasOwn(boundaries, source)) return boundaries[source]
  return Object.hasOwn(boundaries, ANY_SOURCE) ? boundaries[ANY_SOURCE] : undefined
}

/** source の決まりが無いか。AI の判定と MCP は、AiBoundaries にこれを聞き、true の source は type や id も AI に渡さない */
export const isUnknownSource = (boundaries: Boundaries, source: Json | undefined): boolean => boundaryOf(boundaries, source) === undefined

function exposeSide(root: "event" | "resource", value: JsonObject, boundary: Boundary | undefined, marks: Marks): JsonObject {
  const patterns = under(boundary ? patternsOf(boundary) : [], 0, root)
  const verdict = judge(boundary ? NO_RULE : NO_BOUNDARY, patterns, 1)
  const kept = Object.entries(value).flatMap(([key, child]): [string, Json][] => {
    const path = `${root}.${key}`
    if (OWN.includes(path)) return [[key, child]]
    const next = under(patterns, 1, key)
    const own = judge(verdict, next, 2)
    const left = filter(child, [root, key], ALWAYS_EXPOSED.includes(path) ? { ...own, forced: true } : own, next, marks)
    return left === undefined ? [] : [[key, left]]
  })
  return Object.fromEntries(kept)
}

/**
 * 出さない値を除いた scope と、残した値のうち未信頼の値の path を返す。
 * event の値には Event の source の決まり、resource の値には Resource 自身の source の決まりを使う。実行の結果の Event は、別の source の Resource を指す。
 * 決まりが無い source では、Source の中身を持つ値を1つも出さない
 */
export function exposeScope<S extends Sides>(scope: S, boundaries: Boundaries): Exposed<S> {
  const { scope: left, marks } = exposeMarked(scope, boundaries)
  return { scope: left, untrusted: marks.untrusted }
}

function exposeMarked<S extends Sides>(scope: S, boundaries: Boundaries): { scope: S; marks: Marks } {
  const marks: Marks = { untrusted: [], withheld: [] }
  return {
    scope: {
      ...scope,
      event: exposeSide("event", scope.event, boundaryOf(boundaries, scope.event.source), marks),
      resource: scope.resource && exposeSide("resource", scope.resource, boundaryOf(boundaries, scope.resource.source), marks),
    },
    marks,
  }
}

/** Resource の値のうち、その source の決まりで出してよいものだけを返す。Hook の外で Resource を返す API が使う */
export function exposeResource(resource: { source: string } & Record<string, Json>, boundaries: Boundaries): Record<string, Json> {
  return exposeSide("resource", resource, boundaryOf(boundaries, resource.source), { untrusted: [], withheld: [] })
}

/** 値が決まりで除かれたときの理由。「値が無い」と分けるため */
export function withheldReason(scope: Scope, boundaries: Boundaries, path: string): string {
  const source = path.startsWith("resource.") ? scope.resource?.source : scope.event.source
  return boundaryOf(boundaries, source) ? `${path} は、source ${source} の決まりで出さない。出すなら、設定の sources の expose に書く` : `${path} を出さない。source ${source} の境界の決まりが無い`
}

/** exposeScope が除いた値の path を、上から並べる。null の値と、値の無い path は入れない */
export function withheldPaths(scope: Sides, boundaries: Boundaries): string[] {
  return exposeMarked(scope, boundaries).marks.withheld
}
