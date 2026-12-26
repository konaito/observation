// yonabe_requests 表の読み書き。呼び方の決まりは src/server/yonabe.ts にある。
import { yonabeRequests } from "@schema"
import { and, db, desc, eq } from "void/db"
import { d1Executor } from "../core/d1"
import { ACTIVE_RUN_STATES, callYonabe, configOf, decide, labelOf, parseSenders, readRun, yonabeBranchOf, type CallResult, type RunInfo } from "./yonabe"
import { withHookResults, type HookNote } from "./yonabe-hook"

export type YonabeEnv = {
  YONABE_URL?: string
  YONABE_SENDERS?: string
  YONABE_LABEL?: string
  YONABE_ACCESS_CLIENT_ID?: string
  YONABE_ACCESS_CLIENT_SECRET?: string
  YONABE_API_TOKEN?: string
  // 頼む run のモデル（例 claude-haiku-5-5）。無ければ Yonabe の既定。試験のときだけ secret で入れる
  YONABE_MODEL?: string
  // ラベルを受け持つ Hook の id（設定の yonabe.hook）。あれば受け口は Yonabe を呼ばない
  YONABE_HOOK?: string
}

export type YonabeRow = typeof yonabeRequests.$inferSelect & { hook?: HookNote }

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

// 新しく積んだ delivery を見て、YONABE_LABEL のラベルなら行を書き、Yonabe を呼ぶ仕事を関数で返す（呼ぶ側が起こして waitUntil に渡す）。
// Promise をそのまま返すと await で呼び出しの終わりまで待ってしまうので、関数にする。storageRepo は items と同じ保存名。呼ぶ仕事が無ければ null
export async function startYonabe(env: YonabeEnv, event: string, payload: Record<string, any>, deliveryId: string, storageRepo: string, now: number): Promise<(() => Promise<void>) | null> {
  const d = decide(event, payload, parseSenders(env.YONABE_SENDERS), labelOf(env))
  if (!d) return null
  const base = { deliveryId, repo: storageRepo, number: d.target.issue, targetRepo: d.target.repo, sender: d.target.sender, attempts: 0, requestedAt: now, updatedAt: now }
  if (d.kind === "skip") {
    await db.insert(yonabeRequests).values({ ...base, outcome: "skipped", reason: d.reason }).onConflictDoNothing()
    return null
  }
  // 送るのは Hook。秘密の値の有無は見ない。/item を開いたときに Hook の実行の結果を写す
  if (env.YONABE_HOOK) {
    await db.insert(yonabeRequests).values({ ...base, outcome: "pending" }).onConflictDoNothing()
    return null
  }
  const cfg = configOf(env)
  if (!cfg) {
    await db.insert(yonabeRequests).values({ ...base, outcome: "unconfigured", reason: "YONABE_URL か Yonabe の秘密の値（YONABE_ACCESS_CLIENT_ID、YONABE_ACCESS_CLIENT_SECRET、YONABE_API_TOKEN）が無い" }).onConflictDoNothing()
    return null
  }
  const inserted = await db.insert(yonabeRequests).values({ ...base, outcome: "pending" }).onConflictDoNothing().returning({ id: yonabeRequests.deliveryId })
  if (inserted.length === 0) return null
  const where = eq(yonabeRequests.deliveryId, deliveryId)
  return async () => {
    let result: CallResult
    try {
      result = await callYonabe(cfg, d.target, deliveryId, {
        fetch: (input, init) => fetch(input, init),
        sleep,
        onAttempt: async (attempt, _outcome, reason) => {
          await db.update(yonabeRequests).set({ attempts: attempt, reason, updatedAt: Date.now() }).where(where)
        },
      })
    } catch (e) {
      result = { outcome: "failed", httpStatus: null, attempts: 0, run: null, reason: `observation の中の失敗: ${e instanceof Error ? e.message : String(e)}` }
    }
    await db
      .update(yonabeRequests)
      .set({ outcome: result.outcome, httpStatus: result.httpStatus, attempts: result.attempts, reason: result.reason, ...runColumns(result.run), updatedAt: Date.now() })
      .where(where)
    console.log(`yonabe ${deliveryId} ${d.target.repo}#${d.target.issue}: ${result.outcome} ${result.httpStatus ?? "-"} x${result.attempts} ${result.run?.id ?? ""}`)
  }
}

// Yonabe の run のブランチ（yonabe/…）の PR が届いたら、その run の行に PR を結ぶ
export async function linkYonabePr(event: string, payload: Record<string, any>, storageRepo: string, now: number): Promise<void> {
  const b = yonabeBranchOf(event, payload)
  if (!b) return
  await db
    .update(yonabeRequests)
    .set({ prNumber: b.number, prUrl: b.url, updatedAt: now })
    .where(and(eq(yonabeRequests.repo, storageRepo), eq(yonabeRequests.branch, b.branch)))
}

// /item の画面に出す行。終わっていない run は、Yonabe から1回だけ読み直して書き戻す
export async function yonabeRowsFor(env: YonabeEnv & { DB: D1Database }, storageRepo: string, number: number): Promise<YonabeRow[]> {
  const rows: YonabeRow[] = await db
    .select()
    .from(yonabeRequests)
    .where(and(eq(yonabeRequests.repo, storageRepo), eq(yonabeRequests.number, number)))
    .orderBy(desc(yonabeRequests.requestedAt))
    .limit(50)
  // 秘密の値の有無を見る前に写す。YONABE_* が無くても、Hook で送った結果と run の id は出る
  if (env.YONABE_HOOK) {
    await withHookResults(d1Executor(env.DB), env.YONABE_HOOK, rows, Date.now()).catch((e) => console.error(`yonabe hook ${storageRepo}#${number}: ${e}`))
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
    await db.update(yonabeRequests).set(set).where(eq(yonabeRequests.deliveryId, stale[i].deliveryId))
    Object.assign(stale[i], set)
  }
  return rows
}
