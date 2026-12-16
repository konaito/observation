import { exposeScope, withheldReason, type Boundaries } from "../boundary"
import type { Json } from "../types"
import type { HookDeps, HttpAction, PreparedRequest, Scope } from "./types"

export const REQUEST_MAX_BYTES = 64 * 1024
export const UNTRUSTED_HEADER = "x-observation-untrusted"

const PLACEHOLDER = /(\{\{[^{}\s]+\}\})/
const SECRET = /\{\{secret\.([\w-]+)\}\}/g
const CONTROL = /[\u0000-\u001f\u007f]/
const ARRAY_INDEX = /^(0|[1-9]\d*)$/

export const byteLength = (text: string) => new TextEncoder().encode(text).length

export function readPath(scope: Scope | Json, path: string): Json | undefined {
  let value: Json | undefined = scope
  for (const key of path.split(".")) {
    if (Array.isArray(value)) value = ARRAY_INDEX.test(key) ? value[Number(key)] : undefined
    else if (typeof value === "object" && value !== null && Object.hasOwn(value, key)) value = value[key]
    else return undefined
  }
  return value
}

export type Piece = { text: string; path: string | null }

export function splitTemplate(text: string): Piece[] | null {
  const pieces = text.split(PLACEHOLDER).map((part, i): Piece => ({ text: part, path: i % 2 === 1 ? part.slice(2, -2) : null }))
  return pieces.some((p) => p.path === null && p.text.includes("{{")) ? null : pieces.filter((p) => p.text !== "")
}

export const isSecret = (path: string) => path.startsWith("secret.")

function stringsIn(node: Json): string[] {
  if (typeof node === "string") return [node]
  if (Array.isArray(node)) return node.flatMap(stringsIn)
  return node !== null && typeof node === "object" ? Object.values(node).flatMap(stringsIn) : []
}

export function actionPaths(action: HttpAction): string[] {
  const texts = [action.path, ...Object.values(action.headers ?? {}), ...stringsIn(action.body ?? null)]
  return texts.flatMap((text) => splitTemplate(text) ?? []).flatMap((p) => (p.path === null ? [] : [p.path]))
}

function pieces(text: string): Piece[] {
  const split = splitTemplate(text)
  if (split === null) throw new Error("{{ の書き方が違う")
  return split
}

function valueAt(scope: Scope, path: string): Json {
  const value = readPath(scope, path)
  if (value === undefined) throw new Error(`${path} の値が無い`)
  return value
}

const textOf = (value: Json) => (typeof value === "string" ? value : JSON.stringify(value))

function filledAt(scope: Scope, path: string): string {
  const value = valueAt(scope, path)
  if (value === null) throw new Error(`${path} が null`)
  return textOf(value)
}

export function pathProblem(path: string): string | null {
  if (!path.startsWith("/")) return "/ で始める"
  // URL の解析は // の後をホスト名と読み、\ を / と同じに扱い、タブと改行を捨てる（https://url.spec.whatwg.org/#url-parsing）
  if (path.startsWith("//")) return "// で始めない"
  if (/[\\\s]/.test(path) || CONTROL.test(path)) return "\\、空白、制御文字を入れない"
  const segments = path.split(/[?#]/)[0].split("/").map((s) => s.replace(/%2e/gi, "."))
  return segments.includes("..") || segments.includes(".") ? ".. と . の区切りを入れない" : null
}

function renderPath(template: string, scope: Scope): string {
  const path = pieces(template).map((p) => (p.path === null ? p.text : encodeURIComponent(filledAt(scope, p.path)))).join("")
  const problem = pathProblem(path)
  if (problem) throw new Error(`path: ${problem}`)
  return path
}

function renderHeader(name: string, template: string, scope: Scope): string {
  const parts = pieces(template).map((p) => {
    if (p.path === null || isSecret(p.path)) return { text: p.text, written: p.text }
    const text = filledAt(scope, p.path)
    if (CONTROL.test(text)) throw new Error(`headers.${name}: ${p.path} に改行か制御文字がある`)
    return { text, written: "\0".repeat(text.length) }
  })
  const value = parts.map((p) => p.text).join("")
  const written = parts.map((p) => p.written).join("")
  // 秘密の値は、送る直前に {{secret.<名前>}} の文字を置き換える。値が { で終わり、次が { で始まるときも {{ ができるので、つないだ後に見る
  for (const { index } of value.matchAll(/\{(?=\{)/g)) if (!written.startsWith("{{", index)) throw new Error(`headers.${name}: 差し込む値に {{ がある`)
  return value
}

const pointerSegment = (key: string | number) => `/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`

const holdsUntrusted = (path: string, untrusted: string[]) => untrusted.some((u) => u === path || u.startsWith(`${path}.`) || path.startsWith(`${u}.`))

type Marks = { untrusted: string[]; pointers: string[] }

function renderBody(node: Json, scope: Scope, marks: Marks, pointer = ""): Json {
  if (typeof node === "string") {
    const split = pieces(node)
    if (split.some((p) => p.path !== null && holdsUntrusted(p.path, marks.untrusted))) marks.pointers.push(pointer)
    if (split.length === 1 && split[0].path !== null) return valueAt(scope, split[0].path)
    return split.map((p) => (p.path === null ? p.text : textOf(valueAt(scope, p.path) ?? ""))).join("")
  }
  if (Array.isArray(node)) return node.map((n, i) => renderBody(n, scope, marks, pointer + pointerSegment(i)))
  if (node !== null && typeof node === "object") return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, renderBody(v, scope, marks, pointer + pointerSegment(k))]))
  return node
}

export type Prepared = { ok: true; request: PreparedRequest } | { ok: false; error: string }

/** untrusted は、scope の中の未信頼の値の path */
export function prepare(action: HttpAction, scope: Scope, untrusted: string[] = []): Prepared {
  try {
    const marks: Marks = { untrusted, pointers: [] }
    const request: PreparedRequest = {
      target: action.target,
      method: action.method,
      path: renderPath(action.path, scope),
      headers: Object.fromEntries(Object.entries(action.headers ?? {}).map(([name, value]) => [name, renderHeader(name, value, scope)])),
      body: renderBody(action.body ?? null, scope, marks),
      acceptStatus: action.acceptStatus ?? [],
    }
    if (byteLength(JSON.stringify(request)) > REQUEST_MAX_BYTES) return { ok: false, error: `組み立てた要求が ${REQUEST_MAX_BYTES} バイトを超える` }
    return { ok: true, request: marks.pointers.length > 0 ? { ...request, untrusted: marks.pointers } : request }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

const isWithheld = (original: Json | undefined, left: Json | undefined) => (original ?? null) !== null && (left ?? null) === null

/** Source の決まりで出さない値を除いてから組み立てる。Hook の要求を作る所は、どれもこれを使う */
export function prepareWithin(boundaries: Boundaries, action: HttpAction, scope: Scope): Prepared {
  const exposed = exposeScope(scope, boundaries)
  const withheld = actionPaths(action).find((path) => isWithheld(readPath(scope, path), readPath(exposed.scope, path)))
  return withheld === undefined ? prepare(action, exposed.scope, exposed.untrusted) : { ok: false, error: withheldReason(scope, boundaries, withheld) }
}

// encodeURIComponent は、組になっていないサロゲートを例外にする
const encodeSegment = (segment: string) => encodeURIComponent(segment.replace(/[\ud800-\udfff]/gu, "\ufffd"))

/** 値が空なら、body の全体を指す */
export const untrustedHeader = (pointers: string[]) => pointers.map((pointer) => pointer.split("/").map(encodeSegment).join("/")).join(",")

export function fillSecrets(headers: Record<string, string>, secrets: Record<string, string>): { ok: true; headers: Record<string, string> } | { ok: false; missing: string[] } {
  const missing = new Set<string>()
  const fill = (marker: string, name: string) => {
    if (Object.hasOwn(secrets, name)) return secrets[name]
    missing.add(name)
    return marker
  }
  const filled = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, value.replace(SECRET, fill)]))
  return missing.size > 0 ? { ok: false, missing: [...missing] } : { ok: true, headers: filled }
}

// 宛先は要求の header をそのまま返すことがある。短い値が長い値の一部のときに残りが出ないよう、長い順に置き換える
export function masker(secrets: HookDeps["secrets"]): (text: string) => string {
  const values = Object.values(secrets).flatMap((s) => Object.values(s))
  const forms = [...new Set(values.flatMap((v) => [v, JSON.stringify(v).slice(1, -1), encodeURIComponent(v)]))].filter((v) => v.length > 0).sort((a, b) => b.length - a.length)
  return (text) => forms.reduce((masked, form) => masked.replaceAll(form, "***"), text)
}
