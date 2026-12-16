import type { Boundary, FieldRule } from "../../../src/core/boundary"

const rule = (path: string, exposed: boolean, untrusted: boolean): FieldRule => ({ path, exposed, untrusted })
/** 既定で出す */
const shown = (...paths: string[]) => paths.map((path) => rule(path, true, false))
/** 残すが、設定の expose に書いたときだけ出す。外の人が書ける値 */
const keptUntrusted = (...paths: string[]) => paths.map((path) => rule(path, false, true))

export const trackerRules: readonly FieldRule[] = [
  ...shown("event.payload.id", "event.payload.project", "event.payload.status", "event.payload.parent", "event.before.status", "event.after.status", "resource.url", "resource.data.parent"),
  ...keptUntrusted("event.payload.title", "event.before.title", "event.after.title", "resource.title"),
]

export const chatRules: readonly FieldRule[] = [
  ...shown("event.actor", "event.payload.id", "event.payload.channel", "event.payload.author", "resource.url"),
  ...keptUntrusted("event.payload.text", "resource.data.text"),
]

/** expose は設定の sources に書いた値。種類の決まりの path だけを書ける */
export const boundaryOf = (rules: readonly FieldRule[], expose: readonly string[]): Boundary => ({ rules, expose })
