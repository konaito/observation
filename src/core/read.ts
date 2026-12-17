// 観測した中身を読む（docs/design/phase-5-ai.md の8章）。REST の口と MCP の道具が、同じ関数を別の ReadDeps で呼ぶ
import { exposeScope, isUnknownSource, withheldPaths, type Boundaries, type Sides } from "./boundary"
import { DEPTH_MAX } from "./hooks/dispatch"
import type { SourceReader } from "./hooks/types"
import type { Executor, Json, Statement } from "./types"

/**
 * REST は sourceBoundaries と hidesUnknown: false、MCP は aiBoundaries と hidesUnknown: true を渡す。
 * hidesUnknown なら、isUnknownSource の source の Event と Resource を、id も含めて返さない
 */
export type ReadDeps = { boundaries: Boundaries; hidesUnknown: boolean; readers: Record<string, SourceReader>; now: () => number }

/** withheld は出さなかった値の path、untrusted は返した値のうち未信頼の値の path */
export type Shown<T> = T & { withheld: string[]; untrusted: string[] }
/** scanned は、窓で読む口が調べた行の数（8.3） */
export type Page<T> = { items: Shown<T>[]; nextCursor: string | null; scanned: number }

/** 時刻は Unix ミリ秒。省けるキーは、境界で出さないときに無い */
export type EventView = {
  id: number
  source: string
  type: string
  deduplicationKey: string
  resourceId: string | null
  occurredAt: number
  receivedAt: number
  actor?: string | null
  before?: Json
  after?: Json
  /** 一覧には入れない */
  payload?: Json
}
export type ResourceView = {
  id: string
  source: string
  type: string
  externalId: string
  state: string | null
  createdAt: number | null
  updatedAt: number
  observedAt: number
  title?: string | null
  url?: string | null
  data?: Json
  /** 一覧には入れない */
  detail?: Json
}
export type Relation = { fromId: string; toId: string; type: string; origin: string }
export type Relations = { relations: Relation[]; truncated: boolean }
export type ResourceDetail = { resource: Shown<ResourceView>; events: Shown<EventView>[]; relations: Relation[] }

/** 引数は、URL の文字列のまま渡す。形の検査は、REST と MCP で同じになるよう、ここの関数が行う */
export type EventQuery = { since?: string; until?: string; source?: string; type?: string; resource?: string; cursor?: string; limit?: string }
export type ResourceQuery = { source?: string; type?: string; state?: string; q?: string; cursor?: string; limit?: string }
export type RelationQuery = { resource?: string; depth?: string }

export type QueryProblem = { path: string; message: string }
export type Read<T> = { ok: true; value: T } | { ok: false; problems: QueryProblem[] }

const LIMIT_DEFAULT = 50
const LIMIT_MAX = 200
// 1回の呼び出しで調べる行の上限（8.3、8.4）
const WINDOW = 1000
const TITLE_WINDOW = 2000
const RESOURCE_EVENTS = 20
const RESOURCE_RELATIONS = 50
const RELATIONS_MAX = 1000
const FIRST_HOP_MAX = 50
const TEXT_MAX = 500
const TYPE_MAX = 200
const Q_MAX = 200

type JsonObject = { [key: string]: Json }
type Param = string | number
export type Cond = { sql: string; params: Param[] }
type Row = Record<string, unknown>

type Parse<T> = (text: string) => { value: T } | { message: string }

/** 知らない引数は断る。出さない値で絞る引数を、書き間違いのまま絞らずに返すと、絞ったつもりの一覧になる */
function argsOf(query: object, keys: readonly string[]) {
  const problems: QueryProblem[] = Object.keys(query)
    .filter((key) => !keys.includes(key))
    .map((path) => ({ path, message: "知らない引数" }))
  const raw = query as Record<string, unknown>
  function take<T>(key: string, parse: Parse<T>): T | undefined {
    const value = raw[key]
    if (value === undefined) return undefined
    const parsed = typeof value === "string" ? parse(value) : { message: "文字列にする" }
    if ("message" in parsed) {
      problems.push({ path: key, message: parsed.message })
      return undefined
    }
    return parsed.value
  }
  return { problems, take }
}

const textOf =
  (max: number): Parse<string> =>
  (text) =>
    text.length === 0 || text.length > max ? { message: `1〜${max}文字にする` } : { value: text }

const limitOf: Parse<number> = (text) => (/^[1-9]\d{0,2}$/.test(text) && Number(text) <= LIMIT_MAX ? { value: Number(text) } : { message: `1〜${LIMIT_MAX}の整数にする` })

// 時刻を書くなら時差も要る。時差の無い時刻は、Worker と手元で違う時刻に読まれる
const ISO = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/
const instantOf: Parse<number> = (text) => {
  if (/^\d{1,15}$/.test(text)) return { value: Number(text) }
  const ms = ISO.test(text) ? Date.parse(text) : Number.NaN
  return Number.isNaN(ms) ? { message: "Unix ミリ秒か ISO 8601 にする。時刻を書くなら Z か +09:00 のような時差も書く" } : { value: ms }
}

type TypeMatch = { exact: string } | { prefix: string }
const typeOf: Parse<TypeMatch> = (text) => {
  if (text.length === 0 || text.length > TYPE_MAX) return { message: `1〜${TYPE_MAX}文字にする` }
  const head = text.slice(0, -1)
  if (text.endsWith(".*") && head.length > 1 && !head.includes("*")) return { value: { prefix: head } }
  return text.includes("*") ? { message: "前方一致は example.* のように、最後の . の後に * を1つだけ書く" } : { value: { exact: text } }
}

const depthOf: Parse<1 | 2> = (text) => (text === "1" || text === "2" ? { value: Number(text) as 1 | 2 } : { message: "1 か 2 にする" })

// カーソルには、読み方の名前と、最後の1件の並びの値を入れる。別の読み方のカーソルで続きを読むと、並びの値の意味が違う
const toBase64Url = (text: string) => btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
const encodeCursor = (by: string, at: number[]) => toBase64Url(JSON.stringify([by, ...at]))

const cursorOf =
  (by: string, size: number): Parse<number[]> =>
  (text) => {
    const broken = { message: "読めないカーソル。nextCursor の値をそのまま渡す" }
    let decoded: unknown
    try {
      decoded = JSON.parse(atob(text.replace(/-/g, "+").replace(/_/g, "/")))
    } catch {
      return broken
    }
    if (!Array.isArray(decoded) || typeof decoded[0] !== "string") return broken
    if (decoded[0] !== by) return { message: "別の絞り方で受けたカーソル。同じ絞り方で読む" }
    const at = decoded.slice(1)
    return at.length === size && at.every((v) => Number.isSafeInteger(v)) ? { value: at as number[] } : broken
  }

// resourceId() は "<source>:<external_id>" で作る。source の id は lib/settings.ts の SOURCE_ID の検査で : を含まないので、最初の : の前が source になる
const sourceOfResourceId = (id: string): string | undefined => {
  const at = id.indexOf(":")
  return at > 0 ? id.slice(0, at) : undefined
}

/** MCP の読み方で、決まりの無い source の Resource を指す id か。外の id を出さず、隠した source の有る無しも当てさせない */
const hidesId = (deps: ReadDeps, id: string) => deps.hidesUnknown && isUnknownSource(deps.boundaries, sourceOfResourceId(id))
const hidesSource = (deps: ReadDeps, source: string) => deps.hidesUnknown && isUnknownSource(deps.boundaries, source)

const knownList = (deps: ReadDeps) => JSON.stringify(Object.keys(deps.boundaries))
const knownSources = (deps: ReadDeps): Cond[] => (deps.hidesUnknown ? [{ sql: "source IN (SELECT value FROM json_each(?))", params: [knownList(deps)] }] : [])

// 深さ DEPTH_MAX の Event の実行は、送らない記録だけが残る。その実行の id から元の Event までは、1段多い
const CAUSE_HOPS_MAX = DEPTH_MAX + 1

// D1 は IN (SELECT ...) を当てるたびに rows_read を1行数える。さかのぼる段ごとに当てるので、一覧を [["a"],["b"]] の文字列のまま探す
const inList = (value: string) => `instr(up.list, '[' || json_quote(${value}) || ']') > 0`

/**
 * MCP の読み方で、実行から派生した値を出してよいかの条件（docs/design/phase-5-ai.md の7.4と8.2）。
 * 実行の結果、介入、causedBy の Event は、きっかけの Event と、その Event が指す Resource の中身を引き継ぐ。元の Event までさかのぼった
 * 全部の Event で、source と、指す Resource の source に決まりがあるときだけ出す。途中の Event か実行が保持期間で消えたか、
 * 鎖が CAUSE_HOPS_MAX 段より深くて、元に届かなければ出さない。
 * executionId には、外の表の実行の id の列を書く
 */
export const knownCause = (deps: ReadDeps, executionId: string): Cond[] =>
  deps.hidesUnknown
    ? [
        {
          sql:
            `(WITH RECURSIVE up(execution_id, known, list, hops) AS (SELECT ${executionId}, 1, ?, 0 UNION ALL ` +
            `SELECT o.cause_execution_id, ${inList("o.source")} AND (o.resource_id IS NULL OR ${inList("substr(o.resource_id, 1, instr(o.resource_id, ':') - 1)")}), up.list, up.hops + 1 ` +
            `FROM up JOIN executions x ON x.id = up.execution_id JOIN observation_events o ON o.id = x.event_id WHERE up.known AND up.hops < ${CAUSE_HOPS_MAX}) ` +
            "SELECT coalesce(max(known), 0) FROM up WHERE hops > 0 AND execution_id IS NULL)",
          params: [JSON.stringify(Object.keys(deps.boundaries).map((source) => [source]))],
        },
      ]
    : []

const knownEventCause = (deps: ReadDeps): Cond[] =>
  knownCause(deps, "observation_events.cause_execution_id").map((c) => ({ sql: `observation_events.cause_execution_id IS NULL OR ${c.sql}`, params: c.params }))

/** 1件ずつ読む文に足す列。MCP の読み方でだけ cause_known を返す */
const causeColumn = (deps: ReadDeps): Cond => knownEventCause(deps).map((c) => ({ sql: `, (${c.sql}) AS cause_known`, params: c.params }))[0] ?? { sql: "", params: [] }
const hiddenCause = (deps: ReadDeps, row: object) => deps.hidesUnknown && !(row as Row).cause_known

const typeCond = (match: TypeMatch | undefined): Cond[] => {
  if (match === undefined) return []
  if ("exact" in match) return [{ sql: "type = ?", params: [match.exact] }]
  return [{ sql: "substr(type, 1, ?) = ?", params: [[...match.prefix].length, match.prefix] }]
}

const equals = (column: string, value: string | undefined): Cond[] => (value === undefined ? [] : [{ sql: `${column} = ?`, params: [value] }])
const atLeast = (column: string, value: number | undefined): Cond[] => (value === undefined ? [] : [{ sql: `${column} >= ?`, params: [value] }])
const atMost = (column: string, value: number | undefined): Cond[] => (value === undefined ? [] : [{ sql: `${column} <= ?`, params: [value] }])

// SQLite の lower() は ASCII だけを小さくする。同じ畳み方にしないと、SQL で落とした行を JS では当てる
const foldAscii = (text: string) => text.replace(/[A-Z]/g, (c) => c.toLowerCase())

/**
 * where は索引で範囲を決める条件、residual はその範囲の行に当てる条件。
 * residual があれば window 行までしか調べない。索引で読む口でも、当たらない条件で範囲の全部を歩かないため
 */
type Plan = {
  by: string
  table: string
  columns: readonly string[]
  /** 新しい順の並びの列。最後の列で1行に決まる */
  keys: readonly string[]
  where: Cond[]
  residual: Cond[]
  window: number
  /** 窓の最後の行がこれに当たれば、続きを読まない。当たらない行は並びの値と always の列しか持たない */
  ended?: (row: Row) => boolean
  always?: readonly string[]
}

const keyAlias = (i: number) => `k${i}`

function pageStatement(plan: Plan, cursor: number[] | undefined, size: number): Statement {
  const order = plan.keys.map((_, i) => `${keyAlias(i)} DESC`).join(", ")
  const after: Cond[] = cursor ? [{ sql: `(${plan.keys.join(", ")}) < (${cursor.map(() => "?").join(", ")})`, params: cursor }] : []
  const where = [...plan.where, ...after]
  const whereSql = where.length > 0 ? ` WHERE ${where.map((c) => c.sql).join(" AND ")}` : ""
  const whereParams = where.flatMap((c) => c.params)
  const selected = [...plan.columns, ...plan.keys.map((key, i) => `${key} AS ${keyAlias(i)}`)].join(", ")
  if (plan.residual.length === 0) return { sql: `SELECT ${selected}, 1 AS hit FROM ${plan.table}${whereSql} ORDER BY ${order} LIMIT ?`, params: [...whereParams, size] }
  const hit = plan.residual.map((c) => `(${c.sql})`).join(" AND ")
  const inner = `SELECT ${selected}, ${hit} AS hit FROM ${plan.table}${whereSql} ORDER BY ${order} LIMIT ?`
  // 当たらない行は並びの値だけを返す。窓の行を全部 Worker へ運ばないため
  const always = plan.always ?? []
  const outer = [...plan.keys.map((_, i) => keyAlias(i)), "hit", ...plan.columns.map((c) => (always.includes(c) ? c : `CASE WHEN hit THEN ${c} END AS ${c}`))].join(", ")
  return { sql: `SELECT ${outer} FROM (${inner}) ORDER BY ${order}`, params: [...plan.residual.flatMap((c) => c.params), ...whereParams, size] }
}

const keysOf = (plan: Plan, row: Row) => plan.keys.map((_, i) => row[keyAlias(i)] as number)

const EMPTY: Page<never> = { items: [], nextCursor: null, scanned: 0 }

async function readPage<T>(exec: Executor, plan: Plan, cursor: number[] | undefined, limit: number, show: (row: Row) => Shown<T> | null): Promise<Page<T>> {
  const size = plan.residual.length > 0 ? plan.window : limit + 1
  const [result] = await exec.batch([pageStatement(plan, cursor, size)])
  const rows = result.rows
  const items: Shown<T>[] = []
  let lastShown = -1
  for (const [i, row] of rows.entries()) {
    if (!row.hit) continue
    const shown = show(row)
    if (shown === null) continue
    if (items.length === limit) return { items, nextCursor: encodeCursor(plan.by, keysOf(plan, rows[lastShown])), scanned: lastShown + 1 }
    items.push(shown)
    lastShown = i
  }
  const last = rows.at(-1)
  const more = last !== undefined && rows.length === size && !plan.ended?.(last)
  return { items, nextCursor: more ? encodeCursor(plan.by, keysOf(plan, last)) : null, scanned: rows.length }
}

const EVENT_COLUMNS = ["id", "source", "type", "dedup_key", "resource_id", "actor", "occurred_at", "received_at", "before", "after"] as const
const RESOURCE_COLUMNS = ["id", "source", "type", "external_id", "title", "url", "state", "data", "created_at", "updated_at", "observed_at"] as const

type EventRow = { id: number; source: string; type: string; dedup_key: string; resource_id: string | null; actor: string | null; occurred_at: number; received_at: number; before: string | null; after: string | null }
type ResourceRow = {
  id: string
  source: string
  type: string
  external_id: string
  title: string | null
  url: string | null
  state: string | null
  data: string
  created_at: number | null
  updated_at: number
  observed_at: number
}

const parseObject = (text: string | null): Json => (text === null ? null : (JSON.parse(text) as Json))

// 本文を残す Source には、JSON でない本文を返す相手もある
function parsePayload(text: string): Json {
  try {
    return JSON.parse(text) as Json
  } catch {
    return text
  }
}

const eventView = (row: EventRow): EventView => ({
  id: row.id,
  source: row.source,
  type: row.type,
  deduplicationKey: row.dedup_key,
  resourceId: row.resource_id,
  actor: row.actor,
  occurredAt: row.occurred_at,
  receivedAt: row.received_at,
  before: parseObject(row.before),
  after: parseObject(row.after),
})

const resourceView = (row: ResourceRow): ResourceView => ({
  id: row.id,
  source: row.source,
  type: row.type,
  externalId: row.external_id,
  state: row.state,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  observedAt: row.observed_at,
  title: row.title,
  url: row.url,
  data: parseObject(row.data),
})

function shown<S extends Sides>(sides: S, deps: ReadDeps): { scope: S; withheld: string[]; untrusted: string[] } {
  const { scope, untrusted } = exposeScope(sides, deps.boundaries)
  return { scope, untrusted, withheld: withheldPaths(sides, deps.boundaries) }
}

function showEvent(deps: ReadDeps, view: EventView): Shown<EventView> | null {
  if (hidesSource(deps, view.source)) return null
  const hiddenResource = view.resourceId !== null && hidesId(deps, view.resourceId)
  const event = (hiddenResource ? { ...view, resourceId: null } : view) as unknown as JsonObject
  const { scope, withheld, untrusted } = shown({ event, resource: null }, deps)
  // resourceId より前の値はいつも出すので、先頭に置けば上からの並びになる
  return { ...(scope.event as unknown as EventView), withheld: hiddenResource ? ["event.resourceId", ...withheld] : withheld, untrusted }
}

function showResource(deps: ReadDeps, view: ResourceView): Shown<ResourceView> | null {
  if (hidesSource(deps, view.source)) return null
  // observedAt は Observation が観測した時刻で、並びとカーソルの値なので、決まりに通さない
  const { observedAt, ...rest } = view
  const { scope, withheld, untrusted } = shown({ event: {}, resource: rest as unknown as JsonObject }, deps)
  return { ...(scope.resource as unknown as ResourceView), observedAt, withheld, untrusted }
}

export async function listEvents(exec: Executor, deps: ReadDeps, query: EventQuery): Promise<Read<Page<EventView>>> {
  const args = argsOf(query, ["since", "until", "source", "type", "resource", "cursor", "limit"])
  const since = args.take("since", instantOf)
  const until = args.take("until", instantOf)
  const source = args.take("source", textOf(TEXT_MAX))
  const type = args.take("type", typeOf)
  const resource = args.take("resource", textOf(TEXT_MAX))
  const limit = args.take("limit", limitOf) ?? LIMIT_DEFAULT
  const base = { table: "observation_events", columns: EVENT_COLUMNS, window: WINDOW }
  const plan: Plan =
    resource !== undefined
      ? { ...base, by: "events.resource", keys: ["occurred_at", "id"], where: equals("resource_id", resource), residual: [...equals("source", source), ...typeCond(type), ...atLeast("received_at", since), ...atMost("received_at", until), ...knownSources(deps), ...knownEventCause(deps)] }
      : source !== undefined
        ? { ...base, by: "events.source", keys: ["received_at", "id"], where: [...equals("source", source), ...atLeast("received_at", since), ...atMost("received_at", until)], residual: [...typeCond(type), ...knownEventCause(deps)] }
        : {
            ...base,
            by: "events",
            keys: ["id"],
            where: [],
            residual: [...typeCond(type), ...atLeast("received_at", since), ...atMost("received_at", until), ...knownSources(deps), ...knownEventCause(deps)],
            always: ["received_at"],
            ended: since === undefined ? undefined : (row) => (row.received_at as number) < since,
          }
  const cursor = args.take("cursor", cursorOf(plan.by, plan.keys.length))
  if (args.problems.length > 0) return { ok: false, problems: args.problems }
  if ((resource !== undefined && hidesId(deps, resource)) || (source !== undefined && hidesSource(deps, source))) return { ok: true, value: EMPTY }
  const page = await readPage(exec, plan, cursor, limit, (row) => showEvent(deps, eventView(row as EventRow)))
  return { ok: true, value: page }
}

export async function readEvent(exec: Executor, deps: ReadDeps, id: number): Promise<Shown<EventView> | null> {
  const cause = causeColumn(deps)
  const [result] = await exec.batch([{ sql: `SELECT ${EVENT_COLUMNS.join(", ")}, payload${cause.sql} FROM observation_events WHERE id = ?`, params: [...cause.params, id] }])
  const row = result.rows[0] as (EventRow & { payload: string | null }) | undefined
  if (!row || hidesSource(deps, row.source) || hiddenCause(deps, row)) return null
  const reader = Object.hasOwn(deps.readers, row.source) ? deps.readers[row.source] : undefined
  const text = row.payload ?? (reader ? ((await reader.payloads(exec, [row.dedup_key])).get(row.dedup_key) ?? null) : null)
  return showEvent(deps, { ...eventView(row), payload: text === null ? null : parsePayload(text) })
}

export async function listResources(exec: Executor, deps: ReadDeps, query: ResourceQuery): Promise<Read<Page<ResourceView>>> {
  const args = argsOf(query, ["source", "type", "state", "q", "cursor", "limit"])
  const source = args.take("source", textOf(TEXT_MAX))
  const type = args.take("type", typeOf)
  const state = args.take("state", textOf(TEXT_MAX))
  const q = args.take("q", textOf(Q_MAX))
  const limit = args.take("limit", limitOf) ?? LIMIT_DEFAULT
  const folded = q === undefined ? undefined : foldAscii(q)
  const residual = [...typeCond(type), ...equals("state", state), ...(folded === undefined ? [] : [{ sql: "instr(lower(title), ?) > 0", params: [folded] }])]
  const plan: Plan = {
    by: source === undefined ? "resources" : "resources.source",
    table: "resources",
    columns: RESOURCE_COLUMNS,
    keys: ["observed_at", "rowid"],
    where: equals("source", source),
    residual: source === undefined ? [...residual, ...knownSources(deps)] : residual,
    window: q === undefined ? WINDOW : TITLE_WINDOW,
  }
  const cursor = args.take("cursor", cursorOf(plan.by, plan.keys.length))
  if (args.problems.length > 0) return { ok: false, problems: args.problems }
  if (source !== undefined && hidesSource(deps, source)) return { ok: true, value: EMPTY }
  // 題は、決まりを通した後の値で探す。出さない題で当たり外れを返すと、題の中身を1文字ずつ当てられる（8.2）
  const matches = (view: Shown<ResourceView>) => folded === undefined || (typeof view.title === "string" && foldAscii(view.title).includes(folded))
  const page = await readPage(exec, plan, cursor, limit, (row) => {
    const view = showResource(deps, resourceView(row as ResourceRow))
    return view && matches(view) ? view : null
  })
  return { ok: true, value: page }
}

type RelationRow = { from_id: string; origin: string; to_id: string; type: string }

const toRelation = (row: RelationRow): Relation => ({ fromId: row.from_id, toId: row.to_id, type: row.type, origin: row.origin })

const relationKey = (r: Relation) => JSON.stringify([r.fromId, r.origin, r.toId, r.type])

function visibleRelations(deps: ReadDeps, rows: RelationRow[], seen: Set<string>): Relation[] {
  return rows.map(toRelation).filter((r) => {
    const key = relationKey(r)
    if (seen.has(key) || hidesId(deps, r.fromId) || hidesId(deps, r.toId)) return false
    seen.add(key)
    return true
  })
}

/** ids の Resource から出る関連と、ids を指す関連を、合わせて limit 行まで読む */
async function edgesOf(exec: Executor, ids: string[], limit: number): Promise<RelationRow[]> {
  const list = JSON.stringify(ids)
  const [result] = await exec.batch([
    {
      sql:
        "SELECT from_id, origin, to_id, type FROM (" +
        "SELECT from_id, origin, to_id, type FROM resource_relations WHERE from_id IN (SELECT value FROM json_each(?)) " +
        "UNION ALL SELECT from_id, origin, to_id, type FROM resource_relations WHERE to_id IN (SELECT value FROM json_each(?))" +
        ") LIMIT ?",
      params: [list, list, limit],
    },
  ])
  return result.rows as RelationRow[]
}

async function readEdges(exec: Executor, deps: ReadDeps, ids: string[], limit: number, seen: Set<string>): Promise<{ relations: Relation[]; truncated: boolean }> {
  const rows = await edgesOf(exec, ids, limit + 1)
  return { relations: visibleRelations(deps, rows.slice(0, limit), seen), truncated: rows.length > limit }
}

export async function readResource(exec: Executor, deps: ReadDeps, id: string): Promise<ResourceDetail | null> {
  if (hidesId(deps, id)) return null
  const cause = causeColumn(deps)
  const [found, events, outgoing, incoming] = await exec.batch([
    { sql: `SELECT ${RESOURCE_COLUMNS.join(", ")} FROM resources WHERE id = ?`, params: [id] },
    { sql: `SELECT ${EVENT_COLUMNS.join(", ")}${cause.sql} FROM observation_events WHERE resource_id = ? ORDER BY occurred_at DESC, id DESC LIMIT ?`, params: [...cause.params, id, RESOURCE_EVENTS] },
    { sql: "SELECT from_id, origin, to_id, type FROM resource_relations WHERE from_id = ? LIMIT ?", params: [id, RESOURCE_RELATIONS] },
    { sql: "SELECT from_id, origin, to_id, type FROM resource_relations WHERE to_id = ? LIMIT ?", params: [id, RESOURCE_RELATIONS] },
  ])
  const row = found.rows[0] as ResourceRow | undefined
  if (!row) return null
  const reader = Object.hasOwn(deps.readers, row.source) ? deps.readers[row.source] : undefined
  const detail = reader ? (await reader.details(exec, [row.external_id])).get(row.external_id) : undefined
  const resource = showResource(deps, { ...resourceView(row), ...(detail && { detail }) })
  if (!resource) return null
  return {
    resource,
    events: (events.rows as EventRow[]).flatMap((e) => (hiddenCause(deps, e) ? [] : (showEvent(deps, eventView(e)) ?? []))),
    relations: visibleRelations(deps, [...(outgoing.rows as RelationRow[]), ...(incoming.rows as RelationRow[])], new Set()),
  }
}

export async function listRelations(exec: Executor, deps: ReadDeps, query: RelationQuery): Promise<Read<Relations>> {
  const args = argsOf(query, ["resource", "depth"])
  const resource = args.take("resource", textOf(TEXT_MAX))
  const depth = args.take("depth", depthOf) ?? 1
  if (resource === undefined && !args.problems.some((p) => p.path === "resource")) args.problems.push({ path: "resource", message: "Resource の id を書く" })
  if (args.problems.length > 0 || resource === undefined) return { ok: false, problems: args.problems }
  if (hidesId(deps, resource)) return { ok: true, value: { relations: [], truncated: false } }
  const seen = new Set<string>()
  if (depth === 1) return { ok: true, value: await readEdges(exec, deps, [resource], RELATIONS_MAX, seen) }
  const first = await readEdges(exec, deps, [resource], FIRST_HOP_MAX, seen)
  const next = [...new Set(first.relations.flatMap((r) => [r.fromId, r.toId]))].filter((id) => id !== resource)
  if (next.length === 0) return { ok: true, value: first }
  const second = await readEdges(exec, deps, next, RELATIONS_MAX - FIRST_HOP_MAX, seen)
  return { ok: true, value: { relations: [...first.relations, ...second.relations], truncated: first.truncated || second.truncated } }
}
