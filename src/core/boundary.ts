import type { Scope } from "./hooks/types"

/**
 * path は Hook の条件の path と同じ書き方で、* は1段の名前か番号、最後の ** は下の全部に当たる。
 * 決まりは、その path の値と、その下の全部に当たる。別の決まりがもっと長い path で当たれば、出すかはそちらで決まる
 */
export type FieldRule = { path: string; exposed: boolean; untrusted: boolean }

/** expose は、設定で出すと決めた path。その値と下の全部を出す */
export type Boundary = { rules: readonly FieldRule[]; expose: readonly string[] }

/** 出さない値を除いた scope と、残した値のうち未信頼の値の path を返す。boundary が無ければ、Source の中身を持つ値を1つも出さない */
export function exposeScope(scope: Scope, boundary: Boundary | undefined): { scope: Scope; untrusted: string[] } {
  throw new Error("まだ無い: #48")
}
