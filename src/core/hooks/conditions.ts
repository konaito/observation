import type { Json } from "../types"
import { actionPaths, readPath } from "./template"
import type { Condition, ConditionGroup, HookDefinition, JudgeSpec, Scope } from "./types"

export type ConditionResult = { condition: Condition; matched: boolean }
export type GroupResult = { matched: boolean; conditions: ConditionResult[] }
export type Evaluation = { matched: boolean; groups: GroupResult[] }
export type Needs = { payload: boolean; resource: boolean; detail: boolean }

const conditionsOf = (group: ConditionGroup): Condition[] => ("any" in group ? group.any : [group])

const isObject = (v: Json): v is { [key: string]: Json } => typeof v === "object" && v !== null && !Array.isArray(v)

function same(a: Json, b: Json, ignoreCase: boolean): boolean {
  if (typeof a === "string" && typeof b === "string") return ignoreCase ? a.toLowerCase() === b.toLowerCase() : a === b
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => same(v, b[i], ignoreCase))
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a)
    return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && same(a[k], b[k], ignoreCase))
  }
  return a === b
}

function contains(actual: Json, value: Json, ignoreCase: boolean): boolean {
  if (Array.isArray(actual)) return actual.some((v) => same(v, value, ignoreCase))
  if (typeof actual !== "string" || typeof value !== "string") return false
  return ignoreCase ? actual.toLowerCase().includes(value.toLowerCase()) : actual.includes(value)
}

// 大小を比べられない組では NaN を返す。NaN との比較は全部偽になる
function order(a: Json, b: Json, ignoreCase: boolean): number {
  if (typeof a === "number" && typeof b === "number") return a - b
  if (typeof a !== "string" || typeof b !== "string") return NaN
  const [x, y] = ignoreCase ? [a.toLowerCase(), b.toLowerCase()] : [a, b]
  return x < y ? -1 : x > y ? 1 : 0
}

function holds({ path, op, value = null, ignoreCase = false }: Condition, scope: Scope): boolean {
  const actual = readPath(scope, path)
  if (op === "empty") return actual === undefined || actual === null || actual === "" || (Array.isArray(actual) && actual.length === 0)
  if (actual === undefined) return false
  switch (op) {
    case "exists":
      return actual !== null
    case "eq":
      return same(actual, value, ignoreCase)
    case "in":
      return Array.isArray(value) && value.some((v) => same(actual, v, ignoreCase))
    case "contains":
      return contains(actual, value, ignoreCase)
    case "gt":
      return order(actual, value, ignoreCase) > 0
    case "gte":
      return order(actual, value, ignoreCase) >= 0
    case "lt":
      return order(actual, value, ignoreCase) < 0
    case "lte":
      return order(actual, value, ignoreCase) <= 0
    default:
      throw new Error(`知らない op: ${op satisfies never}`)
  }
}

export function evaluate(groups: ConditionGroup[], scope: Scope): Evaluation {
  const results = groups.map((group): GroupResult => {
    const conditions = conditionsOf(group).map((condition) => ({ condition, matched: holds(condition, scope) !== (condition.not ?? false) }))
    return { matched: conditions.some((c) => c.matched), conditions }
  })
  return { matched: results.every((g) => g.matched), groups: results }
}

const isUnder = (path: string, root: string) => path === root || path.startsWith(`${root}.`)

export function needsOf(paths: string[]): Needs {
  return {
    payload: paths.some((p) => isUnder(p, "event.payload")),
    resource: paths.some((p) => isUnder(p, "resource")),
    detail: paths.some((p) => isUnder(p, "resource.detail")),
  }
}

export const conditionPaths = (groups: ConditionGroup[]): string[] => groups.flatMap(conditionsOf).map((c) => c.path)

export const groupNeeds = (group: ConditionGroup): Needs => needsOf(conditionPaths([group]))

/** judge の条件は judgment.match を読むので、決まった条件と同じ評価に混ぜると、いつも外れる（docs/design/phase-5-ai.md の3.2） */
export function splitJudge(conditions: ConditionGroup[]): { fixed: ConditionGroup[]; judge: JudgeSpec | null } {
  const judged = conditions.find((group): group is Condition & { judge: JudgeSpec } => !("any" in group) && group.judge !== undefined)
  return { fixed: conditions.filter((group) => group !== judged), judge: judged?.judge ?? null }
}

/** AI に送る値も読む。数えないと、payload と Resource を読まずに、AI へ空の値を送る */
export function needs(definition: HookDefinition): Needs {
  const { fixed, judge } = splitJudge(definition.conditions)
  return needsOf([...conditionPaths(fixed), ...(judge?.fields ?? []), ...actionPaths(definition.action)])
}
