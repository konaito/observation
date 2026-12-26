// action_requests 表の読み書き。呼び方の決まりは src/server/action.ts にある。
import { actionRequests } from "@schema"
import { and, db, desc, eq } from "void/db"
import { d1Executor } from "../core/d1"
import { actionVars } from "./action-env"
import { ACTIVE_RUN_STATES, callAction, configOf, decide, labelOf, parseSenders, readRun, actionBranchOf, type CallResult, type RunInfo } from "./action"
import { withHookResults, type HookNote } from "./action-hook"

/** 変数と secret の名前は src/server/action-env.ts にあり、actionVars で読む */
export type ActionEnv = object

export type ActionRow = typeof actionRequests.$inferSelect & { hook?: HookNote }

// 1画面で読み直す run の数の上限
const REFRESH_MAX = 5

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function runColumns(run: RunInfo | null) {
  if (!run) return {}
  return {
    runId: run.id,
    runState: run.state,
    branch: run.branch,
    threadUrl: run.threadUrl,
    ...(run.prNumber !== null && { prNumber: run.prNumber }),
    ...(run.prUrl !== null && { prUrl: run.prUrl }),
  }
}

// 新しく積んだ delivery を見て、ACTION_LABEL のラベルなら行を書き、action を呼ぶ仕事を関数で返す（呼ぶ側が起こして waitUntil に渡す）。
// Promise をそのまま返すと await で呼び出しの終わりまで待ってしまうので、関数にする。storageRepo は items と同じ保存名。呼ぶ仕事が無ければ null
export async function startAction(env: ActionEnv, event: string, payload: Record<string, any>, deliveryId: string, storageRepo: string, now: number): Promise<(() => Promise<void>) | null> {
  const { senders, hook } = actionVars(env)
  const d = decide(event, payload, parseSenders(senders), labelOf(env))
  if (!d) return null
  const base = { deliveryId, repo: storageRepo, number: d.target.issue, targetRepo: d.target.repo, sender: d.target.sender, attempts: 0, requestedAt: now, updatedAt: now }
  if (d.kind === "skip") {
    await db.insert(actionRequests).values({ ...base, outcome: "skipped", reason: d.reason }).onConflictDoNothing()
    return null
  }
  // 送るのは Hook。秘密の値の有無は見ない。/item を開いたときに Hook の実行の結果を写す
  if (hook) {
    await db.insert(actionRequests).values({ ...base, outcome: "pending" }).onConflictDoNothing()
    return null
  }
  const cfg = configOf(env)
  if (!cfg) {
    await db.insert(actionRequests).values({ ...base, outcome: "unconfigured", reason: "ACTION_URL か action の秘密の値（ACTION_ACCESS_CLIENT_ID、ACTION_ACCESS_CLIENT_SECRET、ACTION_API_TOKEN）が無い" }).onConflictDoNothing()
    return null
  }
  const inserted = await db.insert(actionRequests).values({ ...base, outcome: "pending" }).onConflictDoNothing().returning({ id: actionRequests.deliveryId })
  if (inserted.length === 0) return null
  const where = eq(actionRequests.deliveryId, deliveryId)
  return async () => {
    let result: CallResult
    try {
      result = await callAction(cfg, d.target, deliveryId, {
        fetch: (input, init) => fetch(input, init),
        sleep,
        onAttempt: async (attempt, _outcome, reason) => {
          await db.update(actionRequests).set({ attempts: attempt, reason, updatedAt: Date.now() }).where(where)
        },
      })
    } catch (e) {
      result = { outcome: "failed", httpStatus: null, attempts: 0, run: null, reason: `observation の中の失敗: ${e instanceof Error ? e.message : String(e)}` }
    }
    await db
      .update(actionRequests)
      .set({ outcome: result.outcome, httpStatus: result.httpStatus, attempts: result.attempts, reason: result.reason, ...runColumns(result.run), updatedAt: Date.now() })
      .where(where)
    console.log(`action ${deliveryId} ${d.target.repo}#${d.target.issue}: ${result.outcome} ${result.httpStatus ?? "-"} x${result.attempts} ${result.run?.id ?? ""}`)
  }
}

// action の run のブランチ（action/…）の PR が届いたら、その run の行に PR を結ぶ
export async function linkActionPr(event: string, payload: Record<string, any>, storageRepo: string, now: number): Promise<void> {
  const b = actionBranchOf(event, payload)
  if (!b) return
  await db
    .update(actionRequests)
    .set({ prNumber: b.number, prUrl: b.url, updatedAt: now })
    .where(and(eq(actionRequests.repo, storageRepo), eq(actionRequests.branch, b.branch)))
}

// /item の画面に出す行。終わっていない run は、action から1回だけ読み直して書き戻す
export async function actionRowsFor(env: ActionEnv & { DB: D1Database }, storageRepo: string, number: number): Promise<ActionRow[]> {
  const rows: ActionRow[] = await db
    .select()
    .from(actionRequests)
    .where(and(eq(actionRequests.repo, storageRepo), eq(actionRequests.number, number)))
    .orderBy(desc(actionRequests.requestedAt))
    .limit(50)
  // 秘密の値の有無を見る前に写す。ACTION_* が無くても、Hook で送った結果と run の id は出る
  const { hook } = actionVars(env)
  if (hook) {
    await withHookResults(d1Executor(env.DB), hook, rows, Date.now()).catch((e) => console.error(`action hook ${storageRepo}#${number}: ${e}`))
  }
  const cfg = configOf(env)
  if (!cfg) return rows
  const stale = rows.filter((r) => r.runId && (r.runState === null || ACTIVE_RUN_STATES.includes(r.runState) || (r.runState === "done" && !r.prUrl))).slice(0, REFRESH_MAX)
  if (stale.length === 0) return rows
  const fresh = await Promise.all(stale.map((r) => readRun(cfg, r.runId!, (input, init) => fetch(input, init))))
  const now = Date.now()
  for (let i = 0; i < stale.length; i++) {
    const run = fresh[i]
    if (!run) continue
    // Hook から写した行には branch が無い。PR の webhook が結ぶのに使う。応答に無いときは、POST で入れた値を消さない
    const set = { runState: run.state, threadUrl: run.threadUrl, ...(run.branch !== null && { branch: run.branch }), ...(run.prNumber !== null && { prNumber: run.prNumber }), ...(run.prUrl !== null && { prUrl: run.prUrl }), ...(run.error && { reason: run.error }), updatedAt: now }
    await db.update(actionRequests).set(set).where(eq(actionRequests.deliveryId, stale[i].deliveryId))
    Object.assign(stale[i], set)
  }
  return rows
}
