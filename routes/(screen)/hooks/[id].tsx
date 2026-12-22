// /hooks/:id: 1つの Hook を見て、有効にする、止める、試す、1回送る、直す、消す（docs/design/phase-6-dashboard.md の8.4と8.5）
import type { Context } from "hono"
import type { Executor } from "../../../src/core/types"
import type { AiEnv } from "../../../src/server/screen/ai"
import type { FC } from "hono/jsx"
import { defineHandler } from "void"
import type { HookVersion } from "../../../src/core/hooks/store"
import type { TryResult } from "../../../src/core/hooks/try"
import type { HookDefinition } from "../../../src/core/hooks/types"
import { NOTIFY_UNSET, targetOf } from "../../../src/core/hooks/notify"
import { needsApproval } from "../../../src/core/interventions"
import { changeHook, checkDefinition, removeHook, startHook, testHook, type Problem, type Reply } from "../../../src/server/hook-api"
import { screenOf, type Screen } from "../../../src/server/screen/context"
import { readForm, type Form } from "../../../src/server/screen/form"
import {
  CheckPanel,
  definitionText,
  DefinitionField,
  Differences,
  hasJudge,
  hookState,
  hostOf,
  proposedByAi,
  readHookPage,
  readTrial,
  readTyped,
  RecentExecutions,
  Reading,
  State,
  together,
  trialRefusal,
  TryResults,
  typedProblems,
  type Checked,
  type HookPage,
  type Trial,
} from "../../../src/server/screen/hooks"
import { pathTo } from "../../../src/server/screen/nav"
import { renderScreen, seeOther } from "../../../src/server/screen/page"
import { Notice, Problems, Time, Title, visibleText } from "../../../src/server/screen/parts"
import { differences, readDefinition } from "../../../src/server/screen/reading"
import { executionWord } from "../../../src/server/screen/words"

type Status = 200 | 400 | 404 | 409 | 413
type Message = { tone?: "good" | "bad"; text: string; link?: { href: string; label: string } }
type View = { typed: string; version: number; eventId: string; message: Message | null; problems: Problem[]; checked: Checked | null; tried: TryResult[] | null; conflict: HookVersion | null; status: Status }

type Data = HookPage & { trial: Trial | null }

const FORM_ID = "hook"
const AI_MADE = "AIが作った版である。人はまだ有効にしていない。名前と条件の文もAIが書いた。下の『すること』と『外へ出る値』を見て決める"

const viewOf = (data: Data, over: Partial<View> = {}): View => ({
  typed: definitionText(data.hook.definition),
  version: data.hook.version,
  eventId: "",
  message: null,
  problems: [],
  checked: null,
  tried: null,
  conflict: null,
  status: 200,
  ...over,
})

const missing = (c: Context) =>
  renderScreen(
    c,
    { title: "Hookが無い", screen: "hooks", status: 404 },
    <div data-testid="missing">
      <h2>Hookが無い</h2>
      <Notice tone="bad">そのidのHookは無い。消されたかもしれない</Notice>
      <a href="/hooks">一覧へ戻る</a>
    </div>,
  )

const STOPPED_WHY: Record<string, (failures: number) => string> = {
  consecutive_failures: (failures) => `${failures}回続けて失敗した`,
  consecutive_run_failures: (failures) => `頼んだ仕事が${failures}回続けて失敗した`,
  hourly_limit: () => "1時間の上限に達した",
}
const stoppedWhy = ({ hook }: Data) => {
  const reason = hook.stoppedReason ?? ""
  return Object.hasOwn(STOPPED_WHY, reason) ? STOPPED_WHY[reason](hook.consecutiveFailures) : reason
}

const Stopped: FC<{ data: Data }> = ({ data }) => {
  const failed = data.executions.find((execution) => execution.status === "failed")
  return (
    <div data-testid="stopped" data-reason={data.hook.stoppedReason ?? undefined}>
      <Notice tone="bad">
        自動で止まった（<Time at={data.hook.stoppedAt} />
        ）。理由: {stoppedWhy(data)}。
        {failed && (
          <>
            最後の失敗はHTTP {failed.responseStatus ?? "無し"}。<a href={pathTo.execution(failed.id)}>失敗した実行</a>。
          </>
        )}
        直すのは<a href="#definition">定義</a>か、設定ファイルの宛先と秘密の値。直したら有効にする
      </Notice>
    </div>
  )
}

const AiMade: FC<{ data: Data }> = ({ data }) => {
  const [current, previous] = data.versions
  const changed = previous === undefined ? [] : differences(previous.definition, current.definition)
  return (
    <div data-testid="ai-made">
      <Notice>{AI_MADE}</Notice>
      {previous !== undefined && (
        <section>
          <h3>前の版（版{previous.version}）との違い</h3>
          {changed.length === 0 ? <p class="note">値の違いは無い</p> : <Differences items={changed} />}
        </section>
      )}
    </div>
  )
}

const Conflict: FC<{ current: HookVersion; message: Message | null }> = ({ current }) => (
  <div data-testid="conflict" data-version={current.version}>
    <h3>
      いまの版（版{current.version}、<Title text={current.createdBy ?? "作った人は無い"} />）
    </h3>
    <p class="note">左は打った定義のまま。いまの版を見て、直してから送り直す</p>
    <pre class="json">{visibleText(definitionText(current.definition))}</pre>
  </div>
)

/** 判定の条件があり、設定の ai と鍵がそろうときだけ出す。押せないときも、理由と一緒に出す。描き直しではチェックを外す。押し直すたびに費用がかかるため */
const JudgeCheck: FC<{ trial: Trial }> = ({ trial }) => {
  const refusal = trialRefusal(trial)
  return (
    <div data-testid="judge-trial" data-state={trial.ai.state} data-left={trial.left.left} data-by={trial.left.by} data-refused={refusal?.key}>
      <p>
        <label>
          <input type="checkbox" name="judge" value="on" form={FORM_ID} disabled={refusal !== null} data-testid="judge-check" /> AIの判定も試す。費用がかかり、きょうの残りは{trial.left.left}回
        </label>
      </p>
      <p class="note">決まった条件が当たった最初の1件だけでAIを呼ぶ。チェックを付けなければ、AIを呼ばない</p>
      {refusal !== null && (
        <div data-testid="judge-refusal">
          <Notice tone="bad">
            押せない。{refusal.text}
            {refusal.until !== undefined && <Time at={refusal.until} />}
          </Notice>
        </div>
      )}
    </div>
  )
}

function HookScreen(props: { data: Data; view: View; screen: Screen }) {
  const { data, view, screen } = props
  const { hook, versions, executions, statuses, cancellable } = data
  const current = versions[0]
  const target = targetOf(hook.definition.action, screen.deps.notify) ?? NOTIFY_UNSET
  const host = hostOf(screen.deps.targets, target)
  const asks = needsApproval(hook.definition, screen.deps.targets, screen.deps.notify)
  return (
    <>
      <div class="lead">
        <h2>
          <Title text={hook.definition.name} />
        </h2>
        <State state={hookState(hook, screen.now)} />
      </div>
      {view.message !== null && (
        <div data-testid="message" data-tone={view.message.tone}>
          <Notice tone={view.message.tone}>
            {view.message.text}
            {view.message.link && (
              <>
                {" "}
                <a href={view.message.link.href}>{view.message.link.label}</a>
              </>
            )}
          </Notice>
        </div>
      )}
      {!hook.enabled && hook.stoppedReason !== null && <Stopped data={data} />}
      {proposedByAi(hook, current) && <AiMade data={data} />}
      <form id={FORM_ID} method="post">
        <input type="hidden" name="version" value={String(view.version)} />
      </form>
      <section data-testid="switch">
        <div class="actions">
          {hook.enabled ? (
            <button class="button" type="submit" form={FORM_ID} name="do" value="stop" data-variant="danger" data-testid="stop">
              止める
            </button>
          ) : (
            <button class="button" type="submit" form={FORM_ID} name="do" value="enable" data-variant="primary" data-testid="enable">
              有効にする
            </button>
          )}
          <a class="button" href="#try">
            試す
          </a>
          <a class="button" href="#definition">
            定義を直す
          </a>
        </div>
        {hook.enabled ? (
          <p class="note" data-testid="cancellable" data-count={cancellable}>
            {cancellable === 0 ? "いま送る前の実行は無い。止めると、この後に届くEventでは動かない" : `止めると、送る前の実行${cancellable}件が取り消される`}
          </p>
        ) : (
          <p class="note">有効にすると、有効にした後に届くEventだけが対象になる。止めていた間のEventでは動かない</p>
        )}
      </section>
      <section data-testid="about">
        <h3>読み下し</h3>
        <Reading lines={readDefinition(hook.definition, screen.deps.targets, screen.deps.notify)} />
        <p class="note" data-testid="version" data-version={hook.version}>
          いまの版は{hook.version}。作った人は <Title text={current?.createdBy ?? "無い"} />（<Time at={current?.createdAt ?? null} />）
        </p>
        <p class="note" data-testid="statuses">
          このHookの直近1,000件の実行:{" "}
          {statuses.length === 0
            ? "無い"
            : statuses.map(({ status, approval, judging, held, unbuilt, n }, i) => (
                <span data-status={status} data-approval={approval ?? undefined} data-judging={judging ? "true" : undefined} data-held={held ? "true" : undefined} data-unbuilt={unbuilt ? "true" : undefined} data-count={n}>
                  {i === 0 ? "" : "、"}
                  {executionWord({ status, approval, judging, held, unbuilt })} {n}
                </span>
              ))}
        </p>
      </section>
      <section data-testid="recent">
        <h3>直近の実行</h3>
        {executions.length === 0 ? (
          <p class="empty" data-testid="no-executions">
            まだ動いていない。<a href="#try">試す</a>
          </p>
        ) : (
          <RecentExecutions executions={executions} />
        )}
      </section>
      <section id="try" data-testid="try">
        <h3>試す</h3>
        <p class="note">Eventの番号を空にすると、直近の20件に当てる。試すときは送らない</p>
        {data.trial !== null && hasJudge(hook.definition) && <JudgeCheck trial={data.trial} />}
        <div class="inline-form">
          <div>
            <label class="field" for="eventId">
              Eventの番号
            </label>
            <input type="number" id="eventId" name="eventId" form={FORM_ID} min="1" inputmode="numeric" value={view.eventId} />
          </div>
          <button class="button" type="submit" form={FORM_ID} name="do" value="test" data-testid="test">
            試す
          </button>
          <button class="button" type="submit" form={FORM_ID} name="do" value="run" data-testid="run">
            条件を見ずに1回送る
          </button>
        </div>
        <p class="note" data-testid="run-target">
          「条件を見ずに1回送る」はEventの番号が要り、宛先 <Title text={target} />（{host ?? "設定に無い"}）へ本当に送る。{asks ? "承認の要るHookなので、承認待ちになる" : "送るのは次の毎分の処理"}
        </p>
        {view.tried !== null && <TryResults results={view.tried} definition={hook.definition} empty="当てるEventが無い。trigger.eventの綴りか、Eventが届いているかを見る" />}
      </section>
      <section id="definition" data-testid="definition-section">
        <h3>定義</h3>
        <div class="two">
          <div>
            <Problems problems={view.problems} />
            <DefinitionField text={view.typed} form={FORM_ID} />
            <div class="actions">
              <button class="button" type="submit" form={FORM_ID} name="do" value="check" data-testid="check">
                確かめる
              </button>
              <button class="button" type="submit" form={FORM_ID} name="do" value="save" data-variant="primary" data-testid="save">
                保存する（版{view.version + 1}になる）
              </button>
            </div>
            <p class="note">保存すると版が上がり、作った人が自分になる。動いているか止まっているかは変わらない</p>
          </div>
          <div data-testid="check-panel">
            {view.conflict !== null ? (
              <Conflict current={view.conflict} message={view.message} />
            ) : view.checked !== null ? (
              <CheckPanel checked={view.checked} />
            ) : (
              <p class="note">「確かめる」を押すと、打った定義の読み下しと、直近のEventに当てた結果がここに出る。保存せず、送らない</p>
            )}
          </div>
        </div>
      </section>
      {versions.length > 1 && (
        <section data-testid="versions">
          <h3>前の版</h3>
          {versions.slice(1).map((version) => (
            <details data-version={version.version}>
              <summary>
                版{version.version}、<Title text={version.createdBy ?? "作った人は無い"} />、<Time at={version.createdAt} />
              </summary>
              <pre class="json">{visibleText(definitionText(version.definition))}</pre>
            </details>
          ))}
        </section>
      )}
      <section data-testid="delete-section">
        <details>
          <summary>消す</summary>
          <p class="note">消すと、待っている実行は取り消され、終わった実行と版は残る</p>
          <form method="post">
            <button class="button" type="submit" name="do" value="delete" data-variant="danger" data-testid="delete">
              このHookを消す
            </button>
          </form>
        </details>
      </section>
    </>
  )
}

const draw = (c: Context, screen: Screen, data: Data, view: View) =>
  renderScreen(c, { title: data.hook.definition.name, screen: "hooks", status: view.status }, <HookScreen data={data} view={view} screen={screen} />)

/** フォームの値は文字列で届く。数に直せるものだけ数にし、ほかはそのまま渡して API の検査に任せる */
const numberOr = (text: string | undefined): unknown => (text !== undefined && /^\d{1,15}$/.test(text) ? Number(text) : text)

const errorOf = (reply: Reply): string => (typeof reply.body.error === "string" ? reply.body.error : "要求に誤りがある")
const problemsOf = (reply: Reply): Problem[] => typedProblems((reply.body.details as Problem[] | undefined) ?? [])
const statusOf = (reply: Reply): Status => (reply.status === 404 || reply.status === 409 ? reply.status : 400)

function ranMessage(c: Context, data: Data): Message | null {
  const ran = c.req.query("ran")
  const execution = ran === undefined ? undefined : data.executions.find(({ id }) => id === ran)
  if (!execution) return null
  const link = { href: pathTo.execution(execution.id), label: "作った実行" }
  return execution.status === "waiting" && execution.approval === "pending"
    ? { tone: "good", text: "1回送る実行を作り、承認待ちにした。人の番で承認すると送る。", link }
    : { tone: "good", text: "1回送る実行を作った。次の毎分の処理で送る。", link }
}

/** 同じ together に載せると、Hook の読み取りと1回の batch になる */
async function load(c: Context, screen: Screen, x: Executor, id: string, trial = true): Promise<Data | null> {
  const [page, read] = await Promise.all([readHookPage(x, id, screen.now), trial ? readTrial(x, c.env as AiEnv, screen.deps, id, screen.now) : null])
  return page && { ...page, trial: read }
}

export const GET = defineHandler(async (c) => {
  const screen = screenOf(c)
  const data = await load(c, screen, together(screen.exec), c.req.param("id") ?? "")
  if (!data) return missing(c)
  return draw(c, screen, data, viewOf(data, { message: ranMessage(c, data) }))
})

async function act(c: Context, screen: Screen, id: string, form: Form): Promise<Response> {
  const { exec, deps, caller, now } = screen
  const x = together(exec)
  const typedText = form.get("definition")
  const eventId = form.get("eventId") ?? ""
  const version = numberOr(form.get("version"))
  const reload = () => load(c, screen, x, id)
  const keep = (data: Data, over: Partial<View>) => viewOf(data, { typed: typedText ?? definitionText(data.hook.definition), eventId, version: typeof version === "number" ? version : data.hook.version, ...over })
  const refused = async (reply: Reply) => {
    const data = await reload()
    if (!data) return missing(c)
    if (reply.status === 409 && typeof version === "number" && version !== data.hook.version)
      return draw(c, screen, data, keep(data, { status: 409, version: data.hook.version, conflict: data.versions[0], message: { tone: "bad", text: errorOf(reply) } }))
    return draw(c, screen, data, keep(data, { status: statusOf(reply), problems: problemsOf(reply), message: { tone: "bad", text: errorOf(reply) } }))
  }

  switch (form.get("do")) {
    case "enable":
    case "stop": {
      const enabled = form.get("do") === "enable"
      if (enabled && typedText !== undefined) {
        const data = await reload()
        if (!data) return missing(c)
        const typed = readTyped(typedText)
        const seen = data.versions.find((v) => v.version === version)?.definition
        if (seen !== undefined && (!typed.ok || differences(seen, typed.value as HookDefinition).length > 0))
          return draw(c, screen, data, keep(data, { status: 409, message: { tone: "bad", text: "定義を直してある。先に保存してから有効にする。直す前に戻すなら、この画面を開き直す" } }))
      }
      const reply = await changeHook(exec, deps, caller, id, { version, enabled })
      return reply.status === 200 ? seeOther(c, pathTo.hook(id)) : refused(reply)
    }
    case "save": {
      const typed = readTyped(typedText ?? "")
      if (!typed.ok) {
        const data = await reload()
        return data ? draw(c, screen, data, keep(data, { status: 400, problems: [typed.problem] })) : missing(c)
      }
      const reply = await changeHook(exec, deps, caller, id, { version, definition: typed.value })
      return reply.status === 200 ? seeOther(c, pathTo.hook(id)) : refused(reply)
    }
    case "check": {
      const typed = readTyped(typedText ?? "")
      if (!typed.ok) {
        const data = await reload()
        return data ? draw(c, screen, data, keep(data, { status: 400, problems: [typed.problem] })) : missing(c)
      }
      const [data, reply] = await Promise.all([reload(), checkDefinition(x, deps, { definition: typed.value }, id)])
      if (!data) return missing(c)
      if (reply.status !== 200) return draw(c, screen, data, keep(data, { status: 400, problems: problemsOf(reply) }))
      const definition = reply.body.definition as HookDefinition
      return draw(c, screen, data, keep(data, { checked: { definition, lines: readDefinition(definition, deps.targets, deps.notify), results: reply.body.results as TryResult[] } }))
    }
    case "test": {
      // チェックが付いていれば、残りの回数を AI を呼んだ後に読む。呼ぶ前に読むと、減る前の数を出す
      const judge = form.get("judge") === "on"
      const body = { ...(eventId === "" ? {} : { eventId: numberOr(eventId) }), ...(judge && { judge: true }) }
      const [page, reply] = await Promise.all([load(c, screen, x, id, !judge), testHook(x, deps, id, body)])
      const data = page && judge ? { ...page, trial: await readTrial(x, c.env as AiEnv, deps, id, deps.now()) } : page
      if (!data) return missing(c)
      if (reply.status !== 200) return draw(c, screen, data, keep(data, { status: statusOf(reply), message: { tone: "bad", text: reply.status === 400 ? "Eventの番号は1以上の整数にする" : errorOf(reply) } }))
      return draw(c, screen, data, keep(data, { tried: reply.body.results as TryResult[] }))
    }
    case "run": {
      const reply = await startHook(exec, deps, { boundaries: screen.shown, displayRepo: screen.displayRepo }, id, { eventId: numberOr(eventId) })
      if (reply.status === 201) return seeOther(c, `${pathTo.hook(id)}?ran=${encodeURIComponent((reply.body.execution as { id: string }).id)}`)
      if (reply.status === 400) {
        const data = await reload()
        return data ? draw(c, screen, data, keep(data, { status: 400, message: { tone: "bad", text: "「条件を見ずに1回送る」には、Eventの番号を1以上の整数で入れる" } })) : missing(c)
      }
      return refused(reply)
    }
    case "delete": {
      const reply = await removeHook(exec, id, now)
      return reply.status === 200 ? seeOther(c, "/hooks") : missing(c)
    }
    default: {
      const data = await reload()
      return data ? draw(c, screen, data, keep(data, { status: 400, message: { tone: "bad", text: "知らない操作" } })) : missing(c)
    }
  }
}

export const POST = defineHandler(async (c) => {
  const screen = screenOf(c)
  const id = c.req.param("id") ?? ""
  const read = await readForm(c)
  if (read.ok) return act(c, screen, id, read.form)
  const data = await load(c, screen, together(screen.exec), id)
  if (!data) return missing(c)
  return draw(c, screen, data, viewOf(data, { status: read.status, message: { tone: "bad", text: read.status === 413 ? "送った定義が大きすぎる" : "フォームの形が違う" } }))
})
