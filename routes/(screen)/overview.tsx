// GET /overview: 止まっているものがあるか（docs/design/phase-6-dashboard.md の3.2）
import type { FC } from "hono/jsx"
import { defineHandler } from "void"
import type { AiView } from "../../src/server/screen/ai"
import { AiStatus } from "../../src/server/screen/ai-status"
import { STATUSES, listPath } from "../../src/server/screen/executions"
import { pathTo } from "../../src/server/screen/nav"
import { readOverview, tickLate, type Overview, type OverviewEnv, type RecentFailure, type SourceJob, type StatusCount, type StoppedHook } from "../../src/server/screen/overview"
import { renderScreen } from "../../src/server/screen/page"
import { Notice, Time, Title } from "../../src/server/screen/parts"
import { screenOf } from "../../src/server/screen/context"
import { errorWord, executionTone, executionWord } from "../../src/server/screen/words"

const HOOK_STOPS: Record<string, string> = { consecutive_failures: "失敗が続いた", consecutive_run_failures: "頼んだ仕事の失敗が続いた", hourly_limit: "1時間の上限に達した" }
const stopWord = (reason: string) => (Object.hasOwn(HOOK_STOPS, reason) ? `${HOOK_STOPS[reason]}（${reason}）` : reason)

const Tick: FC<{ at: number | null; now: number }> = ({ at, now }) => {
  const late = tickLate(at, now)
  return (
    <section data-testid="tick" data-late={late ? "true" : "false"}>
      {late ? (
        <Notice tone="bad">
          <span class="status" data-tone="bad">
            Cronが動いていない
          </span>{" "}
          最後に動いた時刻: {at === null ? "まだ一度も動いていない" : <Time at={at} />}。毎分の処理が5分より長く動いていない
        </Notice>
      ) : (
        <p class="note">
          最後に動いた時刻 <Time at={at} />
        </p>
      )}
    </section>
  )
}

const Hooks: FC<{ hooks: StoppedHook[] }> = ({ hooks }) =>
  hooks.length === 0 ? null : (
    <section data-testid="stopped-hooks">
      <h3>止まったHook</h3>
      <ul class="rows">
        {hooks.map((hook) => (
          <li data-hook={hook.id} data-reason={hook.reason}>
            <a href={pathTo.hook(hook.id)}>
              <div class="row-title">
                <Title text={hook.name} />
              </div>
              <div class="row-meta">
                <span class="status" data-tone="bad">
                  止まった
                </span>{" "}
                {stopWord(hook.reason)}・<Time at={hook.stoppedAt} />
              </div>
            </a>
          </li>
        ))}
      </ul>
    </section>
  )

const Sources: FC<{ sources: SourceJob[] }> = ({ sources }) =>
  sources.length === 0 ? null : (
    <section data-testid="sources">
      <h3>Source</h3>
      <ul class="rows">
        {sources.map((source) => (
          <li data-source={source.name} data-state={source.state}>
            <a href="/settings">
              <div class="row-title">
                <Title text={source.name} />
              </div>
              <div class="row-meta">
                <span class="status" data-tone="bad">
                  {source.state === "stopped" ? "止まった" : `失敗が${source.failures}回続いている`}
                </span>{" "}
                {source.reason !== null && <>{source.reason}・</>}
                <Time at={source.at} />
              </div>
              {source.lastError !== null && (
                <div class="row-meta two-lines">
                  <Title text={source.lastError} />
                </div>
              )}
            </a>
          </li>
        ))}
      </ul>
    </section>
  )

const aiCalm = (ai: AiView | null) => ai === null || ai.state === "ready"

const AiJudge: FC<{ ai: AiView | null }> = ({ ai }) =>
  ai === null || aiCalm(ai) ? null : (
    <section data-testid="ai" data-state={ai.state}>
      <h3>AIの判定</h3>
      <ul class="rows">
        <li>
          <a href="/settings">
            <div class="row-meta">
              <AiStatus ai={ai} />
            </div>
          </a>
        </li>
      </ul>
    </section>
  )

const Failures: FC<{ failures: RecentFailure[] }> = ({ failures }) => (
  <section data-testid="failures">
    <h3>直近の失敗</h3>
    {failures.length === 0 ? (
      <p class="note">直近の1,000件に、失敗と期限切れは無い</p>
    ) : (
      <table class="cards">
        <thead>
          <tr>
            <th>作った時刻</th>
            <th>Hook</th>
            <th>状態</th>
            <th class="num">HTTP</th>
            <th>理由</th>
          </tr>
        </thead>
        <tbody>
          {failures.map((failure) => (
            <tr data-id={failure.id} data-status={failure.status}>
              <td class="nowrap">
                <Time at={failure.createdAt} />
              </td>
              <td class="main-cell">
                <a href={pathTo.execution(failure.id)}>
                  <Title text={failure.name ?? failure.hookId} />
                </a>
              </td>
              <td>
                <span class="status" data-tone={executionTone(failure.status)}>
                  {executionWord({ status: failure.status, approval: null, judging: false, held: false, unbuilt: false })}
                </span>
              </td>
              <td class="num">{failure.responseStatus}</td>
              <td>{failure.errorCode === null ? "" : errorWord(failure.errorCode)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    )}
  </section>
)

const waitOrder = ({ approval, judging, held, unbuilt }: StatusCount) => (approval === "pending" ? 0 : judging ? 1 : held ? 4 : unbuilt ? 3 : 2)
const ordered = (counts: StatusCount[]) => STATUSES.flatMap((status) => counts.filter((count) => count.status === status).sort((a, b) => waitOrder(a) - waitOrder(b)))

const Counts: FC<{ counts: StatusCount[] }> = ({ counts }) => (
  <section data-testid="counts">
    <h3>直近1,000件の状態</h3>
    {counts.length === 0 ? (
      <p class="note">実行はまだ無い</p>
    ) : (
      <table>
        <tbody>
          {ordered(counts).map(({ status, approval, judging, held, unbuilt, count }) => (
            <tr data-status={status} data-approval={approval ?? undefined} data-judging={judging ? "true" : undefined} data-held={held ? "true" : undefined} data-unbuilt={unbuilt ? "true" : undefined} data-count={count}>
              <th scope="row">
                <a href={listPath({ status })}>
                  <span class="status" data-tone={executionTone(status)}>
                    {executionWord({ status, approval, judging, held, unbuilt })}
                  </span>
                </a>
              </th>
              <td class="num">{count.toLocaleString("ja-JP")}</td>
            </tr>
          ))}
        </tbody>
      </table>
    )}
  </section>
)

const Body: FC<{ overview: Overview; now: number }> = ({ overview, now }) => {
  const calm = !tickLate(overview.tickAt, now) && overview.hooks.length === 0 && overview.sources.length === 0 && aiCalm(overview.ai)
  return (
    <>
      <div class="lead">
        <h2>概要</h2>
      </div>
      <Tick at={overview.tickAt} now={now} />
      {calm && (
        <div data-testid="calm">
          <Notice tone="good">止まっているものは無い</Notice>
        </div>
      )}
      <Hooks hooks={overview.hooks} />
      <Sources sources={overview.sources} />
      <AiJudge ai={overview.ai} />
      <Failures failures={overview.failures} />
      <Counts counts={overview.counts} />
    </>
  )
}

export const GET = defineHandler(async (c) => {
  const { exec, now } = screenOf(c)
  const overview = await readOverview(exec, c.env as OverviewEnv, now)
  return renderScreen(c, { title: "概要", screen: "overview" }, <Body overview={overview} now={now} />)
})
