import type { Condition, ConditionGroup, HookDefinition, Scope } from "./types"

export type ConditionResult = { condition: Condition; matched: boolean }
export type GroupResult = { matched: boolean; conditions: ConditionResult[] }
export type Evaluation = { matched: boolean; groups: GroupResult[] }
export type Needs = { payload: boolean; resource: boolean; detail: boolean }

export function evaluate(groups: ConditionGroup[], scope: Scope): Evaluation {
  throw new Error("まだ無い: #31")
}

export function needs(definition: HookDefinition): Needs {
  throw new Error("まだ無い: #31")
}
