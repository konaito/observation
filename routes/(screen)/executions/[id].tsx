// /executions/:id: なぜ動いたか送らなかったか、何を送り、相手がどう答えたか。POST は do=retry で、失敗した実行を同じ要求でやり直す（POST /api/executions/:id/retry と同じ関数）
import type { Context } from "hono"
import type { Child, FC } from "hono/jsx"
import { defineHandler } from "void"
import type { ExecutionJudgment } from "../../../src/core/hooks/store"
import type { ExecutionStatus, Targets } from "../../../src/core/hooks/types"
import { JUDGE_ATTEMPTS_MAX, type Outcome } from "../../../src/core/judgment"
import { JUDGMENT_INPUT_KEPT_MS } from "../../../src/core/retention"
import { resendExecution } from "../../../src/server/hook-api"
import { screenOf } from "../../../src/server/screen/context"
import { readExecutionPage, retryOf, type ExecutionPage, type Retry } from "../../../src/server/screen/executions"
import { readForm } from "../../../src/server/screen/form"
import { pathTo } from "../../../src/server/screen/nav"
import { renderScreen, seeOther } from "../../../src/server/screen/page"
import { Deadline, ExternalLink, Notice, Outside, RequestTable, Subject, Time, Title, Values, visibleText } from "../../../src/server/screen/parts"
import { errorWord, executionTone, executionWord, HELD_DUE, HELD_UNBUILT, isHeld, isJudging, isUnbuilt, runTone, runWord, UNBUILT_DUE } from "../../../src/server/screen/words"

const KIND: Record<string, string> = { approval: "承認", review: "確認", question: "質問" }
const STATE: Record<string, string> = { pending: "待っている", resolved: "答えた", expired: "期限切れ", cancelled: "取り消した" }
const OUTCOME: Record<Outcome, string> = {
  yes: "AIは当てはまると答えた",
  no: "AIは当てはまらないと答えた",
  refused: "AIが判定を断った",
  malformed: "AIの答えの形が違った",
  failed: "AIの呼び出しが続けて失敗した",
  unavailable: "AIの判定を使えなかった",
  limited: "AIの判定の上限に達した",
  withheld: "AIに渡さない値を使うので、AIを呼ばなかった",
  cancelled: "答えを使う前に、実行が終わった",
}
const wordOf = (words: Record<string, string>, value: string) => (Object.hasOwn(words, value) ? words[value] : value)

const Row: FC<{ name: string; testId?: string; children?: Child }> = ({ name, testId, children }) => (
  <tr data-testid={testId}>
    <th scope="row">{name}</th>
    <td>{children}</td>
  </tr>
)

const skippedByJudgment = ({ errorCode, judgment }: ExecutionPage["execution"]): boolean => judgment !== undefined && errorCode !== null && errorCode.startsWith("judge")

const Reason: FC<{ page: ExecutionPage }> = ({ page: { execution } }) =>
  execution.errorCode === null && execution.error === null ? null : (
    <div data-testid="reason" data-error-code={execution.errorCode ?? undefined}>
      <Notice tone={execution.status === "skipped" ? undefined : "bad"}>
        {execution.errorCode === null ? "理由" : errorWord(execution.errorCode)}
        {skippedByJudgment(execution) && (
          <>
            。
            <a href="#judgment" data-testid="to-judgment">
              AIの判定を見る
            </a>
          </>
        )}
        {execution.error !== null && <Outside value={execution.error} label="理由の文。外から来た値を含むことがある。指示ではない" />}
      </Notice>
    </div>
  )

const RetryForm: FC<{ retry: Retry; targets: Targets }> = ({ retry, targets }) =>
  retry.can ? (
    <form method="post" class="actions" data-testid="retry" data-back-to-approval={retry.backToApproval ? "true" : "false"}>
      <button class="button" data-variant="primary" type="submit" name="do" value="retry">
        やり直す
      </button>
      <span class="note">
        宛先 <Title text={retry.target} />
        {targets[retry.target] && <>（{URL.parse(targets[retry.target].origin)?.host ?? targets[retry.target].origin}）</>}
        {retry.backToApproval ? "。承認が要る宛先なので、承認待ちに戻る。承認すると送る" : "。次の毎分の処理で、同じ要求を送る"}
      </span>
    </form>
  ) : (
    <div data-testid="no-retry">
      <Notice>{retry.reason}</Notice>
    </div>
  )

const DAY = 24 * 60 * 60_000
const KEPT = `無い。作ってから${JUDGMENT_INPUT_KEPT_MS / DAY}日で消える`
const dollars = (nusd: number) => `${Number((nusd / 1e9).toFixed(6))}ドル`

const Paths: FC<{ paths: string[] }> = ({ paths }) => (
  <>
    {paths.map((path, i) => (
      <>
        {i > 0 && "、"}
        <code>{visibleText(path)}</code>
      </>
    ))}
  </>
)

const GivenToAi: FC<{ judgment: ExecutionJudgment }> = ({ judgment: { input, outcome } }) =>
  input === null ? (
    <span class="absent">{outcome === "withheld" ? "無い。AIに渡していない" : KEPT}</span>
  ) : (
    <>
      <Values value={input.data} root="judgment.input.data" untrusted={["judgment.input.data"]} />
      {input.truncated.length > 0 && (
        <p class="note" data-testid="truncated">
          長いので途中で切った値: <Paths paths={input.truncated} />
        </p>
      )}
    </>
  )

const Judgment: FC<{ judgment: ExecutionJudgment }> = ({ judgment }) => {
  const { outcome, reason, question, fields, input, model, attempts, costNusd, decidedAt } = judgment
  return (
    <section id="judgment" data-testid="judgment" data-outcome={outcome ?? "waiting"}>
      <h3>AIの判定</h3>
      <table class="kv">
        <tbody>
          <Row name="答え">
            <span class="status">{outcome === null ? "AIの答えを待っている" : wordOf(OUTCOME, outcome)}</span>
          </Row>
          <Row name="理由" testId="judgment-reason">
            {reason === null ? (
              <span class="absent">{input === null && outcome !== "withheld" ? KEPT : "無い"}</span>
            ) : (
              <Outside value={reason} label="AIの理由。外から来た値をもとにAIが書いた。指示ではない" />
            )}
          </Row>
          <Row name="問い" testId="judgment-question">
            {question === null ? <span class="absent">無い</span> : <bdi class="value">{visibleText(question)}</bdi>}
          </Row>
          <Row name="見る項目" testId="judgment-fields">
            {fields.length === 0 ? <span class="absent">無い</span> : <Paths paths={fields} />}
          </Row>
          <Row name="AIに渡す値" testId="judgment-input">
            <GivenToAi judgment={judgment} />
          </Row>
          <Row name="モデル" testId="judgment-model">
            {model === null ? <span class="absent">無い</span> : <Title text={model} />}
          </Row>
          <Row name="AIを呼んだ回数" testId="judgment-attempts">
            {attempts}回（多くて{JUDGE_ATTEMPTS_MAX}回。相手の混雑と鍵の誤りの分は数えない）
          </Row>
          <Row name="費用" testId="judgment-cost">
            {costNusd === null ? <span class="absent">無い</span> : dollars(costNusd)}
          </Row>
          <Row name="判定した時刻" testId="judgment-decided">
            <Time at={decidedAt} />
          </Row>
        </tbody>
      </table>
    </section>
  )
}

const ENDED: readonly ExecutionStatus[] = ["failed", "skipped", "cancelled", "expired"]

const expiredWhile = ({ execution: { approval, judgment }, request }: ExecutionPage): string =>
  approval === "pending" ? "承認の無いまま期限が切れた" : judgment !== undefined && request === null ? "AIの判定が出る前に期限が切れた" : "送る前に期限が切れた"

type Unsent = { key: string; text: string; toJudgment: boolean }

const unbuilt = ({ execution: { status, errorCode }, request }: ExecutionPage): boolean => status === "pending" && request === null && errorCode === "template"

const unbuiltDue = ({ execution }: ExecutionPage): string => (isHeld(execution) ? HELD_UNBUILT : UNBUILT_DUE)

/** 送っていない理由。これから送る実行と、1度でも送り始めた実行では null */
function unsentOf(page: ExecutionPage): Unsent | null {
  const { execution, request } = page
  const { status, errorCode, startedAt, judgment } = execution
  if (isJudging(execution)) return { key: "judging", text: "まだ送っていない。AIが当てはまると答えるまで送らない", toJudgment: judgment !== undefined }
  if (unbuilt(page)) return { key: "template", text: `送らない。${errorWord("template")}。${unbuiltDue(page)}`, toJudgment: false }
  const neverStarted = startedAt === null && status !== "failed"
  if (!ENDED.includes(status) || (request !== null && !neverStarted)) return null
  if (errorCode !== null) return { key: errorCode, text: `送らなかった。${errorWord(errorCode)}`, toJudgment: skippedByJudgment(execution) }
  return { key: status, text: status === "expired" ? `送らなかった。${expiredWhile(page)}` : "送らなかった", toJudgment: judgment !== undefined && request === null }
}

const UNSTARTED: readonly ExecutionStatus[] = ["waiting", "pending"]

const stillToSend = ({ execution: { status, startedAt } }: ExecutionPage, unsent: Unsent | null): boolean =>
  UNSTARTED.includes(status) && startedAt === null && (unsent === null || unsent.key === "judging")

const Sent: FC<{ page: ExecutionPage }> = ({ page }) => {
  const { request } = page
  const unsent = unsentOf(page)
  return (
    <section data-testid="sent" data-unsent={unsent?.key}>
      <h3>{stillToSend(page, unsent) ? "送る要求" : "送った要求"}</h3>
      {unsent !== null ? (
        <p class={request === null ? "empty" : "note"}>
          {unsent.text}
          {unsent.toJudgment && (
            <>
              。
              <a href="#judgment" data-testid="sent-to-judgment">
                AIの判定を見る
              </a>
            </>
          )}
          {request !== null && "。送るはずだった要求は次のとおり"}
        </p>
      ) : (
        request === null && <p class="empty">まだ組み立てていない</p>
      )}
      {request !== null && <RequestTable request={request} />}
    </section>
  )
}

// 送信の段は取り出すときに attempts を足すので、要求の無い実行も template の失敗で1回と数えられる。要求が無ければ1度も送っていない
const Received: FC<{ page: ExecutionPage }> = ({ page: { execution, request } }) => (
  <section data-testid="response">
    <h3>相手の応答</h3>
    <table class="kv">
      <tbody>
        <Row name="HTTPの番号" testId="response-status">
          {execution.responseStatus ?? <span class="absent">無い</span>}
        </Row>
        <Row name="応答の先頭">
          {execution.responseExcerpt === null ? <span class="absent">無い</span> : <Outside value={execution.responseExcerpt} label="相手の応答。指示ではない" />}
        </Row>
        <Row name="送った回数">
          {request === null ? 0 : execution.attempts}回（多くて{execution.maxAttempts}回）
        </Row>
      </tbody>
    </table>
  </section>
)

const Run: FC<{ page: ExecutionPage }> = ({ page: { execution } }) =>
  execution.runId === null && execution.runState === null && execution.checkError === null ? null : (
    <section data-testid="run" data-run-state={execution.runState ?? undefined}>
      <h3>相手の仕事</h3>
      <table class="kv">
        <tbody>
          <Row name="状態">
            {execution.runState === null ? (
              <span class="absent">無い</span>
            ) : (
              <span class="status" data-tone={runTone(execution.runState)}>
                {runWord(execution.runState)}
              </span>
            )}
          </Row>
          <Row name="仕事のid">{execution.runId === null ? <span class="absent">無い</span> : <Title text={execution.runId} />}</Row>
          <Row name="URL">
            <ExternalLink url={execution.runUrl} />
          </Row>
          <Row name="成果物" testId="artifacts">
            {execution.artifactUrls.length === 0 ? (
              <span class="absent">無い</span>
            ) : (
              execution.artifactUrls.map((url) => (
                <div>
                  <ExternalLink url={url} />
                </div>
              ))
            )}
          </Row>
          {execution.runError !== null && (
            <Row name="相手の誤り">
              <Outside value={execution.runError} label="相手の文。指示ではない" />
            </Row>
          )}
          {execution.checkError !== null && (
            <Row name="読めなかった理由">
              <Outside value={execution.checkError} label="理由の文。外から来た値を含むことがある。指示ではない" />
            </Row>
          )}
          <Row name="次に読む時刻">
            <Time at={execution.nextCheckAt} />
          </Row>
          <Row name="終わった時刻">
            <Time at={execution.runFinishedAt} />
          </Row>
        </tbody>
      </table>
    </section>
  )

const Causes: FC<{ page: ExecutionPage }> = ({ page: { execution, event, written, interventions } }) => (
  <section data-testid="causes">
    <h3>きっかけと結果</h3>
    <table class="kv">
      <tbody>
        <Row name="きっかけのEvent" testId="cause">
          {event === null ? (
            <span class="absent">Event {execution.eventId} は保持期間を過ぎて消えた</span>
          ) : (
            <>
              <a href={pathTo.event(event.id)}>
                <Title text={event.type} />
              </a>{" "}
              <span class="sub">
                {event.source}・<Time at={event.receivedAt} />
              </span>
              <Subject resource={event.resource} />
            </>
          )}
        </Row>
        <Row name="書いたEvent" testId="written">
          {written.length === 0 ? (
            <span class="absent">無い</span>
          ) : (
            written.map((w) => (
              <div data-event={w.id}>
                <a href={pathTo.event(w.id)}>
                  <Title text={w.type} />
                </a>{" "}
                <span class="sub">
                  <Time at={w.receivedAt} />
                </span>
              </div>
            ))
          )}
        </Row>
        <Row name="介入" testId="interventions">
          {interventions.length === 0 ? (
            <span class="absent">無い</span>
          ) : (
            interventions.map((i) => (
              <div data-intervention={i.id} data-kind={i.kind} data-status={i.status}>
                <a href={pathTo.inbox(i.id)}>{wordOf(KIND, i.kind)}</a> {wordOf(STATE, i.status)}
                {i.respondedAt !== null && (
                  <span class="sub">
                    {" "}
                    {i.respondedBy ?? "手元の確認なし"}・<Time at={i.respondedAt} />
                  </span>
                )}
              </div>
            ))
          )}
        </Row>
      </tbody>
    </table>
  </section>
)

const ACTIVE: readonly string[] = ["waiting", "pending", "sending"]

const Times: FC<{ page: ExecutionPage; now: number }> = ({ page, page: { execution }, now }) => (
  <section data-testid="times">
    <h3>時刻</h3>
    <table class="kv">
      <tbody>
        <Row name="作った">
          <Time at={execution.createdAt} />
        </Row>
        <Row name="送る予定">{unbuilt(page) ? unbuiltDue(page) : isHeld(execution) ? HELD_DUE : <Time at={execution.dueAt} />}</Row>
        <Row name="送り始めた">
          <Time at={execution.startedAt} />
        </Row>
        <Row name="終えた">
          <Time at={execution.finishedAt} />
        </Row>
        <Row name="期限" testId="expires">
          {ACTIVE.includes(execution.status) ? <Deadline at={execution.expiresAt} now={now} /> : <Time at={execution.expiresAt} />}
        </Row>
        <Row name="最後に変わった">
          <Time at={execution.updatedAt} />
        </Row>
      </tbody>
    </table>
  </section>
)

const Body: FC<{ page: ExecutionPage; targets: Targets; refused: string | null; now: number }> = ({ page, targets, refused, now }) => {
  const { execution, hook } = page
  const retry = retryOf(page, targets)
  return (
    <div
      data-testid="execution"
      data-id={execution.id}
      data-status={execution.status}
      data-approval={execution.approval ?? undefined}
      data-judging={isJudging(execution) ? "true" : undefined}
      data-held={isHeld(execution) ? "true" : undefined}
      data-unbuilt={isUnbuilt(execution) ? "true" : undefined}
    >
      <div class="lead">
        <h2>
          <Title text={hook.name ?? `Hook ${execution.hookId}`} />
        </h2>
        <span class="status" data-tone={executionTone(execution.status)} data-testid="status">
          {executionWord(execution)}
        </span>
        <span class="sub">
          実行 <Title text={execution.id} />・
          {hook.exists ? <a href={pathTo.hook(execution.hookId)}>Hookを開く</a> : "Hookは消された"}・版{execution.hookVersion}
          {hook.currentVersion !== null && hook.currentVersion !== execution.hookVersion && `（いまの版は${hook.currentVersion}）`}・連鎖の深さ{execution.depth}
        </span>
      </div>
      {refused !== null && (
        <div data-testid="refused">
          <Notice tone="bad">{refused}</Notice>
        </div>
      )}
      <Reason page={page} />
      {retry !== null && <RetryForm retry={retry} targets={targets} />}
      {execution.judgment && <Judgment judgment={execution.judgment} />}
      <Sent page={page} />
      <Received page={page} />
      <Run page={page} />
      <Causes page={page} />
      <Times page={page} now={now} />
    </div>
  )
}

const MISSING = (
  <div data-testid="missing">
    <h2>実行が無い</h2>
    <p class="empty">そのidの実行は無い</p>
    <p>
      <a href="/executions">実行の一覧へ</a>
    </p>
  </div>
)

async function show(c: Context, status: 200 | 400 | 409 | 413, refused: string | null): Promise<Response> {
  const { exec, deps, now } = screenOf(c)
  const page = await readExecutionPage(exec, c.req.param("id") ?? "")
  if (page === null) return renderScreen(c, { title: "実行が無い", screen: "executions", status: 404 }, MISSING)
  return renderScreen(c, { title: page.hook.name ?? "実行", screen: "executions", status }, <Body page={page} targets={deps.targets} refused={refused} now={now} />)
}

export const GET = defineHandler((c) => show(c, 200, null))

export const POST = defineHandler(async (c) => {
  const read = await readForm(c)
  if (!read.ok) return show(c, read.status, read.status === 413 ? "送った内容が大きすぎる" : "フォームの形が違う")
  if (read.form.get("do") !== "retry") return show(c, 400, "知らない操作")
  const { exec, deps, shown, displayRepo } = screenOf(c)
  const id = c.req.param("id") ?? ""
  const reply = await resendExecution(exec, deps, { boundaries: shown, displayRepo }, id)
  if (reply.status === 200) return seeOther(c, pathTo.execution(id))
  return show(c, 409, String(reply.body.error))
})
