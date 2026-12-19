// Hook の3画面が使う読み取りと部品（docs/design/phase-6-dashboard.md の8章）
import type { FC } from "hono/jsx"
import { readExecutions, readHook, readHooks, countCancellable, type ExecutionSummary, type HookVersion } from "../../core/hooks/store"
import { splitJudge } from "../../core/hooks/conditions"
import type { TryJudgment, TryResult } from "../../core/hooks/try"
import type { Hook, HookDefinition, HookDeps, Targets } from "../../core/hooks/types"
import { awaitingJudgment, readHookCalls, testCallsLeft, type TestCallsLeft, type TestLimit } from "../../core/judgment"
import type { Executor, Statement, StatementResult } from "../../core/types"
import type { Problem } from "../hook-api"
import { readAi, type AiEnv, type AiView } from "./ai"
import { stopWord } from "./ai-status"
import { pathTo } from "./nav"
import { Outside, RequestTable, Time, Title, visibleText } from "./parts"
import { conditionAt, type Difference, type Part, type ReadingLine } from "./reading"
import { errorWord, executionTone, executionWord, heldPending, isHeld, isJudging, isUnbuilt, unbuiltPending, type Tone } from "./words"

/** 前の結果を待たずに呼んだ batch を、D1 への1回の batch にまとめる。1画面の batch の数を抑える（11.1） */
type Queued = { statements: Statement[]; resolve: (results: StatementResult[]) => void; reject: (error: unknown) => void }

export function together(exec: Executor): Executor {
  let queued: Queued[] | null = null
  return {
    batch: (statements) =>
      new Promise((resolve, reject) => {
        if (queued === null) {
          const group: Queued[] = []
          queued = group
          queueMicrotask(() => {
            queued = null
            exec.batch(group.flatMap((g) => g.statements)).then((results) => {
              let at = 0
              for (const g of group) {
                g.resolve(results.slice(at, at + g.statements.length))
                at += g.statements.length
              }
            }, (error: unknown) => group.forEach((g) => g.reject(error)))
          })
        }
        queued.push({ statements, resolve, reject })
      }),
  }
}

// 付録AのA-6。NOT INDEXED の理由は11.3
const RECENT_COUNTS = `SELECT hook_id AS hookId, count(*) AS runs, sum(status = 'failed') AS failed
FROM executions NOT INDEXED WHERE rowid > (SELECT max(rowid) FROM executions) - 1000 GROUP BY hook_id`

// 付録AのA-2
const PROPOSALS = `SELECT h.id, v.version, json_extract(v.definition, '$.name') AS name, v.created_by AS createdBy, v.created_at AS createdAt
FROM hooks h JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version
WHERE h.enabled = 0 AND v.created_by LIKE 'mcp:%' AND v.created_at >= h.active_since
ORDER BY v.created_at DESC LIMIT 20`

export type HookRow = { hook: Hook; runs: number; failed: number }
export type Proposal = { id: string; version: number; name: string; createdBy: string; createdAt: number }

const autoStopped = (hook: Hook) => !hook.enabled && hook.stoppedReason !== null

/** 自動で止まったものを先に、ほかは作った順 */
export async function readHookList(exec: Executor): Promise<{ hooks: HookRow[]; proposals: Proposal[] }> {
  const x = together(exec)
  const [{ hooks }, [counts, proposals]] = await Promise.all([
    readHooks(x),
    x.batch([
      { sql: RECENT_COUNTS, params: [] },
      { sql: PROPOSALS, params: [] },
    ]),
  ])
  const byHook = new Map((counts.rows as { hookId: string; runs: number; failed: number }[]).map((row) => [row.hookId, row]))
  const rows = hooks.map((hook) => ({ hook, runs: byHook.get(hook.id)?.runs ?? 0, failed: byHook.get(hook.id)?.failed ?? 0 }))
  return { hooks: [...rows.filter((row) => autoStopped(row.hook)), ...rows.filter((row) => !autoStopped(row.hook))], proposals: proposals.rows as Proposal[] }
}

export const COPIES_MAX = 200
export const EVENT_TYPES_MAX = 100

export type Choices = {
  copies: { id: string; name: string }[]
  types: { type: string; n: number }[]
  copied: HookDefinition | null
  event: { id: number; type: string; resourceId: string | null } | null
}

// 統計の無い D1 では、JOIN だと版の表を外側にして全部読む計画になった。版は保存のたびに増えるので、CROSS JOIN で hooks を外側に決める
const CURRENT_VERSION = "FROM hooks h CROSS JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version"

/** /hooks/new の select の中身。copy と eventId は、選ばれていれば読む */
export function choicesStatements(input: { copy: string | null; eventId: number | null }): Statement[] {
  return [
    { sql: `SELECT h.id, json_extract(v.definition, '$.name') AS name ${CURRENT_VERSION} ORDER BY h.created_at, h.id LIMIT ${COPIES_MAX}`, params: [] },
    {
      sql: `SELECT type, count(*) AS n FROM observation_events WHERE id > (SELECT max(id) FROM observation_events) - 1000 GROUP BY type ORDER BY n DESC, type LIMIT ${EVENT_TYPES_MAX}`,
      params: [],
    },
    { sql: `SELECT v.definition ${CURRENT_VERSION} WHERE h.id = ?`, params: [input.copy] },
    { sql: "SELECT id, type, resource_id AS resourceId FROM observation_events WHERE id = ?", params: [input.eventId] },
  ]
}

export async function readChoices(exec: Executor, input: { copy: string | null; eventId: number | null }): Promise<Choices> {
  const [copies, types, copied, event] = await exec.batch(choicesStatements(input))
  const definition = copied.rows[0]?.definition as string | undefined
  return {
    copies: copies.rows as Choices["copies"],
    types: types.rows as Choices["types"],
    copied: definition === undefined ? null : (JSON.parse(definition) as HookDefinition),
    event: (event.rows[0] as Choices["event"] | undefined) ?? null,
  }
}

export const RECENT_SHOWN = 10

const HOOK_STATUSES = `SELECT status, CASE WHEN status = 'waiting' AND approval = 'pending' THEN 'pending' END AS approval, ${awaitingJudgment()} AS judging, ${heldPending()} AS held, ${unbuiltPending()} AS unbuilt, count(*) AS n FROM executions
WHERE rowid IN (SELECT rowid FROM executions WHERE hook_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1000) GROUP BY 1, 2, 3, 4, 5`

export type HookPage = {
  hook: Hook
  versions: HookVersion[]
  executions: ExecutionSummary[]
  statuses: (Pick<ExecutionSummary, "status" | "approval"> & { judging: boolean; held: boolean; unbuilt: boolean; n: number })[]
  cancellable: number
}

/** 無い Hook は null */
export async function readHookPage(exec: Executor, id: string, now: number): Promise<HookPage | null> {
  const [found, executions, [statuses, cancellable]] = await Promise.all([
    readHook(exec, id),
    readExecutions(exec, { hookId: id, limit: RECENT_SHOWN }),
    exec.batch([{ sql: HOOK_STATUSES, params: [id] }, countCancellable(id, now)]),
  ])
  if (!found) return null
  const counted = statuses.rows as (Pick<ExecutionSummary, "status" | "approval"> & { judging: number; held: number; unbuilt: number; n: number })[]
  return { ...found, executions, statuses: counted.map((row) => ({ ...row, judging: row.judging === 1, held: row.held === 1, unbuilt: row.unbuilt === 1 })), cancellable: cancellable.rows[0].n as number }
}

/** 1件の画面の「AIの判定も試す」（8.4）。全体の状態は /settings と同じ readAi で読み、回数は judgeOnce が断る条件と同じ testCallsLeft で数える */
export type Trial = { ai: AiView; left: TestCallsLeft }

/** 設定の ai か鍵が無ければ、D1 を読まずに null */
export async function readTrial(exec: Executor, env: AiEnv, deps: HookDeps, hookId: string, now: number): Promise<Trial | null> {
  if (!deps.judge) return null
  const [ai, hookCalls] = await Promise.all([readAi(exec, env, now), readHookCalls(exec, hookId, now)])
  return ai && { ai, left: testCallsLeft(ai.limits, { ...ai.usage, hookCalls }) }
}

const LIMIT_WORDS: Record<TestLimit, (limit: number) => string> = {
  testCallsPerDay: (n) => `試しの上限（直近24時間に${n}回）に達した`,
  callsPerDay: (n) => `AIの判定の上限（直近24時間に${n}回）に達した`,
  callsPerHookPerDay: (n) => `このHookの上限（直近24時間に${n}回）に達した`,
}

/** チェックを押せない理由。押せるなら null。額は readAi と同じく、次の1回の最悪の額を足して比べる */
export function trialRefusal({ ai, left }: Trial): { key: string; text: string; until?: number } | null {
  if (ai.state === "no-key") return { key: "no-key", text: "AI_API_KEYの形が違うので、AIを呼ばない。bunx void secret put AI_API_KEY で入れ直す" }
  if (ai.state === "stopped") return { key: "stopped", text: `AIの判定を止めている（${stopWord(ai.usage.stopped?.reason)}）。設定のaiか鍵を直すと戻る` }
  if (ai.state === "paused" && ai.usage.pausedUntil !== null) return { key: "paused", text: "AIの相手が混んでいるので、次の時刻まで呼ばない:", until: ai.usage.pausedUntil }
  if (left.left === 0) return { key: left.by, text: LIMIT_WORDS[left.by](ai.limits[left.by]) }
  if (ai.state === "limited") return { key: "usdPerDay", text: `AIの判定の額の上限（直近24時間に$${ai.limits.usdPerDay}）に達した` }
  return null
}

/** いまの版を AI が作り、人がまだ有効にしていない（付録AのA-2と同じ条件） */
export const proposedByAi = (hook: Hook, current: HookVersion | undefined): boolean =>
  current !== undefined && (current.createdBy?.startsWith("mcp:") ?? false) && current.createdAt >= hook.activeSince

export type HookState = { key: "enabled" | "paused" | "stopped" | "auto-stopped"; word: string; tone?: Tone; until?: number }

export function hookState(hook: Hook, now: number): HookState {
  if (hook.enabled && hook.pausedUntil !== null && hook.pausedUntil > now) return { key: "paused", word: "429で待っている", until: hook.pausedUntil }
  if (hook.enabled) return { key: "enabled", word: "動いている", tone: "good" }
  if (hook.stoppedReason === "consecutive_failures") return { key: "auto-stopped", word: `止まっている（${hook.consecutiveFailures}回続けて失敗）`, tone: "bad" }
  if (hook.stoppedReason === "consecutive_run_failures") return { key: "auto-stopped", word: `止まっている（頼んだ仕事が${hook.consecutiveFailures}回続けて失敗）`, tone: "bad" }
  if (hook.stoppedReason === "hourly_limit") return { key: "auto-stopped", word: "止まっている（1時間の上限）", tone: "bad" }
  if (hook.stoppedReason !== null) return { key: "auto-stopped", word: `止まっている（${hook.stoppedReason}）`, tone: "bad" }
  return { key: "stopped", word: "止まっている" }
}

export const State: FC<{ state: HookState }> = ({ state }) => (
  <span class="status" data-testid="hook-state" data-state={state.key} data-tone={state.tone}>
    {state.word}
    {state.until !== undefined && (
      <>
        （<Time at={state.until} />まで）
      </>
    )}
  </span>
)

export const triggerText = ({ trigger }: HookDefinition): string =>
  "schedule" in trigger ? `${trigger.schedule.cron}（${trigger.schedule.timezone}）` : [trigger.event].flat().join("、") + (trigger.delayMinutes === undefined ? "" : `（${trigger.delayMinutes}分後）`)

export const hostOf = (targets: Targets, target: string): string | null => (Object.hasOwn(targets, target) ? (URL.parse(targets[target].origin)?.host ?? null) : null)

/** 打った定義を読む。読めないときは、位置を行と文字で返す。JSON.parse の例外の文は実行環境で形が違い、Bun では位置が入らない */
export function readTyped(text: string): { ok: true; value: unknown } | { ok: false; problem: Problem } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    const at = jsonErrorAt(text)
    const before = text.slice(0, at)
    const line = before.split("\n").length
    const column = at - before.lastIndexOf("\n")
    return { ok: false, problem: { path: "", message: at >= text.length ? `JSONとして読めない。${line}行目の${column}文字目で終わっている` : `JSONとして読めない。${line}行目の${column}文字目` } }
  }
}

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y
const HEX4 = /[0-9a-fA-F]{4}/y

/** RFC 8259 の JSON で、最初に読めなくなる位置。読めれば text の長さ */
export function jsonErrorAt(text: string): number {
  let i = 0
  const stop = (): never => {
    throw new RangeError("stop")
  }
  const space = () => {
    while (i < text.length && " \t\n\r".includes(text[i])) i += 1
  }
  const expect = (char: string) => (text[i] === char ? (i += 1) : stop())
  const string = () => {
    expect('"')
    while (i < text.length) {
      const char = text[i]
      if (char === '"') return void (i += 1)
      if (char < " ") stop()
      if (char !== "\\") {
        i += 1
        continue
      }
      i += 1
      if (text[i] === "u") {
        HEX4.lastIndex = i + 1
        if (!HEX4.test(text)) stop()
        i += 5
      } else if (text[i] !== undefined && '"\\/bfnrt'.includes(text[i])) i += 1
      else stop()
    }
    stop()
  }
  const value = (): void => {
    space()
    const char = text[i]
    if (char === "{" || char === "[") {
      const close = char === "{" ? "}" : "]"
      i += 1
      space()
      if (text[i] === close) return void (i += 1)
      for (;;) {
        if (close === "}") {
          space()
          string()
          space()
          expect(":")
        }
        value()
        space()
        if (text[i] === close) return void (i += 1)
        expect(",")
      }
    }
    if (char === '"') return string()
    for (const word of ["true", "false", "null"]) if (text.startsWith(word, i)) return void (i += word.length)
    NUMBER.lastIndex = i
    if (!NUMBER.test(text)) stop()
    i = NUMBER.lastIndex
  }
  try {
    value()
    space()
    if (i < text.length) stop()
  } catch {
    return i
  }
  return text.length
}

const escaped = (char: string) => Array.from({ length: char.length }, (_, i) => `\\u${char.charCodeAt(i).toString(16).toUpperCase().padStart(4, "0")}`).join("")

/** 定義の欄に出す文字。7.3の文字は JSON の \\u202E の形にする。見える形になり、JSON の文字列の中なら送り直しても同じ値になる */
export const editable = (text: string): string => Array.from(text, (char) => (visibleText(char) === char ? char : escaped(char))).join("")

/** 定義の欄に入れる文字 */
export const definitionText = (definition: HookDefinition): string => JSON.stringify(definition, null, 2)

/** API の誤りの path は、本文の definition から始まる。画面の欄は definition の中身なので、頭を外す */
export const typedProblems = (problems: Problem[]): Problem[] =>
  problems.map(({ path, message }) => ({ path: path === "definition" ? "" : path.startsWith("definition.") ? path.slice("definition.".length) : path, message }))

const PartView: FC<{ part: Part }> = ({ part }) =>
  typeof part === "string" ? (
    <>{part}</>
  ) : "code" in part ? (
    <code>{visibleText(part.code)}</code>
  ) : (
    <>
      「<Title text={part.quoted} />」
    </>
  )

export const Parts: FC<{ parts: Part[] }> = ({ parts }) => (
  <>
    {parts.map((part) => (
      <PartView part={part} />
    ))}
  </>
)

export const Reading: FC<{ lines: ReadingLine[] }> = ({ lines }) => (
  <table class="kv" data-testid="reading">
    <tbody>
      {lines.map(({ key, label, parts }) => (
        <tr data-key={key}>
          <th scope="row">{label}</th>
          <td>
            <Parts parts={parts} />
          </td>
        </tr>
      ))}
    </tbody>
  </table>
)

const valueText = (value: unknown) => (value === undefined ? null : typeof value === "string" ? value : JSON.stringify(value))

const DiffValue: FC<{ value: unknown }> = ({ value }) => {
  const text = valueText(value)
  return text === null ? <span class="absent">無い</span> : <bdi class="value">{visibleText(text)}</bdi>
}

export const Differences: FC<{ items: Difference[] }> = ({ items }) => (
  <table class="kv" data-testid="differences">
    <tbody>
      {items.map(({ path, before, after }) => (
        <tr data-path={path}>
          <th scope="row">
            <code>{visibleText(path === "" ? "（全体）" : path)}</code>
          </th>
          <td>
            <div class="row-meta">前の版</div>
            <DiffValue value={before} />
            <div class="row-meta">いまの版</div>
            <DiffValue value={after} />
          </td>
        </tr>
      ))}
    </tbody>
  </table>
)

const Matched: FC<{ matched: boolean | null }> = ({ matched }) => (
  <span class="status" data-tone={matched ? "good" : undefined}>
    {matched === null ? "AIに聞いていない" : matched ? "合う" : "合わない"}
  </span>
)

export const hasJudge = (definition: HookDefinition): boolean => splitJudge(definition.conditions).judge !== null

const JUDGED: Record<Extract<TryJudgment, { state: "judged" }>["outcome"], string> = {
  yes: "AIは当てはまると答えた",
  no: "AIは当てはまらないと答えた",
  refused: "AIが判定を断った",
  malformed: "AIの答えの形が違った",
  failed: "AIの呼び出しが失敗した",
}

const judgmentKey = (judgment: TryJudgment) => (judgment.state === "judged" ? judgment.outcome : judgment.state)

/** reason は、外の人が書いた値から AI が書いた文。error は Judge か上限の文で、Hook を書いた人の path を含みうる */
const JudgmentLine: FC<{ judgment: TryJudgment }> = ({ judgment }) => (
  <div data-testid="try-judgment" data-judgment={judgmentKey(judgment)}>
    {judgment.state === "unjudged" ? (
      <p class="note">AIの判定は試していない。決まった条件が当たれば、AIが当てはまると答えたときに送る</p>
    ) : judgment.state === "judged" ? (
      <>
        <p class="note">
          <span class="status" data-tone={judgment.outcome === "yes" ? "good" : "bad"}>
            {JUDGED[judgment.outcome]}
          </span>
          （費用 ${judgment.costUsd.toFixed(6)}）
          {judgment.error !== null && (
            <>
              。<Title text={judgment.error} />
            </>
          )}
        </p>
        {judgment.reason !== null && <Outside value={judgment.reason} label="AIの理由。外から来た値をもとにAIが書いた" />}
      </>
    ) : (
      <p class="note">
        <span class="status" data-tone="bad">
          AIを呼ばなかった
        </span>{" "}
        <Title text={judgment.error} />
      </p>
    )}
  </div>
)

const sendWord = (result: TryResult, sends: boolean) => (sends ? (result.needsApproval ? "承認待ちになる" : "送る") : result.request !== null && result.judgment?.state === "unjudged" ? "AIが当てはまると答えたら送る" : "送らない")

const EventName: FC<{ id: number }> = ({ id }) => (id === 0 ? <>いまの時刻（時刻のHookは、試すときに仮のEventを1つ作る）</> : <a href={pathTo.event(id)}>Event {id}</a>)


/** 直近の Event に当てた結果。Event ごとに、条件の当たり外れ、送るか、組み立てた要求。判定の条件のある Hook では、request は AI が true と答えたときに送る形なので、送るかは判定の結果で決める */
export const TryResults: FC<{ results: TryResult[]; definition: HookDefinition; empty: string }> = ({ results, definition, empty }) =>
  results.length === 0 ? (
    <p class="note" data-testid="try-empty">
      {empty}
    </p>
  ) : (
    <div data-testid="try-results">
      {results.map((result) => {
        const { judgment } = result
        const sends = result.request !== null && (judgment === undefined || (judgment.state === "judged" && judgment.outcome === "yes"))
        const judgedGroup = judgment?.state === "judged" ? -1 : definition.conditions.findIndex((group) => !("any" in group) && group.judge !== undefined)
        return (
          <section data-testid="try-result" data-event-id={result.eventId} data-sends={sends ? "true" : "false"} data-judgment={judgment && judgmentKey(judgment)}>
            <h3>
              <EventName id={result.eventId} />{" "}
              <span class="status" data-tone={sends ? "good" : undefined}>
                {sendWord(result, sends)}
              </span>
            </h3>
            {result.evaluation.groups.length > 0 && (
              <ul class="note">
                {result.evaluation.groups.flatMap((group, g) =>
                  group.conditions.map(({ matched }, k) => (
                    <li data-matched={g === judgedGroup ? "unjudged" : matched ? "true" : "false"}>
                      <Matched matched={g === judgedGroup ? null : matched} /> {group.conditions.length > 1 && "（どれか1つ）"}
                      <Parts parts={conditionAt(definition, g, k)} />
                    </li>
                  )),
                )}
              </ul>
            )}
            {judgment && <JudgmentLine judgment={judgment} />}
            {result.error !== null && (
              <p class="note" data-testid="try-error">
                <Title text={result.error} />
              </p>
            )}
            {result.request !== null && <RequestTable request={result.request} />}
          </section>
        )
      })}
    </div>
  )

export const RecentExecutions: FC<{ executions: ExecutionSummary[] }> = ({ executions }) => (
  <table class="cards" data-testid="executions">
    <thead>
      <tr>
        <th>作った時刻</th>
        <th>状態</th>
        <th class="num">HTTP</th>
        <th>理由</th>
      </tr>
    </thead>
    <tbody>
      {executions.map((execution) => (
        <tr data-id={execution.id} data-status={execution.status} data-judging={isJudging(execution) ? "true" : undefined} data-held={isHeld(execution) ? "true" : undefined} data-unbuilt={isUnbuilt(execution) ? "true" : undefined}>
          <td class="main-cell">
            <a href={pathTo.execution(execution.id)}>
              <Time at={execution.createdAt} />
            </a>
          </td>
          <td>
            <span class="status" data-tone={executionTone(execution.status)}>
              {executionWord(execution)}
            </span>
          </td>
          <td class="num">{execution.responseStatus ?? ""}</td>
          <td>{execution.errorCode === null ? "" : errorWord(execution.errorCode)}</td>
        </tr>
      ))}
    </tbody>
  </table>
)

export type Checked = { definition: HookDefinition; lines: ReadingLine[]; results: TryResult[] }

/** 「確かめる」の結果。読み下しと、直近の Event に当てた結果 */
export const CheckPanel: FC<{ checked: Checked }> = ({ checked }) => (
  <div data-testid="checked">
    <h3>読み下し</h3>
    <Reading lines={checked.lines} />
    <h3>直近のEventに当てた結果</h3>
    <p class="note">直近1,000件のEventのうち、きっかけに合う新しい20件に当てた。保存せず、送っていない</p>
    <TryResults results={checked.results} definition={checked.definition} empty="きっかけに合うEventが直近1,000件の中に無い。trigger.eventの綴りか、Eventが届いているかを見る" />
  </div>
)

export const DefinitionField: FC<{ text: string; form?: string }> = ({ text, form }) => (
  <>
    <label class="field" for="definition">
      定義（JSON）
    </label>
    <textarea class="json" id="definition" name="definition" form={form} spellcheck={false} data-testid="definition">
      {editable(text)}
    </textarea>
  </>
)
