import type { FieldRule } from "../core/boundary"

const rules =
  (exposed: boolean, untrusted: boolean) =>
  (...paths: string[]): FieldRule[] =>
    paths.map((path) => ({ path, exposed, untrusted }))

/** 既定で出す */
export const exposed = rules(true, false)
/** 残すが、設定の expose に書いたときだけ出す */
export const withheld = rules(false, false)
/** 同じ。送り手か第三者が書ける値 */
export const withheldUntrusted = rules(false, true)
