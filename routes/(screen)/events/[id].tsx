// GET /events/:id: 何が届き、それで何が動いたか（docs/design/phase-6-dashboard.md の3.2と7.1）
import type { Context } from "hono"
import type { FC } from "hono/jsx"
import { defineHandler } from "void"
import { screenOf } from "../../../src/server/screen/context"
import { pathTo } from "../../../src/server/screen/nav"
import { Fields, Part, readEventPage, referenceOf, Text, UnknownSource, type EventPage, type Field } from "../../../src/server/screen/observed"
import { renderScreen } from "../../../src/server/screen/page"
import { Notice, Subject, Time, Title } from "../../../src/server/screen/parts"
import { errorWord, executionTone, executionWord, isHeld, isJudging, isUnbuilt } from "../../../src/server/screen/words"

const missing = (c: Context) =>
  renderScreen(
    c,
    { title: "Eventが無い", screen: "events", status: 404 },
    <div data-testid="missing">
      <h2>Eventが無い</h2>
      <Notice tone="bad">その番号のEventは無い。Eventは保持期間を過ぎると消える</Notice>
      <a href="/events">一覧へ戻る</a>
    </div>,
  )

function fieldsOf({ event, marks, resource }: EventPage): Field[] {
  const { resourceId } = event
  return [
    { path: "event.id", label: "番号", body: String(event.id) },
    { path: "event.source", label: "source", body: <Title text={event.source} /> },
    { path: "event.receivedAt", label: "受けた時刻", body: <Time at={event.receivedAt} /> },
    { path: "event.occurredAt", label: "起きた時刻", body: <Time at={event.occurredAt} /> },
    { path: "event.type", label: "type", body: <Text value={event.type} path="event.type" marks={marks} /> },
    {
      path: "event.resourceId",
      label: "Resource",
      body:
        resourceId === null ? (
          <span class="absent">無い</span>
        ) : resource === null ? (
          <>
            <Subject resource={referenceOf(resourceId, null)} />
            <span class="absent">まだ観測していないか、保持期間で消えた</span>
          </>
        ) : (
          <a href={pathTo.resource(resourceId)}>
            <Subject resource={resource} />
          </a>
        ),
    },
    { path: "event.actor", label: "actor", body: <Text value={event.actor} path="event.actor" marks={marks} /> },
    { path: "event.deduplicationKey", label: "重複を見分ける値", body: <Text value={event.deduplicationKey} path="event.deduplicationKey" marks={marks} /> },
  ]
}

const Made: FC<{ page: EventPage }> = ({ page: { executions, moreExecutions } }) => (
  <section data-testid="made" data-count={String(executions.length)}>
    <h3>このEventで作られた実行</h3>
    {executions.length === 0 ? (
      <p class="note">このEventで動いたHookは無い</p>
    ) : (
      <table class="cards">
        <thead>
          <tr>
            <th>Hook</th>
            <th>状態</th>
            <th>理由</th>
            <th>作った時刻</th>
          </tr>
        </thead>
        <tbody>
          {executions.map(({ id, hookId, name, createdAt, ...state }) => (
            <tr data-id={id} data-status={state.status} data-judging={isJudging(state) ? "true" : undefined} data-held={isHeld(state) ? "true" : undefined} data-unbuilt={isUnbuilt(state) ? "true" : undefined}>
              <td class="main-cell">
                <a href={pathTo.execution(id)}>
                  <Title text={name ?? hookId} />
                </a>
              </td>
              <td>
                <span class="status" data-tone={executionTone(state.status)}>
                  {executionWord(state)}
                </span>
              </td>
              <td>{state.errorCode === null ? "" : errorWord(state.errorCode)}</td>
              <td class="nowrap">
                <Time at={createdAt} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    )}
    {moreExecutions && <p class="note">作られた順に50件まで出す。残りは<a href="/executions">実行の一覧</a>にある</p>}
  </section>
)

export const GET = defineHandler(async (c) => {
  const page = await readEventPage(screenOf(c), c.req.param("id") ?? "")
  if (page === null) return missing(c)
  const { event, marks, unknownSource, cause } = page
  return renderScreen(
    c,
    { title: `Event ${event.id}`, screen: "events" },
    <div data-testid="event" data-id={String(event.id)}>
      <div class="lead">
        <h2>
          <Title text={event.type} />
        </h2>
        <a class="button" href={`/hooks/new?event=${event.id}`} data-testid="make-hook">
          このEventでHookを作る
        </a>
      </div>
      {unknownSource && <UnknownSource source={event.source} />}
      <Fields fields={fieldsOf(page)} marks={marks} />
      {cause !== null && (
        <p data-testid="cause">
          このEventは<a href={pathTo.execution(cause)}>Hookの実行</a>が起こした
        </p>
      )}
      <Made page={page} />
      <Part label="before" value={event.before} root="event.before" marks={marks} />
      <Part label="after" value={event.after} root="event.after" marks={marks} />
      <Part label="payload" value={event.payload} root="event.payload" marks={marks} />
    </div>,
  )
})
