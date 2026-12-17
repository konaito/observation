// 道具の引数の検査。SDK も JSON Schema で見るが、callTool を直接呼ぶ試験と同じ断り方にするため、ここでも見る
import type { Problem } from "../hook-api"

/**
 * text は文字列。query は読む API の引数で、URL の文字列のまま渡すので、数も文字列にする。
 * id は1以上の整数（数字だけの文字列も受ける）。object は JSON のオブジェクト
 */
export type ArgKind = "text" | "query" | "id" | "flag" | "object"
export type ArgSpec = Record<string, { kind: ArgKind; required?: true }>
export type Args = Record<string, string | number | boolean | Record<string, unknown> | undefined>

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

function read(kind: ArgKind, value: unknown): { value: Args[string] } | { message: string } {
  switch (kind) {
    case "text":
      return typeof value === "string" ? { value } : { message: "文字列にする" }
    case "query":
      if (typeof value === "string") return { value }
      return typeof value === "number" && Number.isFinite(value) ? { value: String(value) } : { message: "文字列か数にする" }
    case "id": {
      const n = typeof value === "string" && /^[1-9]\d*$/.test(value) ? Number(value) : value
      return Number.isSafeInteger(n) && (n as number) >= 1 ? { value: n as number } : { message: "1以上の整数にする" }
    }
    case "flag":
      return typeof value === "boolean" ? { value } : { message: "true か false にする" }
    case "object":
      return isObject(value) ? { value } : { message: "オブジェクトにする" }
  }
}

// 知らないキーを黙って捨てると、enabled と書いた要求が、止めたつもりのまま通る
export function argsIn(args: unknown, spec: ArgSpec): { ok: true; args: Args } | { ok: false; problems: Problem[] } {
  const given = args ?? {}
  if (!isObject(given)) return { ok: false, problems: [{ path: "", message: "オブジェクトにする" }] }
  const problems: Problem[] = Object.keys(given)
    .filter((key) => !Object.hasOwn(spec, key))
    .map((path) => ({ path, message: "知らないキー" }))
  const values: Args = {}
  for (const [key, { kind, required }] of Object.entries(spec)) {
    const value = given[key]
    if (value === undefined || value === null) {
      if (required) problems.push({ path: key, message: "必ず書く" })
      continue
    }
    const checked = read(kind, value)
    if ("message" in checked) problems.push({ path: key, message: checked.message })
    else values[key] = checked.value
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, args: values }
}
