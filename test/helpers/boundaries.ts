import type { Boundaries } from "../../src/core/boundary"

/** 全部を出す決まり。決まりの無い source は値を1つも出さないので、試験の deps にも明示して渡す */
export const showAll = (sources: string[], untrusted = false): Boundaries => Object.fromEntries(sources.map((source) => [source, { rules: [{ path: "**", exposed: true, untrusted }], expose: [] }]))
