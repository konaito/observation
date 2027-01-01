// /api/hooks と /api/executions の中身。routes/ のファイルは、ここの関数を呼ぶだけにする（test/hook-api.test.ts で確かめる）
import type { Context } from "hono"
import type { Boundaries } from "../core/boundary"
import { exposeCause } from "../core/cause"
import { d1Executor } from "../core/d1"
import { parseDefinition } from "../core/hooks/definition"
import { splitJudge } from "../core/hooks/conditions"
import { createHook, deleteHook, readExecution, readExecutions, readHook, readHooks, retryExecution, runHook, updateHook, type ExecutionJudgment, type ExecutionSummary, type Refusal } from "../core/hooks/store"
import { tryHook } from "../core/hooks/try"
import type { ExecutionStatus, Hook, HookDefinition, HookDeps, RunState } from "../core/hooks/types"
import type { Executor } from "../core/types"
import { readers } from "../sources/registry"
import type { Caller } from "./access"
import { hookDeps, type HookEnv } from "./hook-env"
import { repoNames, type RepoNames } from "./repos"

export type Reply = { status: 200 | 201 | 400 | 403 | 404 | 409; body: Record<string, unknown> }
export type Problem = { path: string; message: string }
type Fields = Record<string, unknown>

/** 保存前の定義を確かめるときの hook.id。h_ と12文字の id の形に当たらない */
export const UNSAVED_HOOK = "h_unsaved"
const LIMIT_DEFAULT = 50
const LIMIT_MAX = 200
const STATUSES: readonly ExecutionStatus[] = ["waiting", "pending", "sending", "sent", "failed", "skipped", "cancelled", "expired"]
const RUN_STATES: readonly RunState[] = ["queued", "running", "needs_input", "succeeded", "failed", "cancelled", "unknown"]

export const ok = (body: Fields, status: 200 | 201 = 200): Reply => ({ status, body })
export const invalid = (details: Problem[]): Reply => ({ status: 400, body: { error: "要求に誤りがある", details } })
const refused = ({ status, error }: Refusal): Reply => ({ status, body: { error } })
const missing = (what: string): Reply => ({ status: 404, body: { error: `その id の${what}は無い` } })
// MCP でつないだ外の AI は、止めた Hook を作って変えるところまで。有効にするのは人とトークンである（docs/design/phase-5-ai.md の9.4）
const AGENT_CANNOT_ENABLE: Reply = { status: 403, body: { error: "MCP の呼び手は Hook を有効にできない。有効にするのは人である" } }

export const iso = (ms: number) => new Date(ms).toISOString()
export const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms))

const hookView = (hook: Hook) => ({
  ...hook,
  activeSince: iso(hook.activeSince),
  nextRunAt: isoOrNull(hook.nextRunAt),
  pausedUntil: isoOrNull(hook.pausedUntil),
  stoppedAt: isoOrNull(hook.stoppedAt),
})

/** 実行を返すときの、出してよい値の決まりと、改名した repo の読み替え */
export type Shown = { boundaries: Boundaries; displayRepo: RepoNames["displayRepo"] }

function shownResource(resource: ExecutionSummary["resource"], { boundaries, displayRepo }: Shown) {
  if (resource === null) return null
  const { id, title, url, repo } = exposeCause(resource, boundaries)
  return { id, title, url, repo: repo && displayRepo(repo) }
}

const executionView = <T extends ExecutionSummary>(execution: T, shown: Shown) => ({
  ...execution,
  resource: shownResource(execution.resource, shown),
  retryAt: isoOrNull(execution.retryAt),
  dueAt: iso(execution.dueAt),
  expiresAt: iso(execution.expiresAt),
  createdAt: iso(execution.createdAt),
  updatedAt: iso(execution.updatedAt),
  startedAt: isoOrNull(execution.startedAt),
  finishedAt: isoOrNull(execution.finishedAt),
  nextCheckAt: isoOrNull(execution.nextCheckAt),
  runFinishedAt: isoOrNull(execution.runFinishedAt),
})

const judgmentView = ({ costNusd, decidedAt, ...judgment }: ExecutionJudgment) => ({ ...judgment, costUsd: costNusd === null ? null : costNusd / 1e9, decidedAt: isoOrNull(decidedAt) })

// AI の理由と、AI に送った本文は、外の人が書いた文から作られる（docs/design/phase-5-ai.md の4.2）
const JUDGMENT_UNTRUSTED = ["judgment.reason", "judgment.input.data"]

const fullExecutionView = <T extends ExecutionSummary & { request: string | null; judgment?: ExecutionJudgment }>({ judgment, ...execution }: T, shown: Shown) => ({
  ...executionView(execution, shown),
  request: execution.request === null ? null : JSON.parse(execution.request),
  ...(judgment && { judgment: judgmentView(judgment), untrusted: JUDGMENT_UNTRUSTED }),
})

export const isPositive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1

export type Check = (value: unknown) => string | null
export const optional = (check: Check): Check => (value) => (value === undefined ? null : check(value))
const flag: Check = (value) => (typeof value === "boolean" ? null : "true か false にする")
const positive: Check = (value) => (isPositive(value) ? null : "1以上の整数にする")
const anything: Check = () => null

// 知らないキーを黙って無視すると、enable と書き間違えた要求が、止めたつもりのまま 200 になる
export function problemsIn(body: unknown, checks: Record<string, Check>): Problem[] {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return [{ path: "", message: "オブジェクトにする" }]
  const unknown = Object.keys(body).filter((key) => !Object.hasOwn(checks, key))
  return [
    ...unknown.map((path) => ({ path, message: "知らないキー" })),
    ...Object.entries(checks).flatMap(([path, check]) => {
      const message = check((body as Fields)[path])
      return message === null ? [] : [{ path, message }]
    }),
  ]
}

export const JUDGE_UNCONFIGURED = "AI の判定は、設定の ai と secret の AI_API_KEY の両方がそろうまで使えない"

function definitionIn(input: unknown, deps: HookDeps): { definition?: HookDefinition; problems: Problem[] } {
  const parsed = parseDefinition(input, deps.targets, deps.notify)
  if (parsed.ok) {
    const at = parsed.value.conditions.findIndex((group) => splitJudge([group]).judge !== null)
    if (at >= 0 && !deps.judge) return { problems: [{ path: `definition.conditions.${at}.judge`, message: JUDGE_UNCONFIGURED }] }
    return { definition: parsed.value, problems: [] }
  }
  return { problems: parsed.errors.map(({ path, message }) => ({ path: path === "" ? "definition" : `definition.${path}`, message })) }
}

export async function listHooks(exec: Executor): Promise<Reply> {
  const { hooks, jobs } = await readHooks(exec)
  const tick = jobs.find((job) => job.name === "tick")
  return ok({
    hooks: hooks.map(hookView),
    tick: tick ? { lastRunAt: iso(tick.updatedAt), lastCompletedAt: isoOrNull(tick.lastSuccessAt), lastError: tick.lastError } : null,
    polls: jobs
      .filter((job) => job !== tick)
      .map((job) => ({ name: job.name.slice("poll:".length), nextAt: isoOrNull(job.nextAt), failures: job.failures, lastError: job.lastError, updatedAt: iso(job.updatedAt) })),
  })
}

export async function addHook(exec: Executor, deps: HookDeps, caller: Caller, body: unknown): Promise<Reply> {
  const shape = problemsIn(body, { definition: anything, enabled: optional(flag) })
  const { definition, problems } = definitionIn((body as Fields | null)?.definition, deps)
  if (!definition || shape.length > 0) return invalid([...shape, ...problems])
  if (caller.kind === "agent" && (body as { enabled?: boolean }).enabled === true) return AGENT_CANNOT_ENABLE
  const created = await createHook(exec, { definition, enabled: (body as { enabled?: boolean }).enabled ?? false, createdBy: caller.id }, deps.now())
  return created.ok ? ok({ hook: hookView(created.hook) }, 201) : refused(created)
}

export async function showHook(exec: Executor, id: string): Promise<Reply> {
  const found = await readHook(exec, id)
  if (!found) return missing(" Hook ")
  return ok({ hook: hookView(found.hook), versions: found.versions.map(({ hookId, ...v }) => ({ ...v, createdAt: iso(v.createdAt) })) })
}

export async function changeHook(exec: Executor, deps: HookDeps, caller: Caller, id: string, body: unknown): Promise<Reply> {
  const problems = problemsIn(body, { version: positive, definition: anything, enabled: optional(flag) })
  const input = body as { version: number; definition?: unknown; enabled?: boolean } | null
  if (problems.length === 0 && input?.definition === undefined && input?.enabled === undefined) problems.push({ path: "", message: "definition か enabled を書く" })
  const given = input?.definition === undefined ? { problems: [] } : definitionIn(input.definition, deps)
  if (!input || problems.length > 0 || given.problems.length > 0) return invalid([...problems, ...given.problems])
  if (caller.kind === "agent" && input.enabled === true) return AGENT_CANNOT_ENABLE
  const updated = await updateHook(exec, id, { version: input.version, definition: given.definition, enabled: input.enabled, createdBy: caller.id, lockedApproval: caller.kind !== "person", onlyStopped: caller.kind === "agent" && given.definition !== undefined }, deps.now())
  return updated.ok ? ok({ hook: hookView(updated.hook), cancelled: updated.cancelled }) : refused(updated)
}

export async function removeHook(exec: Executor, id: string, now: number): Promise<Reply> {
  return (await deleteHook(exec, id, now)) ? ok({ ok: true }) : missing(" Hook ")
}

/** judge が true なら、決まった条件の当たった最初の1件で AI を呼ぶ。台帳に書き、上限に数える */
export async function testHook(exec: Executor, deps: HookDeps, id: string, body: unknown): Promise<Reply> {
  const problems = problemsIn(body, { eventId: optional(positive), judge: optional(flag) })
  if (problems.length > 0) return invalid(problems)
  const found = await readHook(exec, id)
  if (!found) return missing(" Hook ")
  const { eventId, judge } = body as { eventId?: number; judge?: boolean }
  const results = await tryHook(exec, deps, found.hook, eventId ?? null, { judge })
  return eventId !== undefined && results.length === 0 ? missing(" Event ") : ok({ results })
}

/** 保存していない定義を検査し、直近の Event に当てる。D1 に書かず、外へ送らない。hookId は、保存した Hook の画面から確かめるときの id */
export async function checkDefinition(exec: Executor, deps: HookDeps, body: unknown, hookId: string | null = null): Promise<Reply> {
  const shape = problemsIn(body, { definition: anything })
  const { definition, problems } = definitionIn((body as Fields | null)?.definition, deps)
  if (!definition || shape.length > 0) return invalid([...shape, ...problems])
  return ok({ definition, results: await tryHook(exec, deps, { id: hookId ?? UNSAVED_HOOK, definition }, null) })
}

export async function startHook(exec: Executor, deps: HookDeps, shown: Shown, id: string, body: unknown): Promise<Reply> {
  const problems = problemsIn(body, { eventId: positive })
  if (problems.length > 0) return invalid(problems)
  const started = await runHook(exec, deps, id, (body as { eventId: number }).eventId)
  return started.ok ? ok({ execution: fullExecutionView(started.execution, shown) }, 201) : refused(started)
}

export async function listExecutions(exec: Executor, shown: Shown, query: { hook?: string; status?: string; runState?: string; limit?: string }): Promise<Reply> {
  const problems: Problem[] = []
  const limit = query.limit === undefined ? LIMIT_DEFAULT : Number(query.limit)
  if (!isPositive(limit) || limit > LIMIT_MAX) problems.push({ path: "limit", message: `1 から ${LIMIT_MAX} の整数にする` })
  const status = STATUSES.find((s) => s === query.status)
  if (query.status !== undefined && !status) problems.push({ path: "status", message: `${STATUSES.join("、")} のどれかにする` })
  const runState = RUN_STATES.find((s) => s === query.runState)
  if (query.runState !== undefined && !runState) problems.push({ path: "runState", message: `${RUN_STATES.join("、")} のどれかにする` })
  if (problems.length > 0) return invalid(problems)
  return ok({ executions: (await readExecutions(exec, { hookId: query.hook, status, runState, limit })).map((execution) => executionView(execution, shown)) })
}

export async function showExecution(exec: Executor, shown: Shown, id: string): Promise<Reply> {
  const execution = await readExecution(exec, id)
  return execution ? ok({ execution: fullExecutionView(execution, shown) }) : missing("実行")
}

export async function resendExecution(exec: Executor, deps: HookDeps, shown: Shown, id: string): Promise<Reply> {
  const retried = await retryExecution(exec, id, deps.now(), deps.targets)
  return retried.ok ? ok({ execution: fullExecutionView(retried.execution, shown) }) : refused(retried)
}

/** 本文の無い要求は {} と読む。応答に秘密の値が混ざらないよう、HOOK_SECRETS は渡さない */
export async function respond(c: Context, run: (call: { exec: Executor; deps: HookDeps; shown: Shown; caller: Caller; id: string; body: unknown }) => Promise<Reply>): Promise<Response> {
  const env = c.env as HookEnv
  const text = await c.req.text()
  let body: unknown
  try {
    body = text.trim() === "" ? {} : JSON.parse(text)
  } catch {
    return c.json({ error: "本文が JSON でない" }, 400)
  }
  const deps = hookDeps({ ...env, HOOK_SECRETS: undefined }, readers)
  const reply = await run({ exec: d1Executor(env.DB), deps, shown: { boundaries: deps.boundaries, displayRepo: repoNames(env.REPO_ALIASES).displayRepo }, caller: c.get("caller"), id: c.req.param("id") ?? "", body })
  return c.json(reply.body, reply.status)
}
