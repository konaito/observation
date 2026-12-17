// GET /events: 何が届いているか。新しい順に50件ずつ。?source= と ?type= で絞り、?cursor= で続きを読む（docs/design/phase-6-dashboard.md の3.2）
import type { FC } from "hono/jsx"
import { defineHandler } from "void"
import type { EventView } from "../../../src/core/read"
import type { Problem } from "../../../src/server/hook-api"
import { screenOf } from "../../../src/server/screen/context"
import { pathTo } from "../../../src/server/screen/nav"
import { Pager, readEventList, referenceOf, SourceSelect, type EventFilter, type EventList, type Named } from "../../../src/server/screen/observed"
import { renderScreen } from "../../../src/server/screen/page"
import { Problems, Subject, Time, Title, visibleText } from "../../../src/server/screen/parts"

const TYPES_ID = "event-types"

const Filters: FC<{ filter: EventFilter; list: EventList; problems: Problem[] }> = ({ filter, list, problems }) => (
  <form method="get" action="/events" data-testid="filters">
    <Problems problems={problems} />
    <div class="inline-form">
      <SourceSelect choices={list.sources} chosen={filter.source} />
      <div>
        <label class="field" for="filter-type">
          type（issue.* のようにも書ける）
        </label>
        <input type="search" name="type" id="filter-type" list={TYPES_ID} value={visibleText(filter.type ?? "")} autocapitalize="none" spellcheck={false} />
        <datalist id={TYPES_ID}>
          {list.types.map((type) => (
            <option value={visibleText(type)} />
          ))}
        </datalist>
      </div>
      <button class="button" type="submit">
        絞る
      </button>
    </div>
  </form>
)

const Row: FC<{ event: EventView; resource: Named | undefined }> = ({ event, resource }) => (
  <tr data-id={String(event.id)} data-source={visibleText(event.source)}>
    <td class="nowrap">
      <Time at={event.receivedAt} />
    </td>
    <td class="main-cell">
      <a href={pathTo.event(event.id)}>
        <Title text={event.type} />
      </a>
    </td>
    <td>
      {event.resourceId !== null &&
        (resource === undefined ? (
          <Subject resource={referenceOf(event.resourceId, null)} />
        ) : (
          <a href={pathTo.resource(resource.id)}>
            <Subject resource={resource} />
          </a>
        ))}
    </td>
    <td>{typeof event.actor === "string" && <Title text={event.actor} />}</td>
  </tr>
)

const None: FC<{ filter: EventFilter; more: boolean }> = ({ filter, more }) => {
  const narrowed = Boolean(filter.source || filter.type)
  if (!narrowed && !filter.cursor && !more)
    return (
      <p class="empty" data-testid="empty">
        まだ何も届いていない。Sourceの状態は<a href="/settings">設定</a>で見る
      </p>
    )
  return (
    <div data-testid="empty">
      <p class="empty">{more ? "調べた範囲に当たるEventは無い。もっと古いEventに続きがある" : "当たるEventは無い"}</p>
      {narrowed && (
        <p>
          <a href="/events" data-testid="clear">
            絞り込みを外す
          </a>
        </p>
      )}
    </div>
  )
}

export const GET = defineHandler(async (c) => {
  const screen = screenOf(c)
  const filter: EventFilter = { source: c.req.query("source"), type: c.req.query("type"), cursor: c.req.query("cursor") }
  const list = await readEventList(screen, filter)
  const page = list.read.ok ? list.read.value : null
  return renderScreen(
    c,
    { title: "Event", screen: "events", status: page === null ? 400 : 200 },
    <>
      <div class="lead">
        <h2>Event</h2>
        <span class="sub">新しい順に50件ずつ</span>
      </div>
      <Filters filter={filter} list={list} problems={list.read.ok ? [] : list.read.problems} />
      {filter.type && <p class="note">typeで絞るときは、1,000件ずつさかのぼって探す</p>}
      {page !== null && page.items.length === 0 && <None filter={filter} more={page.nextCursor !== null} />}
      {page !== null && page.items.length > 0 && (
        <table class="cards" data-testid="events">
          <thead>
            <tr>
              <th>受けた時刻</th>
              <th>type</th>
              <th>Resource</th>
              <th>actor</th>
            </tr>
          </thead>
          <tbody>
            {page.items.map((event) => (
              <Row event={event} resource={event.resourceId === null ? undefined : list.resources.get(event.resourceId)} />
            ))}
          </tbody>
        </table>
      )}
      <Pager path="/events" query={{ source: filter.source, type: filter.type }} cursor={filter.cursor} next={page?.nextCursor ?? null} what="Event" />
    </>,
  )
})
