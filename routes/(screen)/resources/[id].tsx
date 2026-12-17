// GET と POST /resources/:id: いまの状態と、つながっているもの。人が関連を足し、外す（docs/design/phase-6-dashboard.md の3.2、7.1、9.1）
import type { Context } from "hono"
import type { FC } from "hono/jsx"
import { defineHandler } from "void"
import type { EventView } from "../../../src/core/read"
import type { Problem, Reply } from "../../../src/server/hook-api"
import { addRelation, PERSON_ORIGIN, RELATION_TYPE, removeRelation } from "../../../src/server/relation-api"
import { screenOf, type Screen } from "../../../src/server/screen/context"
import { readForm, type Form } from "../../../src/server/screen/form"
import { pathTo } from "../../../src/server/screen/nav"
import { Fields, Part, readResourcePage, referenceOf, Text, UnknownSource, type Edge, type Field, type ResourcePage } from "../../../src/server/screen/observed"
import { renderScreen, seeOther } from "../../../src/server/screen/page"
import { ExternalLink, Notice, Problems, Subject, Time, Title, visibleText } from "../../../src/server/screen/parts"

const DEFAULT_TYPE = "related"
const TYPES_ID = "relation-types"

type Typed = { to: string; type: string }
type View = { status: 200 | 400 | 409 | 413; typed: Typed; problems: Problem[] }

const missing = (c: Context) =>
  renderScreen(
    c,
    { title: "Resourceが無い", screen: "resources", status: 404 },
    <div data-testid="missing">
      <h2>Resourceが無い</h2>
      <Notice tone="bad">そのidのResourceは無い。まだ観測していないか、保持期間で消えた</Notice>
      <a href="/resources">一覧へ戻る</a>
    </div>,
  )

function fieldsOf({ resource, marks }: ResourcePage): Field[] {
  return [
    {
      path: "resource.id",
      label: "id",
      body: (
        <code data-testid="resource-id">
          <bdi>{visibleText(resource.id)}</bdi>
        </code>
      ),
    },
    { path: "resource.source", label: "source", body: <Title text={resource.source} /> },
    { path: "resource.type", label: "type", body: <Text value={resource.type} path="resource.type" marks={marks} /> },
    { path: "resource.title", label: "題", body: <Text value={resource.title} path="resource.title" marks={marks} /> },
    { path: "resource.state", label: "状態", body: <Text value={resource.state} path="resource.state" marks={marks} /> },
    {
      path: "resource.url",
      label: "外のURL",
      body: resource.url ? (
        <>
          <ExternalLink url={resource.url} />
          <Text value={resource.url} path="resource.url" marks={marks} />
        </>
      ) : (
        <span class="absent">無い</span>
      ),
    },
    { path: "resource.createdAt", label: "作られた時刻", body: <Time at={resource.createdAt} /> },
    { path: "resource.updatedAt", label: "変わった時刻", body: <Time at={resource.updatedAt} /> },
    { path: "resource.observedAt", label: "観測した時刻", body: <Time at={resource.observedAt} /> },
  ]
}

/** 見えない文字を含む id も外せるよう、hidden の値は住所と同じ書き方にする */
const RemoveForm: FC<{ edge: Edge }> = ({ edge }) => (
  <form method="post" data-testid="remove-relation">
    <input type="hidden" name="encodedTo" value={encodeURIComponent(edge.otherId)} />
    <input type="hidden" name="type" value={edge.type} />
    <button class="button" type="submit" name="do" value="remove" data-variant="danger">
      外す
    </button>
  </form>
)

const EdgeRow: FC<{ edge: Edge }> = ({ edge }) => {
  const { otherId, other, type, origin, outgoing, removable } = edge
  const byPerson = origin === PERSON_ORIGIN
  return (
    <tr data-testid="relation" data-other={visibleText(otherId)} data-type={visibleText(type)} data-origin={visibleText(origin)} data-direction={outgoing ? "out" : "in"} data-known={String(other !== null)}>
      <td class="main-cell">
        {other === null ? (
          <Title text={otherId} />
        ) : (
          <a href={pathTo.resource(otherId)}>
            <Subject resource={other} />
          </a>
        )}
      </td>
      <td>
        <Title text={type} />
      </td>
      <td>{outgoing ? "ここから相手へ" : "相手からここへ"}</td>
      <td>{other === null ? "観測していない" : other.state !== null && <Title text={other.state} />}</td>
      <td>{byPerson ? "人" : <Title text={origin} />}</td>
      <td>{removable ? <RemoveForm edge={edge} /> : byPerson && other !== null && <a href={`${pathTo.resource(otherId)}#relations`}>相手の画面で外す</a>}</td>
    </tr>
  )
}

const Edges: FC<{ page: ResourcePage }> = ({ page: { edges, edgesCut } }) => (
  <>
    {edges.length === 0 ? (
      <p class="note" data-testid="no-relations">
        関連は無い
      </p>
    ) : (
      <table class="cards" data-testid="relations">
        <thead>
          <tr>
            <th>相手</th>
            <th>type</th>
            <th>向き</th>
            <th>相手の状態</th>
            <th>書いた元</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {edges.map((edge) => (
            <EdgeRow edge={edge} />
          ))}
        </tbody>
      </table>
    )}
    {edgesCut && (
      <p class="note" data-testid="relations-cut">
        関連は、向きごとに50件まで出す。ここから人が書いた関連は全部出している
      </p>
    )}
  </>
)

/** 見えない文字を含む id は、見える形に替えると別の id になるので、欄に入れない */
const fillable = (to: string) => (visibleText(to) === to ? to : "")

/** ?to= の相手。欄の値は住所を作った人が決めたので、押す前に相手の題と状態を見せる（9.1） */
const Candidate: FC<{ to: string; found: ResourcePage["candidate"] }> = ({ to, found }) => (
  <div data-testid="candidate" data-known={String(Boolean(found))} data-filled={String(fillable(to) !== "")}>
    <Notice tone={found && fillable(to) !== "" ? undefined : "bad"}>
      {!found ? "開いた住所が書いた相手は、Resourceに無い" : fillable(to) === "" ? "開いた住所が書いた相手のidに見えない文字があるので、欄に入れていない" : "下の2つの欄は、開いた住所が埋めた。相手を見てから足す"}
      <Subject resource={referenceOf(to, found)} />
      {found && (
        <span>
          状態: {found.state === null ? <span class="absent">無い</span> : <Title text={found.state} />}。<a href={pathTo.resource(to)}>相手の画面</a>
        </span>
      )}
    </Notice>
  </div>
)

const AddForm: FC<{ page: ResourcePage; view: View; to: string | undefined }> = ({ page, view, to }) => {
  const types = [...new Set(page.edges.map(({ type }) => type))].filter((type) => RELATION_TYPE.test(type))
  return (
    <form method="post" data-testid="add-relation">
      <h3>関連を足す</h3>
      {to !== undefined && <Candidate to={to} found={page.candidate} />}
      <Problems problems={view.problems} />
      <div class="inline-form">
        <div>
          <label class="field" for="relation-to">
            相手のid（Resourceの一覧か、相手の画面から写す）
          </label>
          <input type="text" id="relation-to" name="to" size={48} value={visibleText(view.typed.to)} required autocapitalize="none" autocomplete="off" spellcheck={false} />
        </div>
        <div>
          <label class="field" for="relation-type">
            type
          </label>
          <input type="text" id="relation-type" name="type" list={TYPES_ID} value={visibleText(view.typed.type)} required autocapitalize="none" autocomplete="off" spellcheck={false} />
          <datalist id={TYPES_ID}>
            {types.map((type) => (
              <option value={type} />
            ))}
          </datalist>
        </div>
        <button class="button" type="submit" name="do" value="add" data-variant="primary">
          関連を足す
        </button>
      </div>
      <p class="note">このResourceから相手へ書く。足したことと外したことは、書いた人と時刻と一緒にEventに残る</p>
    </form>
  )
}

const Recent: FC<{ events: EventView[] }> = ({ events }) => (
  <section data-testid="recent" data-count={String(events.length)}>
    <h3>直近のEvent</h3>
    {events.length === 0 ? (
      <p class="note">Eventは残っていない</p>
    ) : (
      <table class="cards">
        <thead>
          <tr>
            <th>起きた時刻</th>
            <th>type</th>
            <th>actor</th>
          </tr>
        </thead>
        <tbody>
          {events.map((event) => (
            <tr data-id={String(event.id)}>
              <td class="nowrap">
                <Time at={event.occurredAt} />
              </td>
              <td class="main-cell">
                <a href={pathTo.event(event.id)}>
                  <Title text={event.type} />
                </a>
              </td>
              <td>{typeof event.actor === "string" && <Title text={event.actor} />}</td>
            </tr>
          ))}
        </tbody>
      </table>
    )}
  </section>
)

async function draw(c: Context, screen: Screen, id: string, view: View, to?: string): Promise<Response> {
  const page = await readResourcePage(screen, id, to)
  if (page === null) return missing(c)
  const { resource, marks, unknownSource, events } = page
  const name = resource.title ?? resource.id
  return renderScreen(
    c,
    { title: name, screen: "resources", status: view.status },
    <div data-testid="resource" data-id={visibleText(resource.id)}>
      <div class="lead">
        <h2>
          <Title text={name} />
        </h2>
        {resource.state !== null && (
          <span class="status" data-testid="state">
            <Title text={resource.state} />
          </span>
        )}
        {resource.url && <ExternalLink url={resource.url} />}
      </div>
      {unknownSource && <UnknownSource source={resource.source} />}
      <section id="relations">
        <h3>関連</h3>
        <Edges page={page} />
        <AddForm page={page} view={view} to={to} />
      </section>
      <Fields fields={fieldsOf(page)} marks={marks} />
      <Part label="data" value={resource.data} root="resource.data" marks={marks} />
      {resource.detail !== undefined && <Part label="detail" value={resource.detail} root="resource.detail" marks={marks} />}
      <Recent events={events} />
    </div>,
  )
}

export const GET = defineHandler((c) => {
  const to = c.req.query("to") || undefined
  const typed = { to: fillable(to ?? ""), type: c.req.query("type") || DEFAULT_TYPE }
  return draw(c, screenOf(c), c.req.param("id") ?? "", { status: 200, typed, problems: [] }, to)
})

function decoded(text: string | undefined): string | undefined {
  try {
    return text === undefined ? undefined : decodeURIComponent(text)
  } catch {
    return undefined
  }
}

function act(screen: Screen, id: string, form: Form): Promise<Reply> | null {
  const { exec, caller, now } = screen
  const type = form.get("type")
  switch (form.get("do")) {
    case "add":
      return addRelation(exec, caller, { fromId: id, toId: form.get("to"), type }, now)
    case "remove":
      return removeRelation(exec, caller, { fromId: id, toId: decoded(form.get("encodedTo")), type }, now)
    default:
      return null
  }
}

const problemsOf = ({ status, body }: Reply): Problem[] => (status === 400 ? (body.details as Problem[]) : [{ path: "", message: String(body.error) }])

export const POST = defineHandler(async (c) => {
  const screen = screenOf(c)
  const id = c.req.param("id") ?? ""
  const read = await readForm(c)
  if (!read.ok) return draw(c, screen, id, { status: read.status, typed: { to: "", type: DEFAULT_TYPE }, problems: [{ path: "", message: read.status === 413 ? "送った文が大きすぎる" : "フォームの形が違う" }] })
  const { form } = read
  const typed = { to: form.get("to") ?? "", type: form.get("type") ?? DEFAULT_TYPE }
  const reply = await act(screen, id, form)
  if (reply === null) return draw(c, screen, id, { status: 400, typed, problems: [{ path: "", message: "知らない操作" }] })
  if (reply.status === 200 || reply.status === 201) return seeOther(c, `${pathTo.resource(id)}#relations`)
  if (reply.status === 403) return c.text(String(reply.body.error), 403)
  return draw(c, screen, id, { status: reply.status === 409 ? 409 : 400, typed, problems: problemsOf(reply) })
})
