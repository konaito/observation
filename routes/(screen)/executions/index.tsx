// GET /executions: 何が送られ、何が失敗したか。新しい順に50件ずつ。?hook=、?status=、?runState= で絞り、?before=<実行の id> で続きを読む
import type { FC } from "hono/jsx"
import { defineHandler } from "void"
import type { Boundaries } from "../../../src/core/boundary"
import { exposeCause } from "../../../src/core/cause"
import type { ExecutionSummary } from "../../../src/core/hooks/store"
import type { Problem } from "../../../src/server/hook-api"
import { screenOf } from "../../../src/server/screen/context"
import { filterOf, listPath, readExecutionList, RUN_STATES, STATUSES, type ExecutionList, type HookName, type ListFilter } from "../../../src/server/screen/executions"
import { pathTo } from "../../../src/server/screen/nav"
import { renderScreen } from "../../../src/server/screen/page"
import { Problems, Subject, Time, Title, visibleText } from "../../../src/server/screen/parts"
import { errorWord, executionTone, executionWord, filterWord, isHeld, isJudging, isUnbuilt, runTone, runWord } from "../../../src/server/screen/words"

const Filters: FC<{ filter: ListFilter; hooks: HookName[]; problems: Problem[] }> = ({ filter, hooks, problems }) => (
  <form method="get" action="/executions" class="inline-form" data-testid="filters">
    <Problems problems={problems} />
    <div>
      <label class="field" for="filter-hook">
        Hook
      </label>
      <select name="hook" id="filter-hook">
        <option value="">すべて</option>
        {hooks.map((hook) => (
          <option value={hook.id} selected={hook.id === filter.hookId}>
            {visibleText(hook.name)}
            {hook.enabled ? "" : "（止まっている）"}
          </option>
        ))}
        {filter.hookId !== undefined && !hooks.some((hook) => hook.id === filter.hookId) && (
          <option value={visibleText(filter.hookId)} selected>
            消したHook {visibleText(filter.hookId)}
          </option>
        )}
      </select>
    </div>
    <div>
      <label class="field" for="filter-status">
        状態
      </label>
      <select name="status" id="filter-status">
        <option value="">すべて</option>
        {STATUSES.map((status) => (
          <option value={status} selected={status === filter.status}>
            {filterWord(status)}
          </option>
        ))}
      </select>
    </div>
    <div>
      <label class="field" for="filter-run-state">
        相手の仕事
      </label>
      <select name="runState" id="filter-run-state">
        <option value="">すべて</option>
        {RUN_STATES.map((state) => (
          <option value={state} selected={state === filter.runState}>
            {runWord(state)}
          </option>
        ))}
      </select>
    </div>
    <button class="button" type="submit">
      絞る
    </button>
  </form>
)

const Row: FC<{ execution: ExecutionSummary; names: Map<string, string>; shown: Boundaries }> = ({ execution, names, shown }) => {
  const name = names.get(execution.hookId)
  return (
    <tr
      data-id={execution.id}
      data-status={execution.status}
      data-approval={execution.approval ?? undefined}
      data-judging={isJudging(execution) ? "true" : undefined}
      data-held={isHeld(execution) ? "true" : undefined}
      data-unbuilt={isUnbuilt(execution) ? "true" : undefined}
      data-run-state={execution.runState ?? undefined}
    >
      <td class="nowrap">
        <Time at={execution.createdAt} />
      </td>
      <td class="main-cell">
        <a href={pathTo.execution(execution.id)}>{name === undefined ? <Title text={`消したHook ${execution.hookId}`} /> : <Title text={name} />}</a>
        {execution.resource !== null && <Subject resource={exposeCause(execution.resource, shown)} />}
      </td>
      <td>
        <span class="status" data-tone={executionTone(execution.status)}>
          {executionWord(execution)}
        </span>
      </td>
      <td>
        {execution.runState !== null && (
          <span class="status" data-tone={runTone(execution.runState)}>
            {runWord(execution.runState)}
          </span>
        )}
      </td>
      <td class="num">{execution.responseStatus}</td>
      <td>{execution.errorCode === null ? "" : errorWord(execution.errorCode)}</td>
    </tr>
  )
}

const narrowed = (filter: ListFilter) => filter.hookId !== undefined || filter.status !== undefined || filter.runState !== undefined

const Table: FC<{ list: ExecutionList; filter: ListFilter; shown: Boundaries }> = ({ list, filter, shown }) => {
  if (list.executions.length === 0)
    return (
      <div data-testid="empty">
        <p class="empty">{narrowed(filter) || filter.before !== undefined ? "当たる実行は無い" : "実行はまだ無い"}</p>
        {narrowed(filter) && (
          <p>
            <a href="/executions" data-testid="clear">
              絞り込みを外す
            </a>
          </p>
        )}
      </div>
    )
  const names = new Map(list.hooks.map((hook) => [hook.id, hook.name]))
  return (
    <table class="cards" data-testid="executions">
      <thead>
        <tr>
          <th>作った時刻</th>
          <th>Hook</th>
          <th>状態</th>
          <th>相手の仕事</th>
          <th class="num">HTTP</th>
          <th>理由</th>
        </tr>
      </thead>
      <tbody>
        {list.executions.map((execution) => (
          <Row execution={execution} names={names} shown={shown} />
        ))}
      </tbody>
    </table>
  )
}

const Pager: FC<{ list: ExecutionList; filter: ListFilter }> = ({ list, filter }) =>
  list.older === null && filter.before === undefined ? null : (
    <nav class="actions" data-testid="pager">
      {filter.before !== undefined && (
        <a class="button" href={listPath(filter)} data-testid="newest">
          最新の実行
        </a>
      )}
      {list.older !== null && (
        <a class="button" href={listPath(filter, list.older)} data-testid="older">
          もっと古い実行
        </a>
      )}
    </nav>
  )

export const GET = defineHandler(async (c) => {
  const { exec, shown } = screenOf(c)
  const { filter, problems } = filterOf({ hook: c.req.query("hook"), status: c.req.query("status"), runState: c.req.query("runState"), before: c.req.query("before") })
  const list = await readExecutionList(exec, problems.length > 0 ? { hookId: filter.hookId } : filter)
  const scoped = filter.status !== undefined || filter.runState !== undefined
  return renderScreen(
    c,
    { title: "実行", screen: "executions", status: problems.length > 0 ? 400 : 200 },
    <>
      <div class="lead">
        <h2>実行</h2>
        <span class="sub">新しい順に50件ずつ</span>
      </div>
      <Filters filter={filter} hooks={list.hooks} problems={problems} />
      {scoped && <p class="note">状態で絞るときは、1,000件ずつさかのぼって探す。当たりが無くても、もっと古い実行に続きがある</p>}
      {problems.length === 0 && <Table list={list} filter={filter} shown={shown} />}
      {problems.length === 0 && <Pager list={list} filter={filter} />}
    </>,
  )
})
