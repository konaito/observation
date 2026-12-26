// issue に、設定の yonabe.label の名前（既定は yonabe）のラベルが付いたら、Yonabe の POST /api/runs を呼んで PR を出させる。YONABE_URL が無ければ何もしない（routes/webhook/github.ts）。
// ここには DB に触らない関数だけを置く（test/yonabe.test.ts で確かめる）。D1 への記録は routes/webhook/github.ts が行う。
//
// 呼び方の決まり
// - 条件: issues の labeled で、いま付いたラベルが YONABE_LABEL の名前、issue が open、sender が YONABE_SENDERS にいる。
//   アカウントが ALLOWED_ACCOUNTS にあることは、受け口が先に確かめている
// - Idempotency-Key は X-GitHub-Delivery。同じ delivery の再送は同じ run になり、ラベルの付け直しは新しい delivery なので新しい run を頼む
// - やり直すのは一時的な失敗（5xx、つながらない、時間切れ）だけで、3回まで。4xx と 429 と Access の門（3xx）はやり直さない
// - webhook の応答の後に waitUntil で呼ぶ。waitUntil は応答から約30秒で切れるので、3回の時間切れと待ちの合計を30秒より短くする

import { masker } from "../core/hooks/template"
import { splitList } from "./repos"

export const DEFAULT_LABEL = "yonabe"
export const YONABE_SOURCE = "observation"
export const MAX_ATTEMPTS = 3
// 1回の上限。Yonabe の POST は GitHub を2回読んで保存するだけで、コンテナの起動は待たない
export const ATTEMPT_TIMEOUT_MS = 7_000
// 2回目と3回目の前に待つ時間。7秒×3 + 1秒 + 3秒 = 25秒
export const RETRY_DELAYS_MS = [1_000, 3_000]
// 画面を開いたときに run の状態を読み直す1回の上限
export const REFRESH_TIMEOUT_MS = 4_000
// 理由として残す本文の長さ
const REASON_MAX = 500

type Obj = Record<string, any>

export type YonabeTarget = { repo: string; issue: number; sender: string }
// run: Yonabe に頼む。skip: 頼まないが、なぜ頼まなかったかを画面に残す
export type Decision = { kind: "run"; target: YonabeTarget } | { kind: "skip"; target: YonabeTarget; reason: string } | null

export function parseSenders(list: string | undefined): Set<string> {
  return new Set(splitList(list).map((s) => s.toLowerCase()))
}

export function labelOf(env: { YONABE_LABEL?: string }): string {
  return env.YONABE_LABEL || DEFAULT_LABEL
}

// label のラベルが付いた delivery かを見る。関係のない delivery は null。付いたが頼まないもの（他人が付けた、閉じた issue）は skip
export function decide(event: string, payload: Obj, senders: Set<string>, label: string = DEFAULT_LABEL): Decision {
  if (event !== "issues" || payload.action !== "labeled") return null
  // issue.labels に含まれるかではなく、いま付いたラベルで見る。別のラベルを付けたときに、既にあるラベルで動かないため
  if (typeof payload.label?.name !== "string" || payload.label.name.toLowerCase() !== label.toLowerCase()) return null
  const issue: Obj | undefined = payload.issue
  // Yonabe は GitHub を直接読むので、保存名ではなく届いたままの名前を送る
  const repo: unknown = payload.repository?.full_name
  if (!issue || typeof issue.number !== "number" || typeof repo !== "string") return null
  const sender = typeof payload.sender?.login === "string" ? payload.sender.login : ""
  const target = { repo, issue: issue.number, sender }
  if (issue.pull_request) return { kind: "skip", target, reason: "PR には頼まない" }
  if (!senders.has(sender.toLowerCase())) return { kind: "skip", target, reason: `ラベルを付けた ${sender || "(不明)"} は YONABE_SENDERS にいない` }
  if (issue.state !== "open") return { kind: "skip", target, reason: `issue が ${issue.state ?? "(不明)"}` }
  return { kind: "run", target }
}

// 記録する結果
// accepted: 202 か 200（同じ Idempotency-Key の2回目）で run を受け付けた
// active: 409 で、同じ issue の動いている run を返した（付け直しの間に前の run が動いている）
// rejected: 4xx で断られた。limited: 429 の上限。failed: 3回やっても一時的な失敗、Access の門で止まった、設定の誤り
// unconfigured: 秘密の値が無いので呼ばなかった。skipped: 条件に合わないので呼ばなかった。pending: 呼んでいる途中（waitUntil が切れたらこのまま残る）
export type Outcome = "pending" | "accepted" | "active" | "rejected" | "limited" | "failed" | "unconfigured" | "skipped"

export type RunInfo = { id: string; state: string | null; branch: string | null; threadUrl: string | null; prNumber: number | null; prUrl: string | null; error: string | null }

export type CallResult = {
  outcome: Exclude<Outcome, "pending" | "unconfigured" | "skipped">
  httpStatus: number | null
  attempts: number
  run: RunInfo | null
  reason: string | null
}

// Yonabe の run（publicRun）から、画面に出す値だけを抜く
export function runInfoOf(run: unknown): RunInfo | null {
  if (!run || typeof run !== "object") return null
  const r = run as Obj
  if (typeof r.id !== "string") return null
  const err = r.error && typeof r.error === "object" ? withCode([r.error.kind, r.error.message].filter((x) => typeof x === "string").join(": "), r.error.code) : null
  return {
    id: r.id,
    state: typeof r.state === "string" ? r.state : null,
    branch: typeof r.branch === "string" ? r.branch : null,
    threadUrl: typeof r.threadUrl === "string" ? r.threadUrl : null,
    prNumber: typeof r.prNumber === "number" ? r.prNumber : null,
    prUrl: typeof r.prUrl === "string" ? r.prUrl : null,
    error: err || null,
  }
}

function withCode(text: string, code: unknown): string {
  return typeof code === "string" && code ? `${text}（${code}）` : text
}

export function clip(text: string): string {
  const t = text.replace(/\s+/g, " ").trim()
  return t.length > REASON_MAX ? `${t.slice(0, REASON_MAX)}…` : t
}

// 相手は要求の header を本文で返すことがある。理由は D1 と画面に残るので、送った秘密の値を伏せる
export function maskerOf(cfg: YonabeConfig): (text: string) => string {
  return masker({ yonabe: { clientId: cfg.clientId, clientSecret: cfg.clientSecret, token: cfg.token } })
}

const asIs = (text: string) => text

// 応答1回の分け方。retry が true のものだけやり直す。
// run は元の本文から読む。伏せた本文から読むと、秘密の値に当たる文字が鍵の名前にあるとき、受け付けを失敗と読む
export function classify(status: number, bodyText: string, location: string | null, mask: (text: string) => string = asIs): { outcome: CallResult["outcome"]; retry: boolean; run: RunInfo | null; reason: string | null } {
  let body: Obj | null = null
  try {
    const parsed = JSON.parse(bodyText)
    if (parsed && typeof parsed === "object") body = parsed
  } catch {}
  const run = runInfoOf(body?.run)
  // 切った後に伏せると、境目にかかった値の前半が残る
  const error = typeof body?.error === "string" ? withCode(clip(mask(body.error)), typeof body.code === "string" ? mask(body.code) : body.code) : bodyText ? clip(mask(bodyText)) : null
  if (status === 202 || status === 200) {
    if (run) return { outcome: "accepted", retry: false, run, reason: null }
    return { outcome: "failed", retry: false, run: null, reason: `HTTP ${status} の本文に run が無い: ${error ?? ""}` }
  }
  // Access の門を通れないとログインへの 302 になる。サービストークンの誤りなので、やり直さない
  if (status >= 300 && status < 400) return { outcome: "failed", retry: false, run: null, reason: `Access を通れない（HTTP ${status}${location ? ` → ${mask(location)}` : ""}）。サービストークンと、Yonabe の /api/runs を守る Access アプリの方針を見る` }
  if (status === 409 && run) return { outcome: "active", retry: false, run, reason: error }
  if (status === 429) return { outcome: "limited", retry: false, run: null, reason: error ?? "HTTP 429" }
  if (status >= 400 && status < 500) return { outcome: "rejected", retry: false, run, reason: error ?? `HTTP ${status}` }
  return { outcome: "failed", retry: true, run: null, reason: `HTTP ${status}: ${error ?? ""}`.trim() }
}

// model は省くと Yonabe（t3）の既定のモデルで動く
export type YonabeConfig = { baseUrl: string; clientId: string; clientSecret: string; token: string; model?: string }

// fetch と同じ呼び方の関数。試験では偽物を渡す
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

export type Deps = {
  fetch: FetchLike
  sleep: (ms: number) => Promise<void>
  // 1回ごとの結果を受け取る（D1 の行の attempts と理由を書き進める）
  onAttempt?: (attempt: number, outcome: CallResult["outcome"], reason: string | null) => Promise<void>
}

export function headersFor(cfg: YonabeConfig, idempotencyKey?: string): Record<string, string> {
  return {
    "cf-access-client-id": cfg.clientId,
    "cf-access-client-secret": cfg.clientSecret,
    authorization: `Bearer ${cfg.token}`,
    "content-type": "application/json",
    "accept-language": "ja",
    "user-agent": "observation",
    ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
  }
}

// POST /api/runs を、一時的な失敗だけ間隔を伸ばして MAX_ATTEMPTS 回まで呼ぶ
export async function callYonabe(cfg: YonabeConfig, target: YonabeTarget, deliveryId: string, deps: Deps): Promise<CallResult> {
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/api/runs`
  const body = JSON.stringify({ repo: target.repo, issue: target.issue, source: YONABE_SOURCE, ...(cfg.model ? { model: cfg.model } : {}) })
  const mask = maskerOf(cfg)
  let last: CallResult = { outcome: "failed", httpStatus: null, attempts: 0, run: null, reason: null }
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) await deps.sleep(RETRY_DELAYS_MS[attempt - 2] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1])
    let c: ReturnType<typeof classify>
    let status: number | null = null
    try {
      const res = await deps.fetch(url, { method: "POST", headers: headersFor(cfg, deliveryId), body, redirect: "manual", signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS) })
      status = res.status
      c = classify(res.status, await res.text(), res.headers.get("location"), mask)
    } catch (e) {
      // つながらない、DNS、時間切れ。同じ Idempotency-Key で送り直せば、届いていた分は同じ run が返る
      c = { outcome: "failed", retry: true, run: null, reason: `つながらない: ${mask(e instanceof Error ? `${e.name} ${e.message}` : String(e))}` }
    }
    last = { outcome: c.outcome, httpStatus: status, attempts: attempt, run: c.run, reason: c.reason }
    if (deps.onAttempt) await deps.onAttempt(attempt, c.outcome, c.reason)
    if (!c.retry) return last
  }
  return { ...last, reason: `${MAX_ATTEMPTS}回やって一時的な失敗が続いた。最後: ${last.reason ?? ""}` }
}

// GET /api/runs/:id を1回だけ読む。画面を開いたときに、終わっていない run の状態と PR を書き戻すのに使う
export async function readRun(cfg: YonabeConfig, runId: string, f: FetchLike): Promise<RunInfo | null> {
  if (!/^r_[A-Za-z0-9]+$/.test(runId)) return null
  try {
    const res = await f(`${cfg.baseUrl.replace(/\/+$/, "")}/api/runs/${runId}`, { headers: headersFor(cfg), redirect: "manual", signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS) })
    if (res.status !== 200) return null
    const run = runInfoOf(((await res.json()) as Obj)?.run)
    return run && run.error !== null ? { ...run, error: maskerOf(cfg)(run.error) } : run
  } catch {
    return null
  }
}

export const ACTIVE_RUN_STATES = ["queued", "starting", "running"]

export function configOf(env: { YONABE_URL?: string; YONABE_ACCESS_CLIENT_ID?: string; YONABE_ACCESS_CLIENT_SECRET?: string; YONABE_API_TOKEN?: string; YONABE_MODEL?: string }): YonabeConfig | null {
  if (!env.YONABE_URL || !env.YONABE_ACCESS_CLIENT_ID || !env.YONABE_ACCESS_CLIENT_SECRET || !env.YONABE_API_TOKEN) return null
  const model = env.YONABE_MODEL?.trim()
  return { baseUrl: env.YONABE_URL, clientId: env.YONABE_ACCESS_CLIENT_ID, clientSecret: env.YONABE_ACCESS_CLIENT_SECRET, token: env.YONABE_API_TOKEN, ...(model ? { model } : {}) }
}

// Yonabe の run のブランチ（yonabe/issue-<N>-<6文字>）。PR の head.ref がこれなら run に結ぶ
export function yonabeBranchOf(event: string, payload: Obj): { branch: string; number: number; url: string | null } | null {
  if (event !== "pull_request") return null
  const pr = payload.pull_request
  const ref = pr?.head?.ref
  if (typeof ref !== "string" || !ref.startsWith("yonabe/") || typeof pr.number !== "number") return null
  return { branch: ref, number: pr.number, url: typeof pr.html_url === "string" ? pr.html_url : null }
}
