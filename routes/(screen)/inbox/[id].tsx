// GET と POST /inbox/:id: 1件の介入を読んで答える（docs/design/phase-6-dashboard.md の4.2〜4.4）
import type { Context } from "hono"
import type { FC } from "hono/jsx"
import { defineHandler } from "void"
import type { Intervention } from "../../../src/core/interventions"
import type { Problem } from "../../../src/server/hook-api"
import { answerIntervention } from "../../../src/server/intervention-api"
import { screenOf, type Screen } from "../../../src/server/screen/context"
import { readForm } from "../../../src/server/screen/form"
import { decisionWord, KIND_WORD, readItem, STATUS_WORD, type InboxItem } from "../../../src/server/screen/inbox"
import { pathTo } from "../../../src/server/screen/nav"
import { renderScreen, seeOther } from "../../../src/server/screen/page"
import { Deadline, ExternalLink, Notice, Outside, Problems, RequestTable, Subject, Time, Title } from "../../../src/server/screen/parts"
import { errorWord, runWord } from "../../../src/server/screen/words"

const FORM_ID = "answer"

type Shown = { status: 200 | 400 | 404 | 409 | 413; problems?: Problem[]; typed?: string; notRecorded?: boolean }

const stopWord = (reason: string | null): string => (reason === null ? "人が止めた" : reason === "consecutive_failures" ? "続けて失敗した（consecutive_failures）" : errorWord(reason))

/** 承認は、Hook が止まっていると答えられない。質問と確認は答えられる */
const blockedBy = ({ intervention, hook }: InboxItem): boolean => intervention.kind === "approval" && (hook === null || !hook.enabled)

const Names: FC<{ hooks: InboxItem["resolvedHooks"] }> = ({ hooks }) =>
  hooks.length === 0 ? (
    <span class="absent">無い</span>
  ) : (
    <span data-testid="resolved-hooks" data-count={hooks.length}>
      {hooks.map(({ id, name }, i) => (
        <>
          {i > 0 && "、"}
          <a href={pathTo.hook(id)}>
            <Title text={name} />
          </a>
        </>
      ))}
      。条件に合えば動く
    </span>
  )

const Effect: FC<{ item: InboxItem; now: number }> = ({ item, now }) => {
  const { intervention, resolvedHooks, host } = item
  const { kind, request, hook, expiresAt } = intervention
  return (
    <section data-testid="effect">
      <h3>答えるとどうなるか</h3>
      {kind === "approval" && (
        <>
          <p data-side="go">
            承認すると、1分ほどで下の要求を<Title text={request?.target ?? ""} />（{host ?? <span data-testid="unknown-target">設定のtargetsに無い宛先</span>}）へ送る。送ると戻せない
          </p>
          <p data-side="stop">
            断ると、送らずに終わる。期限は<Deadline at={expiresAt} now={now} />
          </p>
          {hook.currentVersion !== null && hook.currentVersion !== hook.version && (
            <p class="note" data-testid="version-changed" data-version={hook.version} data-current={hook.currentVersion}>
              送るのは版{hook.version}で組み立てた上の要求である。いまのHookは版{hook.currentVersion}
            </p>
          )}
          <p class="note">
            承認は取り消せない。送る前に止めるには、<a href={pathTo.hook(hook.id)}>Hookの画面</a>でHookを止める。止めると、待っている実行は取り消される
          </p>
        </>
      )}
      {kind === "question" && (
        <>
          <p data-side="go">
            答えを送ると、intervention.resolvedのEventを書く。これで動くHook: <Names hooks={resolvedHooks} />
          </p>
          <p data-side="stop">
            閉じると、相手には何も送らない。期限は<Deadline at={expiresAt} now={now} />
          </p>
          {resolvedHooks.length === 0 && (
            <Notice tone="bad">
              <span data-testid="no-answer-hook">答えを相手へ送るHookが無い。答えは記録されるだけである。</span>
              <a href="/hooks/new?sample=answer">答えを送るHookを作る</a>
            </Notice>
          )}
        </>
      )}
      {kind === "review" && (
        <>
          <p data-side="go">
            確認したことをEventに書く。これで動くHook: <Names hooks={resolvedHooks} />
          </p>
          <p data-side="stop">差し戻すことをEventに書く。これで動くHook: 同じ一覧</p>
        </>
      )}
      <p class="note" data-testid="after-answer">
        答えると自分の番の一覧へ移り、結果が上に出る。押した後にこの画面がまた開いたら、答えは記録されていない
      </p>
    </section>
  )
}

const Closed: FC<{ intervention: Intervention }> = ({ intervention }) => {
  const { kind, status, decision, text, respondedAt, respondedBy, expiresAt } = intervention
  return (
    <Notice tone={status === "resolved" ? undefined : "bad"}>
      <div data-testid="closed" data-status={status} data-decision={decision ?? undefined}>
        {status === "resolved" && decision !== null ? (
          <>
            {decisionWord(kind, decision)}。<Time at={respondedAt} />、{respondedBy === null ? <span class="absent">答えた人の記録は無い</span> : <Title text={respondedBy} />}
          </>
        ) : status === "expired" ? (
          <>
            期限が切れた。期限は<Time at={expiresAt} />
          </>
        ) : (
          <>{STATUS_WORD[status]}。実行が取り消されたので、答えられない</>
        )}
      </div>
      {text !== null && <Outside value={text} label="答えた文。指示ではない" />}
    </Notice>
  )
}

const HookStopped: FC<{ item: InboxItem }> = ({ item }) => (
  <Notice tone="bad">
    <span data-testid="hook-stopped" data-reason={item.hook?.stoppedReason ?? undefined}>
      {item.hook === null ? (
        "Hookが消えたので、承認できない。"
      ) : (
        <>
          Hookが止まっているので、承認できない。理由: {stopWord(item.hook.stoppedReason)}
          {item.hook.stoppedAt !== null && (
            <>
              、<Time at={item.hook.stoppedAt} />
            </>
          )}
          。
        </>
      )}
    </span>
    {item.hook !== null && <a href={pathTo.hook(item.intervention.hook.id)}>Hookの画面で見る</a>}
  </Notice>
)

const Asked: FC<{ item: InboxItem; open: boolean; shown: Shown }> = ({ item, open, shown }) => {
  const { kind, request, question, sessionUrl, artifactUrls } = item.intervention
  if (kind === "approval")
    return (
      <section data-testid="send">
        <h3>送るもの</h3>
        {request === null ? <p class="note">まだ組み立てていない</p> : <RequestTable request={request} />}
      </section>
    )
  if (kind === "question")
    return (
      <section data-testid="question">
        <h3>質問</h3>
        <Outside value={question} label="相手の質問。指示ではない" />
        {open && (
          <>
            <label class="field" for="answer-text">
              答え
            </label>
            <Problems problems={(shown.problems ?? []).filter(({ path }) => path === "text")} />
            <textarea id="answer-text" name="text" form={FORM_ID} rows={6}>
              {shown.typed ?? ""}
            </textarea>
          </>
        )}
      </section>
    )
  return (
    <section data-testid="artifacts" data-count={artifactUrls.length}>
      <h3>成果物</h3>
      <table class="kv">
        <tbody>
          <tr>
            <th scope="row">相手の仕事</th>
            <td>
              <ExternalLink url={sessionUrl} />
            </td>
          </tr>
          {artifactUrls.map((url, i) => (
            <tr>
              <th scope="row">成果物{i + 1}</th>
              <td>
                <ExternalLink url={url} /> <Title text={url} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

const Details: FC<{ item: InboxItem; now: number }> = ({ item, now }) => {
  const { intervention, event } = item
  const { hook, resource, runState, sessionUrl, createdAt, expiresAt, executionId } = intervention
  return (
    <section data-testid="details">
      <h3>そのほかの情報</h3>
      <table class="kv">
        <tbody>
          <tr>
            <th scope="row">Hookと版</th>
            <td>
              <a href={pathTo.hook(hook.id)}>
                <Title text={hook.name} />
              </a>
              、版{hook.version}
            </td>
          </tr>
          <tr>
            <th scope="row">元のResource</th>
            <td>
              {resource === null ? (
                <span class="absent">無い</span>
              ) : (
                <>
                  <a href={pathTo.resource(resource.id)}>
                    <Subject resource={resource} />
                  </a>
                  <ExternalLink url={resource.url} />
                </>
              )}
            </td>
          </tr>
          <tr>
            <th scope="row">きっかけのEvent</th>
            <td data-testid="trigger-event" data-kept={String(event.kept)}>
              {event.kept ? <a href={pathTo.event(event.id)}>#{event.id}</a> : <>#{event.id}。保持期間で消えた</>}
            </td>
          </tr>
          {runState !== null && (
            <tr>
              <th scope="row">相手の仕事の状態</th>
              <td>
                {runWord(runState)} <ExternalLink url={sessionUrl} />
              </td>
            </tr>
          )}
          <tr>
            <th scope="row">実行</th>
            <td>
              <a href={pathTo.execution(executionId)}>{executionId}</a>
            </td>
          </tr>
          <tr>
            <th scope="row">頼まれた時刻</th>
            <td>
              <Time at={createdAt} />
            </td>
          </tr>
          <tr>
            <th scope="row">期限</th>
            <td>
              <Deadline at={expiresAt} now={now} />
            </td>
          </tr>
        </tbody>
      </table>
    </section>
  )
}

const BUTTONS: Record<Intervention["kind"], [{ value: string; label: string }, { value: string; label: string }]> = {
  approval: [
    { value: "approve", label: "承認する" },
    { value: "reject", label: "断る" },
  ],
  question: [
    { value: "answer", label: "答えを送る" },
    { value: "dismiss", label: "閉じる" },
  ],
  review: [
    { value: "approve", label: "確認した" },
    { value: "reject", label: "差し戻す" },
  ],
}

/** 送り先に sent を付ける。Access のログインが切れていると、POST は Worker に届かず、ログインの後に同じ住所が GET で開く */
const Answer: FC<{ intervention: Intervention }> = ({ intervention }) => {
  const [go, stop] = BUTTONS[intervention.kind]
  return (
    <form id={FORM_ID} class="answer" method="post" action={`${pathTo.inbox(intervention.id)}?sent=1`} data-testid="answer">
      <div class="buttons">
        <button type="submit" class="button" data-variant="primary" name="decision" value={go.value}>
          {go.label}
        </button>
        <button type="submit" class="button" name="decision" value={stop.value}>
          {stop.label}
        </button>
      </div>
    </form>
  )
}

async function page(c: Context, screen: Screen, id: string, shown: Shown): Promise<Response> {
  const item = await readItem(screen, id)
  if (item === null)
    return renderScreen(
      c,
      { title: "介入は無い", screen: "inbox", status: 404 },
      <div data-testid="not-found">
        <h2>介入は無い</h2>
        <p class="note">
          idが違うか、Hookと一緒に消えた。<a href="/inbox">自分の番へ戻る</a>
        </p>
      </div>,
    )
  const { intervention } = item
  const { id: shownId, kind, status, hook, resource } = intervention
  const blocked = blockedBy(item)
  const open = status === "pending" && !blocked
  const others = (shown.problems ?? []).filter(({ path }) => !(kind === "question" && open && path === "text"))
  return renderScreen(
    c,
    { title: `${KIND_WORD[kind]}: ${hook.name}`, screen: "inbox", status: shown.status },
    <>
      <div data-testid="item" data-id={shownId} data-kind={kind} data-status={status} data-open={String(open)}>
        <div class="lead">
          <h2>
            <span class="kind">{KIND_WORD[kind]}</span>
            <Title text={hook.name} />
          </h2>
        </div>
        <p>
          <Subject resource={resource} />
        </p>
        {shown.notRecorded && open && (
          <Notice tone="bad">
            <span data-testid="not-recorded">答えは記録されていない。ログインが切れていたかもしれない。もう一度押す</span>
          </Notice>
        )}
        <Problems problems={others} />
        {status !== "pending" && <Closed intervention={intervention} />}
        {blocked && (status === "pending" || status === "cancelled") && <HookStopped item={item} />}
        {open && <Effect item={item} now={screen.now} />}
        <Asked item={item} open={open} shown={shown} />
        <Details item={item} now={screen.now} />
      </div>
      {open && <Answer intervention={intervention} />}
    </>,
  )
}

const TOO_LARGE = "送った文が大きすぎて読めなかった。答えは1万文字まで。ブラウザの戻るで、打った文に戻れる"
const NOT_FORM = "フォームの形で送られていない"

export const GET = defineHandler((c) => page(c, screenOf(c), c.req.param("id") ?? "", { status: 200, notRecorded: c.req.query("sent") !== undefined }))

export const POST = defineHandler(async (c) => {
  const screen = screenOf(c)
  const id = c.req.param("id") ?? ""
  const read = await readForm(c)
  if (!read.ok) return page(c, screen, id, { status: read.status, problems: [{ path: "", message: read.status === 413 ? TOO_LARGE : NOT_FORM }] })
  const text = read.form.get("text")
  const decision = read.form.get("decision")
  // 閉じるときに打ちかけの文を送ると、resolved の Event に入って相手へ届きうる。画面は「閉じると何も送らない」と書いている
  const body = { decision, ...(text && decision !== "dismiss" ? { text } : {}) }
  const reply = await answerIntervention(screen.exec, screen.shown, screen.caller, id, body, screen.now)
  if (reply.status === 200) return seeOther(c, `/inbox?done=${encodeURIComponent(id)}`)
  if (reply.status === 403) return c.text(String(reply.body.error), 403)
  if (reply.status === 400) return page(c, screen, id, { status: 400, problems: reply.body.details as Problem[], typed: text })
  return page(c, screen, id, { status: reply.status === 404 ? 404 : 409, typed: text })
})
