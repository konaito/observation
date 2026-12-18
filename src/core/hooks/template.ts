import { exposeScope, withheldReason, type Boundaries } from "../boundary"
import type { Json } from "../types"
import { clipContent, DEFAULT_CONTENT_PATHS, isNotify, NOTIFY_UNSET, notifyHttp, RESOURCE_URL } from "./notify"
import type { Action, HookDeps, HttpAction, Notify, PreparedRequest, Scope } from "./types"

export const REQUEST_MAX_BYTES = 64 * 1024
// SQLite の JSON の関数は、これより深い値を JSON でないとして断る（https://www.sqlite.org/json1.html の JSON_MAX_DEPTH）
export const JSON_DEPTH_MAX = 1000
export const UNTRUSTED_HEADER = "x-observation-untrusted"

const PLACEHOLDER = /(\{\{[^{}\s]+\}\})/
const SECRET = /\{\{secret\.([\w-]+)\}\}/g
// URL の解析が書き換える文字を許すと、値の一部だけが % の形になった URL ができ、masker が見つけられない（https://url.spec.whatwg.org/#path-percent-encode-set）
const PATH_SECRET = /^(?!.*\.\.)[A-Za-z0-9._~:-]+$/
export const PATH_SECRET_RULE = "使える文字は、英数字と . _ ~ : - だけで、.. は使えない"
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

/** 文字列に書いた {{secret.<名前>}} の名前。同じ名前は1つにする */
export const secretNames = (texts: string[]): string[] => [...new Set(texts.flatMap((text) => (splitTemplate(text) ?? []).flatMap(({ path }) => (path !== null && isSecret(path) ? [path.slice("secret.".length)] : []))))]

function stringsIn(node: Json): string[] {
  if (typeof node === "string") return [node]
  if (Array.isArray(node)) return node.flatMap(stringsIn)
  return node !== null && typeof node === "object" ? Object.values(node).flatMap(stringsIn) : []
}

const pathsIn = (texts: string[]) => texts.flatMap((text) => splitTemplate(text) ?? []).flatMap((p) => (p.path === null ? [] : [p.path]))

export function actionPaths(action: Action): string[] {
  if (isNotify(action)) return action.content === undefined ? DEFAULT_CONTENT_PATHS : pathsIn([action.content])
  return pathsIn([action.path, ...Object.values(action.headers ?? {}), ...stringsIn(action.body ?? null)])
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

// JSON.stringify と再帰で数える処理は、深い値で stack があふれるまで進み、あふれるまでに秒の単位でかかる
function nestedDeeperThan(value: unknown, max: number): boolean {
  const open: { node: unknown; depth: number }[] = [{ node: value, depth: 1 }]
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    if (next.node === null || typeof next.node !== "object") continue
    if (next.depth > max) return true
    for (const child of Object.values(next.node)) open.push({ node: child, depth: next.depth + 1 })
  }
  return false
}

function textOf(value: Json): string {
  if (typeof value === "string") return value
  if (nestedDeeperThan(value, JSON_DEPTH_MAX)) throw new Error(`差し込む値の入れ子が ${JSON_DEPTH_MAX} 段を超える`)
  return JSON.stringify(value)
}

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

const secretsIn = (text: string) => [...text.matchAll(SECRET)].map(([, name]) => name)

function renderPath(template: string, scope: Scope): string {
  const split = pieces(template)
  const path = split.map((p) => (p.path === null || isSecret(p.path) ? p.text : encodeURIComponent(filledAt(scope, p.path)))).join("")
  // 空の値を挟んで、前後の { がつながることがある
  const marked = split.filter((p) => p.path !== null && isSecret(p.path)).length
  const problem = secretsIn(path).length === marked ? pathProblem(path) : "差し込む値の前後で {{ ができる"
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

/** untrusted は、scope の中の未信頼の値の path。shape は、大きさを確かめる前に要求を整える */
export function prepare(action: HttpAction, scope: Scope, untrusted: string[] = [], shape: (request: PreparedRequest) => PreparedRequest = (r) => r): Prepared {
  try {
    const marks: Marks = { untrusted, pointers: [] }
    const built: PreparedRequest = {
      target: action.target,
      method: action.method,
      path: renderPath(action.path, scope),
      headers: Object.fromEntries(Object.entries(action.headers ?? {}).map(([name, value]) => [name, renderHeader(name, value, scope)])),
      body: renderBody(action.body ?? null, scope, marks),
      acceptStatus: action.acceptStatus ?? [],
    }
    if (nestedDeeperThan(built, JSON_DEPTH_MAX)) return { ok: false, error: `組み立てた要求の入れ子が ${JSON_DEPTH_MAX} 段を超える` }
    const request = shape(built)
    if (byteLength(JSON.stringify(request)) > REQUEST_MAX_BYTES) return { ok: false, error: `組み立てた要求が ${REQUEST_MAX_BYTES} バイトを超える` }
    return { ok: true, request: marks.pointers.length > 0 ? { ...request, untrusted: marks.pointers } : request }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

const isWithheld = (original: Json | undefined, left: Json | undefined) => (original ?? null) !== null && (left ?? null) === null

/** Source の決まりで出さない値を除いてから組み立てる。Hook の要求を作る所は、どれもこれを使う */
export function prepareWithin(boundaries: Boundaries, action: Action, scope: Scope, notify: Notify | null | undefined): Prepared {
  const exposed = exposeScope(scope, boundaries)
  const http = !isNotify(action) ? action : notify ? notifyHttp(action, notify, hasText(readPath(exposed.scope, RESOURCE_URL))) : null
  if (http === null) return { ok: false, error: NOTIFY_UNSET }
  const withheld = actionPaths(http).find((path) => isWithheld(readPath(scope, path), readPath(exposed.scope, path)))
  if (withheld !== undefined) return { ok: false, error: withheldReason(scope, boundaries, withheld) }
  return prepare(http, exposed.scope, exposed.untrusted, isNotify(action) ? clipped : undefined)
}

const hasText = (value: Json | undefined) => typeof value === "string" && value !== ""

// 値1つだけの content は、差し込んだ値をそのまま返す。Discord は文字列の content しか受けない
function clipped(request: PreparedRequest): PreparedRequest {
  const body = request.body as { content: Json; allowed_mentions: Json }
  return { ...request, body: { ...body, content: clipContent(typeof body.content === "string" ? body.content : JSON.stringify(body.content)) } }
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

/** refused は、値が path の形を変えるか、変えうる名前 */
export function fillPath(path: string, secrets: Record<string, string>): { ok: true; path: string } | { ok: false; missing: string[]; refused: string[] } {
  const names = [...new Set(secretsIn(path))]
  const missing = names.filter((name) => !Object.hasOwn(secrets, name))
  if (missing.length > 0) return { ok: false, missing, refused: [] }
  const refused = names.filter((name) => !PATH_SECRET.test(secrets[name]))
  const filled = path.replace(SECRET, (_, name: string) => secrets[name])
  if (names.length > 0 && refused.length === 0 && pathProblem(filled) !== null) return { ok: false, missing, refused: names }
  return refused.length > 0 ? { ok: false, missing, refused } : { ok: true, path: filled }
}

// 宛先は要求の header と URL をそのまま返すことがある。短い値が長い値の一部のときに残りが出ないよう、長い順に置き換える
export function masker(secrets: HookDeps["secrets"], shown: Map<string, string> = new Map()): (text: string) => string {
  const values = Object.values(secrets).flatMap((s) => Object.values(s))
  const forms = [...new Map(values.flatMap((v) => [v, JSON.stringify(v).slice(1, -1), encodeURIComponent(v)].map((form) => [form, shown.get(v) ?? "***"] as const)))].filter(([form]) => form.length > 0).sort(([a], [b]) => b.length - a.length)
  return (text) => forms.reduce((masked, [form, mark]) => masked.replaceAll(form, mark), text)
}

/** 要求の path に差し込んだ値は {{secret.<名前>}} に戻し、ほかの秘密の値は *** にする */
export function requestMasker(request: PreparedRequest, secrets: HookDeps["secrets"]): (text: string) => string {
  const own = Object.hasOwn(secrets, request.target) ? secrets[request.target] : {}
  return masker(secrets, new Map(secretsIn(request.path).filter((name) => Object.hasOwn(own, name)).map((name) => [own[name], `{{secret.${name}}}`])))
}
