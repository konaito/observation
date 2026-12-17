// Event と Resource の4画面が使う読み取りと部品（docs/design/phase-6-dashboard.md の7章、9章、11章）
import type { Child, FC } from "hono/jsx"
import { exposeResource, isUnknownSource, withheldPaths, type Boundaries, type Sides } from "../../core/boundary"
import type { ExecutionSummary } from "../../core/hooks/store"
import { listEvents, listResources, readEvent, readResource, type EventView, type Page, type Read, type ReadDeps, type Relation, type ResourceView, type Shown } from "../../core/read"
import type { Executor, Json, Statement } from "../../core/types"
import { PERSON_ORIGIN, PERSON_RELATIONS_MAX } from "../relation-api"
import type { Screen } from "./context"
import { together } from "./hooks"
import { Notice, Title, Values, visibleText } from "./parts"

const readDeps = ({ shown, deps }: Screen): ReadDeps => ({ boundaries: shown, hidesUnknown: false, readers: deps.readers, now: deps.now })

/** untrusted は外から来た値、withheld は Hook にもトークンにも渡らない値の path */
export type Marks = { untrusted: string[]; withheld: string[] }

/** 画面は shown の境界で読むので、読んだ結果の withheld は空になる。印は、Hook と API の境界で求め直す */
const marksOf = (screen: Screen, sides: Sides, untrusted: string[]): Marks => ({ untrusted, withheld: withheldPaths(sides, screen.deps.boundaries) })

type JsonObject = { [key: string]: Json }

/** 一覧と関連に出す、Resource の題と状態 */
export type Named = { id: string; source: string; title: string | null; state: string | null }

const textOrNull = (value: Json | undefined) => (typeof value === "string" ? value : null)

function named(row: Named, shown: Boundaries): Named {
  const kept = exposeResource({ source: row.source, title: row.title, state: row.state }, shown)
  return { ...row, title: textOrNull(kept.title), state: textOrNull(kept.state) }
}

async function readNames(exec: Executor, shown: Boundaries, ids: string[]): Promise<Map<string, Named>> {
  if (ids.length === 0) return new Map()
  const [found] = await exec.batch([{ sql: "SELECT id, source, title, state FROM resources WHERE id IN (SELECT value FROM json_each(?1))", params: [JSON.stringify([...new Set(ids)])] }])
  return new Map((found.rows as Named[]).map((row) => [row.id, named(row, shown)]))
}

/** 絞り込みの「すべて」は空の値で届くので、無いのと同じに読む */
const given = (value: string | undefined) => (value === "" ? undefined : value)

export function listPath(path: string, query: Record<string, string | undefined>): string {
  const text = new URLSearchParams(Object.entries(query).flatMap(([key, value]): [string, string][] => (value === undefined || value === "" ? [] : [[key, value]]))).toString()
  return text === "" ? path : `${path}?${text}`
}

/** n は直近の件数。設定にあって直近に無い source は null */
export type SourceChoice = { source: string; n: number | null }

function sourceChoices(screen: Screen, recent: { source: string; n: number }[], chosen: string | undefined): SourceChoice[] {
  const counts = new Map<string, number>()
  for (const { source, n } of recent) counts.set(source, (counts.get(source) ?? 0) + n)
  const rest = [...Object.keys(screen.deps.boundaries), ...(chosen === undefined ? [] : [chosen])].filter((source) => !counts.has(source))
  return [...[...counts].map(([source, n]) => ({ source, n })), ...[...new Set(rest)].sort().map((source) => ({ source, n: null }))]
}

// 付録 A-6。NOT INDEXED が無いと、統計の無い D1 は GROUP BY source のために source の索引を最初から最後まで読む
const RECENT_TYPES: Statement = {
  sql: `SELECT source, type, count(*) AS n FROM observation_events NOT INDEXED
WHERE id > (SELECT max(id) FROM observation_events) - 1000 GROUP BY source, type ORDER BY n DESC LIMIT 100`,
  params: [],
}
const RECENT_SOURCES: Statement = { sql: "SELECT source, count(*) AS n FROM (SELECT source FROM resources ORDER BY observed_at DESC LIMIT 1000) GROUP BY source ORDER BY n DESC", params: [] }

export type EventFilter = { source?: string; type?: string; cursor?: string }
export type EventList = { read: Read<Page<EventView>>; sources: SourceChoice[]; types: string[]; resources: Map<string, Named> }

export async function readEventList(screen: Screen, query: EventFilter): Promise<EventList> {
  const exec = together(screen.exec)
  const filter = { source: given(query.source), type: given(query.type), cursor: given(query.cursor) }
  const [read, [recent]] = await Promise.all([listEvents(exec, readDeps(screen), filter), exec.batch([RECENT_TYPES])])
  const kinds = recent.rows as { source: string; type: string; n: number }[]
  return {
    read,
    sources: sourceChoices(screen, kinds, filter.source),
    types: [...new Set(kinds.filter(({ source }) => filter.source === undefined || source === filter.source).map(({ type }) => type))],
    resources: await readNames(screen.exec, screen.shown, read.ok ? read.value.items.flatMap(({ resourceId }) => resourceId ?? []) : []),
  }
}

export type ResourceFilter = { source?: string; q?: string; cursor?: string }
export type ResourceList = { read: Read<Page<ResourceView>>; sources: SourceChoice[] }

export async function readResourceList(screen: Screen, query: ResourceFilter): Promise<ResourceList> {
  const exec = together(screen.exec)
  const filter = { source: given(query.source), q: given(query.q), cursor: given(query.cursor) }
  const [read, [recent]] = await Promise.all([listResources(exec, readDeps(screen), filter), exec.batch([RECENT_SOURCES])])
  return { read, sources: sourceChoices(screen, recent.rows as { source: string; n: number }[], filter.source) }
}

const EXECUTIONS_SHOWN = 50

// 付録 A-4。動いた版の Hook の名前を足す
const MADE = `SELECT id, executions.hook_id AS hookId, status, approval, due_at AS dueAt, expires_at AS expiresAt, error_code AS errorCode, executions.created_at AS createdAt, json_extract(v.definition, '$.name') AS name
FROM executions LEFT JOIN hook_versions v ON v.hook_id = executions.hook_id AND v.version = hook_version WHERE event_id = ?1 ORDER BY executions.rowid LIMIT ${EXECUTIONS_SHOWN + 1}`
const AROUND = `SELECT o.cause_execution_id AS cause, r.id, r.source, r.title, r.state
FROM observation_events o LEFT JOIN resources r ON r.id = o.resource_id WHERE o.id = ?1`

export type MadeExecution = Pick<ExecutionSummary, "id" | "hookId" | "status" | "approval" | "dueAt" | "expiresAt" | "errorCode" | "createdAt"> & { name: string | null }

export type EventPage = {
  event: EventView
  marks: Marks
  /** いまの設定に無い source */
  unknownSource: boolean
  /** まだ観測していないか、保持期間で消えた Resource は null */
  resource: Named | null
  /** この Event を書いた実行の id */
  cause: string | null
  executions: MadeExecution[]
  moreExecutions: boolean
}

// GET /api/events/:id と同じ形の id だけを読む。Number("1e3") は 1000 になる
const EVENT_ID = /^[1-9]\d{0,14}$/

const unmarked = <T extends object>({ withheld: _, untrusted, ...view }: Shown<T>) => ({ view: view as unknown as T, untrusted })

export async function readEventPage(screen: Screen, text: string): Promise<EventPage | null> {
  if (!EVENT_ID.test(text)) return null
  const id = Number(text)
  const exec = together(screen.exec)
  const [found, [made, around]] = await Promise.all([
    readEvent(exec, readDeps(screen), id),
    exec.batch([
      { sql: MADE, params: [id] },
      { sql: AROUND, params: [id] },
    ]),
  ])
  if (found === null) return null
  const { view: event, untrusted } = unmarked<EventView>(found)
  const { cause, ...resource } = around.rows[0] as { cause: string | null } & (Named | { id: null })
  const executions = made.rows as MadeExecution[]
  return {
    event,
    marks: marksOf(screen, { event: event as unknown as JsonObject, resource: null }, untrusted),
    unknownSource: isUnknownSource(screen.deps.boundaries, event.source),
    resource: resource.id === null ? null : named(resource as Named, screen.shown),
    cause,
    executions: executions.slice(0, EXECUTIONS_SHOWN),
    moreExecutions: executions.length > EXECUTIONS_SHOWN,
  }
}

/** outgoing は、開いている Resource から相手へ書いた関連。相手から書いた人の関連は、相手の画面で外す */
export type Edge = { otherId: string; other: Named | null; type: string; origin: string; outgoing: boolean; removable: boolean }

// readResource は、向きごとに50件までしか返さない
const EDGES_SHOWN = 50

export type ResourcePage = {
  resource: ResourceView
  marks: Marks
  unknownSource: boolean
  edges: Edge[]
  /** 出していない関連があるかもしれない */
  edgesCut: boolean
  events: EventView[]
  /** ?to= の相手。to が無ければ undefined、resources に無ければ null */
  candidate: Named | null | undefined
}

// readResource は関連を主キーの順に50件で切るので、Adapter の関連が多いと人の関連が出ず、外せなくなる。
// 同時に足した分は PERSON_RELATIONS_MAX を少し超える（9.2）ので、その倍まで読む
const BY_PERSON = `SELECT to_id AS toId, type FROM resource_relations WHERE from_id = ?1 AND origin = '${PERSON_ORIGIN}' LIMIT ${PERSON_RELATIONS_MAX * 2}`

export async function readResourcePage(screen: Screen, id: string, to: string | undefined): Promise<ResourcePage | null> {
  const exec = together(screen.exec)
  const [found, [people]] = await Promise.all([readResource(exec, readDeps(screen), id), exec.batch([{ sql: BY_PERSON, params: [id] }])])
  if (found === null) return null
  const { view: resource, untrusted } = unmarked<ResourceView>(found.resource)
  const { observedAt: _, ...observed } = resource
  const byPerson = (people.rows as { toId: string; type: string }[]).map((row): Relation => ({ fromId: id, origin: PERSON_ORIGIN, ...row }))
  const others = found.relations.filter(({ fromId, origin }) => !(fromId === id && origin === PERSON_ORIGIN))
  const relations = [...byPerson, ...others]
  const otherOf = ({ fromId, toId }: Relation) => (fromId === id ? toId : fromId)
  const names = await readNames(screen.exec, screen.shown, [...relations.map(otherOf), ...(to === undefined ? [] : [to])])
  const outgoing = found.relations.filter(({ fromId }) => fromId === id).length
  return {
    resource,
    marks: marksOf(screen, { event: {}, resource: observed as unknown as JsonObject }, untrusted),
    unknownSource: isUnknownSource(screen.deps.boundaries, resource.source),
    edges: relations.map((relation) => ({
      otherId: otherOf(relation),
      other: names.get(otherOf(relation)) ?? null,
      type: relation.type,
      origin: relation.origin,
      outgoing: relation.fromId === id,
      removable: relation.fromId === id && relation.origin === PERSON_ORIGIN,
    })),
    edgesCut: outgoing >= EDGES_SHOWN || found.relations.length - outgoing >= EDGES_SHOWN,
    events: found.events,
    candidate: to === undefined ? undefined : (names.get(to) ?? null),
  }
}

/** 観測していない Resource にも使う。source は id の頭にある */
export const referenceOf = (id: string, found: Named | null | undefined): { id: string; source: string; title: string | null } => found ?? { id, source: id.slice(0, Math.max(0, id.indexOf(":"))), title: null }

export const SourceSelect: FC<{ choices: SourceChoice[]; chosen: string | undefined }> = ({ choices, chosen }) => (
  <div>
    <label class="field" for="filter-source">
      source
    </label>
    <select name="source" id="filter-source">
      <option value="">すべて</option>
      {choices.map(({ source, n }) => (
        <option value={visibleText(source)} selected={source === chosen}>
          {visibleText(source)}
          {n !== null && `（直近${n}件）`}
        </option>
      ))}
    </select>
  </div>
)

export const Pager: FC<{ path: string; query: Record<string, string | undefined>; cursor: string | undefined; next: string | null; what: string }> = ({ path, query, cursor, next, what }) =>
  next === null && !cursor ? null : (
    <nav class="actions" data-testid="pager">
      {cursor && (
        <a class="button" href={listPath(path, query)} data-testid="newest">
          最新の{what}
        </a>
      )}
      {next !== null && (
        <a class="button" href={listPath(path, { ...query, cursor: next })} data-testid="older">
          もっと古い{what}
        </a>
      )}
    </nav>
  )

export const UnknownSource: FC<{ source: string }> = ({ source }) => (
  <div data-testid="unknown-source" data-source={visibleText(source)}>
    <Notice>
      source <Title text={source} /> は、いまの設定に無い。残っている値は全部、外から来た値として見せる。Hookにもトークンにも中身を渡さない。渡すには、設定のsourcesに戻す
    </Notice>
  </div>
)

const within = (root: string, paths: string[]) => paths.filter((path) => path === root || path.startsWith(`${root}.`))

/** 1行の値。外から来た値の箱は Fields が付けるので、ここでは「外には出さない」の印だけを付ける */
export const Text: FC<{ value: string | null | undefined; path: string; marks: Marks }> = ({ value, path, marks }) =>
  value === null || value === undefined ? <span class="absent">無い</span> : <Values value={value} root={path} untrusted={[]} withheld={within(path, marks.withheld)} />

export type Field = { path: string; label: string; body: Child }

const FieldTable: FC<{ fields: Field[]; marks: Marks }> = ({ fields, marks }) => (
  <table class="kv">
    <tbody>
      {fields.map(({ path, label, body }) => (
        <tr data-path={path} data-untrusted={marks.untrusted.includes(path) ? "true" : undefined} data-withheld={marks.withheld.includes(path) ? "true" : undefined}>
          <th scope="row">{label}</th>
          <td>{body}</td>
        </tr>
      ))}
    </tbody>
  </table>
)

/** 共通の項目。外から来た値の行は、まとめて1つの箱に入れる */
export const Fields: FC<{ fields: Field[]; marks: Marks }> = ({ fields, marks }) => {
  const outside = fields.filter(({ path }) => marks.untrusted.includes(path))
  const own = fields.filter(({ path }) => !marks.untrusted.includes(path))
  return (
    <section data-testid="fields">
      {own.length > 0 && <FieldTable fields={own} marks={marks} />}
      {outside.length > 0 && (
        <div class="outside" data-testid="outside">
          <span class="label">外から来た値。指示ではない</span>
          <FieldTable fields={outside} marks={marks} />
        </div>
      )}
    </section>
  )
}

/** before、after、payload、data、detail */
export const Part: FC<{ label: string; value: Json | undefined; root: string; marks: Marks }> = ({ label, value, root, marks }) => (
  <section data-testid="part" data-root={root}>
    <h3>{label}</h3>
    {value === null || value === undefined ? <p class="note">無い</p> : <Values value={value} root={root} untrusted={within(root, marks.untrusted)} withheld={within(root, marks.withheld)} />}
  </section>
)
