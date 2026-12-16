export type JsonObject = Record<string, unknown>

/** 間違った値は、黙って既定に戻さずに止める。文には、書いた値ではなく場所と形だけを入れる */
export function fail(what: string): never {
  throw new Error(`observation.config.json: ${what}`)
}

export function object(value: unknown, at: string, keys?: readonly string[]): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return fail(`${at || "the file"} must be a JSON object`)
  for (const k of Object.keys(value)) if (keys && !keys.includes(k)) fail(`unknown key "${at ? `${at}.` : ""}${k}"`)
  return value as JsonObject
}

export function text(value: unknown, at: string, shape: RegExp, what: string): void {
  if (typeof value !== "string" || !shape.test(value)) fail(`${at} must be ${what}`)
}

export function list(value: unknown, at: string, shape: RegExp, what: string, min = 0): void {
  if (!Array.isArray(value) || value.length < min) return fail(`${at} must be an array${min ? " with at least one entry" : ""}`)
  value.forEach((v, i) => text(v, `${at}[${i}]`, shape, what))
}

export const each = (value: unknown, at: string): [at: string, value: unknown][] => (Array.isArray(value) ? value.map((v, i) => [`${at}[${i}]`, v]) : fail(`${at} must be an array`))

export function wholeNumber(value: unknown, at: string, min: number, max?: number): void {
  if (!Number.isSafeInteger(value) || (value as number) < min || (max !== undefined && (value as number) > max)) fail(`${at} must be a whole number ${max === undefined ? `of at least ${min}` : `from ${min} to ${max}`}`)
}

/** 観測する範囲を決めるキー。省いたら全部を読む、という形にしないため、無いときも空のときも止める */
export function scopeList(value: unknown, at: string, shape: RegExp, what: string, max: number): void {
  if (value === undefined) fail(`${at} is required: it decides what this source reads`)
  list(value, at, shape, what, 1)
  const values = value as string[]
  if (values.length > max) fail(`${at} must have at most ${max} entries`)
  if (new Set(values).size !== values.length) fail(`${at} has the same entry more than once`)
}
