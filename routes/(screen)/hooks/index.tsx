// GET /hooks: Hook の一覧。自動で止まったものを先に並べる（docs/design/phase-6-dashboard.md の3.2）
import { defineHandler } from "void"
import { NOTIFY_UNSET, targetOf } from "../../../src/core/hooks/notify"
import { screenOf } from "../../../src/server/screen/context"
import { hookState, readHookList, State, triggerText } from "../../../src/server/screen/hooks"
import { pathTo } from "../../../src/server/screen/nav"
import { renderScreen } from "../../../src/server/screen/page"
import { Time, Title } from "../../../src/server/screen/parts"

export const GET = defineHandler(async (c) => {
  const { exec, now, deps } = screenOf(c)
  const { hooks, proposals } = await readHookList(exec)
  return renderScreen(
    c,
    { title: "Hook", screen: "hooks" },
    <>
      <div class="lead">
        <h2>Hook</h2>
        <a class="button" data-variant="primary" href="/hooks/new" data-testid="new-hook">
          作る
        </a>
      </div>
      {proposals.length > 0 && (
        <section data-testid="proposals">
          <h3>AIが作って止まっているHook</h3>
          <p class="note">AIが作った版で、人はまだ有効にしていない。開いて「すること」と「外へ出る値」を見てから決める</p>
          <ul class="rows">
            {proposals.map((proposal) => (
              <li data-id={proposal.id}>
                <a href={pathTo.hook(proposal.id)}>
                  <div class="row-title">
                    <Title text={proposal.name} />
                  </div>
                  <div class="row-meta">
                    版{proposal.version}、<Title text={proposal.createdBy} />、<Time at={proposal.createdAt} />
                  </div>
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
      {hooks.length === 0 ? (
        <p class="empty" data-testid="no-hooks">
          Hookはまだ無い。「作る」から、見本を選んで作る
        </p>
      ) : (
        <table class="cards" data-testid="hooks">
          <thead>
            <tr>
              <th>名前</th>
              <th>状態</th>
              <th>きっかけ</th>
              <th>宛先</th>
              <th class="num">直近の実行</th>
              <th class="num">失敗</th>
            </tr>
          </thead>
          <tbody>
            {hooks.map(({ hook, runs, failed }) => (
              <tr data-id={hook.id} data-state={hookState(hook, now).key}>
                <td class="main-cell">
                  <a href={pathTo.hook(hook.id)}>
                    <Title text={hook.definition.name} />
                  </a>
                </td>
                <td>
                  <State state={hookState(hook, now)} />
                </td>
                <td>
                  <Title text={triggerText(hook.definition)} />
                </td>
                <td>
                  <Title text={targetOf(hook.definition.action, deps.notify) ?? NOTIFY_UNSET} />
                </td>
                <td class="num" data-testid="runs" data-count={runs}>
                  実行{runs}
                </td>
                <td class="num" data-testid="failed" data-count={failed}>
                  失敗{failed}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p class="note">直近の実行と失敗は、全部のHookの直近1,000件の実行の中で数える</p>
    </>,
  )
})
