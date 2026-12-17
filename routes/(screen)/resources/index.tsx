// GET /resources: 対象がどこにあるか。観測した時刻の新しい順に50件ずつ。?q= で題を探し、?source= で絞る（docs/design/phase-6-dashboard.md の3.2）
import type { FC } from "hono/jsx"
import { defineHandler } from "void"
import type { ResourceView } from "../../../src/core/read"
import type { Problem } from "../../../src/server/hook-api"
import { screenOf } from "../../../src/server/screen/context"
import { pathTo } from "../../../src/server/screen/nav"
import { Pager, readResourceList, SourceSelect, type ResourceFilter, type ResourceList } from "../../../src/server/screen/observed"
import { renderScreen } from "../../../src/server/screen/page"
import { Problems, Time, Title, visibleText } from "../../../src/server/screen/parts"

const Filters: FC<{ filter: ResourceFilter; list: ResourceList; problems: Problem[] }> = ({ filter, list, problems }) => (
  <form method="get" action="/resources" data-testid="filters">
    <Problems problems={problems} />
    <div class="inline-form">
      <div>
        <label class="field" for="filter-q">
          題
        </label>
        <input type="search" name="q" id="filter-q" value={visibleText(filter.q ?? "")} />
      </div>
      <SourceSelect choices={list.sources} chosen={filter.source} />
      <button class="button" type="submit">
        探す
      </button>
    </div>
  </form>
)

const Row: FC<{ resource: ResourceView }> = ({ resource }) => (
  <tr data-id={visibleText(resource.id)}>
    <td class="main-cell">
      <a href={pathTo.resource(resource.id)}>
        <Title text={resource.title ?? resource.id} />
      </a>
      <div class="row-meta">
        <code>{visibleText(resource.id)}</code>
      </div>
    </td>
    <td>
      <Title text={resource.type} />
    </td>
    <td>{resource.state !== null && <Title text={resource.state} />}</td>
    <td class="nowrap">
      <Time at={resource.observedAt} />
    </td>
  </tr>
)

const None: FC<{ filter: ResourceFilter; more: boolean }> = ({ filter, more }) => {
  const narrowed = Boolean(filter.source || filter.q)
  if (!narrowed && !filter.cursor && !more)
    return (
      <p class="empty" data-testid="empty">
        まだ何も届いていない。Sourceの状態は<a href="/settings">設定</a>で見る
      </p>
    )
  return (
    <div data-testid="empty">
      <p class="empty">{more ? "調べた範囲に当たるResourceは無い。もっと古いResourceに続きがある" : "当たるResourceは無い"}</p>
      {narrowed && (
        <p>
          <a href="/resources" data-testid="clear">
            絞り込みを外す
          </a>
        </p>
      )}
    </div>
  )
}

export const GET = defineHandler(async (c) => {
  const screen = screenOf(c)
  const filter: ResourceFilter = { source: c.req.query("source"), q: c.req.query("q"), cursor: c.req.query("cursor") }
  const list = await readResourceList(screen, filter)
  const page = list.read.ok ? list.read.value : null
  return renderScreen(
    c,
    { title: "Resource", screen: "resources", status: page === null ? 400 : 200 },
    <>
      <div class="lead">
        <h2>Resource</h2>
        <span class="sub">観測した時刻の新しい順に50件ずつ</span>
      </div>
      <Filters filter={filter} list={list} problems={list.read.ok ? [] : list.read.problems} />
      {filter.q && <p class="note">題は、2,000件ずつさかのぼって探す</p>}
      {page !== null && page.items.length === 0 && <None filter={filter} more={page.nextCursor !== null} />}
      {page !== null && page.items.length > 0 && (
        <table class="cards" data-testid="resources">
          <thead>
            <tr>
              <th>題とid</th>
              <th>type</th>
              <th>状態</th>
              <th>観測した時刻</th>
            </tr>
          </thead>
          <tbody>
            {page.items.map((resource) => (
              <Row resource={resource} />
            ))}
          </tbody>
        </table>
      )}
      <Pager path="/resources" query={{ source: filter.source, q: filter.q }} cursor={filter.cursor} next={page?.nextCursor ?? null} what="Resource" />
    </>,
  )
})
