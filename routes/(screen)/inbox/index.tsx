// GET /inbox: 自分が答える番の介入（docs/design/phase-6-dashboard.md の4.1）
import type { FC } from "hono/jsx"
import { defineHandler } from "void"
import type { Intervention } from "../../../src/core/interventions"
import { screenOf } from "../../../src/server/screen/context"
import { afterWord, decisionWord, KIND_WORD, listFilterOf, readInbox, requestLine, STATUS_WORD, type Answered, type InboxList, type Proposal, type StoppedEnv } from "../../../src/server/screen/inbox"
import { pathTo } from "../../../src/server/screen/nav"
import { renderScreen } from "../../../src/server/screen/page"
import { Deadline, Notice, Problems, Subject, Time, Title } from "../../../src/server/screen/parts"

const Row: FC<{ intervention: Intervention; now: number }> = ({ intervention, now }) => {
  const { id, kind, status, hook, resource, decision, expiresAt } = intervention
  return (
    <li data-testid="intervention" data-id={id} data-kind={kind} data-status={status}>
      <a href={pathTo.inbox(id)}>
        <div class="row-title">
          <span class="kind">{KIND_WORD[kind]}</span>
          <Title text={hook.name} />
        </div>
        <Subject resource={resource} />
        <div class="row-meta two-lines">
          <Title text={requestLine(intervention)} />
        </div>
        <div class="row-meta">
          {status === "pending" ? (
            <Deadline at={expiresAt} now={now} />
          ) : (
            <span class="status" data-testid="closed-status">
              {decision === null ? STATUS_WORD[status] : decisionWord(kind, decision)}
            </span>
          )}
        </div>
      </a>
    </li>
  )
}

const Done: FC<Answered> = ({ intervention, decision }) => {
  const { id, kind, hook, resource } = intervention
  return (
    <Notice tone="good">
      <div data-testid="done" data-id={id} data-decision={decision}>
        {decisionWord(kind, decision)}: <Title text={hook.name} />。{afterWord(kind, decision)}
      </div>
      <Subject resource={resource} />
    </Notice>
  )
}

const Stopped: FC<{ stopped: InboxList["stopped"] }> = ({ stopped }) =>
  stopped.hooks + stopped.sources === 0 ? null : (
    <Notice tone="bad">
      <span data-testid="stopped" data-hooks={stopped.hooks} data-sources={stopped.sources}>
        止まっているものがある。Hook {stopped.hooks}個、Source {stopped.sources}個。
      </span>
      <a href="/overview">概要で見る</a>
    </Notice>
  )

const Proposals: FC<{ proposals: Proposal[] }> = ({ proposals }) =>
  proposals.length === 0 ? null : (
    <section data-testid="proposals">
      <h3>AIが作ったHook。有効にするかを決める</h3>
      <ul class="rows">
        {proposals.map(({ id, version, name, createdBy, createdAt }) => (
          <li data-testid="proposal" data-id={id}>
            <a href={pathTo.hook(id)}>
              <div class="row-title">
                <Title text={name} />
              </div>
              <div class="row-meta">
                版{version}、<Title text={createdBy} />、<Time at={createdAt} />
              </div>
            </a>
          </li>
        ))}
      </ul>
    </section>
  )

export const GET = defineHandler(async (c) => {
  const screen = screenOf(c)
  const filter = listFilterOf(c.req.query("status"))
  const status = filter.ok ? filter.status : "pending"
  const list = await readInbox(screen, c.env as StoppedEnv, { status, done: c.req.query("done") })
  return renderScreen(
    c,
    { title: "自分の番", screen: "inbox", status: filter.ok ? 200 : 400 },
    <>
      <div class="lead">
        <h2>自分の番</h2>
        {status === "all" ? <a href="/inbox">待っているものだけ出す</a> : <a href="/inbox?status=all">答えたものも出す</a>}
      </div>
      {!filter.ok && <Problems problems={[{ path: "status", message: filter.message }]} />}
      {list.done && <Done {...list.done} />}
      <Stopped stopped={list.stopped} />
      {list.interventions.length === 0 ? (
        <p class="note" data-testid="empty">
          {status === "all" ? "介入はまだ無い" : "待っている仕事は無い。"}
          {status === "pending" && <a href="/inbox?status=all">答えたものを見る</a>}
        </p>
      ) : (
        <ul class="rows" data-testid="interventions">
          {list.interventions.map((intervention) => (
            <Row intervention={intervention} now={screen.now} />
          ))}
        </ul>
      )}
      <Proposals proposals={list.proposals} />
    </>,
  )
})
