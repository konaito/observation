import { PollError, type PollContext } from "../../core/poll"
import { ask, codesIn, isObject, limitedUntil, objectsIn, type Answer } from "./http"
import type { FreeeToken } from "./oauth"

const BASE = "https://api.freee.co.jp/api/1"
const MINUTE = 60_000
/** 過度のアクセスの403は、10分ほどで戻る（会計のスキーマの「API 使用制限」） */
export const FORBIDDEN_WAIT_MS = 10 * MINUTE
export const FREEE_PAGE_SIZE = 100
// 明細行が100行の取引が100件並ぶ応答でも収まる大きさ
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024
const REF_NUMBER_MAX = 200
const DESCRIPTION_MAX = 1000

// https://developer.freee.co.jp/reference/40x-checkpoint と https://developer.freee.co.jp/news/8726
const WRONG_COMPANY = ["company_not_found", "invalid_authorization_company_id"]
// アプリの権限は、認可し直すまで前のトークンに反映されない（https://developer.freee.co.jp/reference/access-token-permission）
const REAUTHORIZE = ["re_authorization_required", "access_denied"]
const TOKEN_REJECTED = ["expired_access_token", "invalid_access_token"]

export type Deal = {
  id: number
  status: "unsettled" | "settled"
  amount: number | null
  dueAmount: number | null
  issueDate: string
  dueDate: string | null
  /** 最後の支払日 */
  paymentDate: string | null
  partnerId: number | null
  refNumber: string | null
}
export type WalletTxn = {
  id: number
  date: string
  amount: number | null
  walletableType: string | null
  walletableId: number | null
  status: number | null
  description: string | null
}

export type FreeeApi = {
  /** 発生日が from 以後の、未決済の収入の取引 */
  unsettledDeals(query: { from: string; offset: number }): Promise<{ deals: Deal[]; total: number }>
  /** 消えた取引は null */
  deal(id: number): Promise<Deal | null>
  /** 取引日が from 以後の入金の明細。作成の新しい順 */
  incomingTxns(query: { from: string; offset: number }): Promise<WalletTxn[]>
}

const DATE = /^\d{4}-\d{2}-\d{2}$/
const dateIn = (value: unknown) => (typeof value === "string" && DATE.test(value) ? value : null)
const integerIn = (value: unknown) => (Number.isSafeInteger(value) ? (value as number) : null)
const textIn = (value: unknown, max: number) => (typeof value === "string" && value !== "" ? value.slice(0, max) : null)
const wordIn = (value: unknown) => (typeof value === "string" && /^[a-z_]{1,40}$/.test(value) ? value : null)

function readDeal(raw: Record<string, unknown>): Deal {
  const id = integerIn(raw.id)
  const issueDate = dateIn(raw.issue_date)
  const { status } = raw
  // 読めない取引を飛ばすと、一覧から消えた取引と区別できない
  if (id === null || issueDate === null || (status !== "unsettled" && status !== "settled")) throw new Error("freee の取引の id、status、issue_date のどれかが読めない")
  const paidOn = objectsIn(raw.payments).flatMap((payment) => dateIn(payment.date) ?? [])
  return {
    id,
    status,
    amount: integerIn(raw.amount),
    dueAmount: integerIn(raw.due_amount),
    issueDate,
    dueDate: dateIn(raw.due_date),
    paymentDate: paidOn.sort().at(-1) ?? null,
    partnerId: integerIn(raw.partner_id),
    refNumber: textIn(raw.ref_number, REF_NUMBER_MAX),
  }
}

function readTxn(raw: Record<string, unknown>): WalletTxn {
  const id = integerIn(raw.id)
  const date = dateIn(raw.date)
  if (id === null || date === null) throw new Error("freee の明細の id か date が読めない")
  return {
    id,
    date,
    amount: integerIn(raw.amount),
    walletableType: wordIn(raw.walletable_type),
    walletableId: integerIn(raw.walletable_id),
    status: integerIn(raw.status),
    description: textIn(raw.description, DESCRIPTION_MAX),
  }
}

function mentionsPermission(body: unknown): boolean {
  if (!isObject(body)) return false
  const messages = [body.message, body.messages, ...objectsIn(body.errors).map((e) => e.messages)].flat()
  return messages.some((m) => typeof m === "string" && m.includes("権限"))
}

/** 止めるのは、設定か secret を変えると直るものだけにする。freee の画面で直るものを止めると、指紋が変わらず戻らない */
function failure(what: string, { status, headers, body }: Answer, now: number): Error {
  const codes = codesIn(body)
  const text = `freee の${what}の応答が ${status}${codes.length > 0 ? `（${codes[0]}）` : ""}`
  const has = (known: string[]) => codes.some((code) => known.includes(code))
  if (has(WRONG_COMPANY)) return new PollError("config", `${text}。companyId が、認可した事業所の id と合っているか確かめる`)
  if (has(REAUTHORIZE)) return new PollError("auth", `${text}。アプリの権限に取引と口座明細の参照を入れてから、scripts/freee-auth.ts で認可し直す`)
  if (status === 429) return new PollError("limited", text, limitedUntil(headers, now))
  if (status === 403 && codes.length === 0 && !mentionsPermission(body)) return new PollError("limited", `${text}。要求が多すぎると、10分ほど断られる`, now + FORBIDDEN_WAIT_MS)
  if (has(TOKEN_REJECTED)) return new Error(`${text}。companyId が認可した事業所と違うときも、この応答になる`)
  return new Error(text)
}

export function freeeApi(ctx: Pick<PollContext, "fetch">, token: FreeeToken, companyId: number, now: number): FreeeApi {
  const headers = { authorization: `Bearer ${token.accessToken}`, accept: "application/json" }

  async function get(what: string, path: string, query: Record<string, string | number>): Promise<Answer> {
    const params = new URLSearchParams(Object.entries({ company_id: companyId, ...query }).map(([k, v]) => [k, String(v)]))
    const answer = await ask(ctx, `freee の${what}`, `${BASE}/${path}?${params}`, { headers }, MAX_RESPONSE_BYTES)
    if (answer.status === 401 && codesIn(answer.body).some((code) => TOKEN_REJECTED.includes(code))) await token.reject()
    return answer
  }

  function rowsOf(what: string, answer: Answer, key: string): Record<string, unknown>[] {
    if (answer.status !== 200) throw failure(what, answer, now)
    const rows = isObject(answer.body) ? answer.body[key] : undefined
    if (!Array.isArray(rows) || !rows.every(isObject)) throw new Error(`freee の${what}の応答に ${key} が無い`)
    if (rows.length > FREEE_PAGE_SIZE) throw new Error(`freee の${what}の応答が ${FREEE_PAGE_SIZE} 件を超えた`)
    return rows
  }

  return {
    async unsettledDeals({ from, offset }) {
      const what = "取引の一覧"
      const answer = await get(what, "deals", { type: "income", status: "unsettled", start_issue_date: from, limit: FREEE_PAGE_SIZE, offset })
      const deals = rowsOf(what, answer, "deals").map(readDeal)
      const { meta } = answer.body as Record<string, unknown>
      const total = isObject(meta) ? integerIn(meta.total_count) : null
      if (total === null) throw new Error(`freee の${what}の応答に meta.total_count が無い`)
      return { deals, total }
    },
    async deal(id) {
      const what = "取引の詳細"
      const answer = await get(what, `deals/${id}`, {})
      // freee の JSON の404だけを、消えたと読む。途中の機器の404で removed を作らない
      if (answer.status === 404 && isObject(answer.body) && answer.body.status_code === 404) return null
      if (answer.status !== 200) throw failure(what, answer, now)
      const raw = isObject(answer.body) ? answer.body.deal : undefined
      if (!isObject(raw)) throw new Error(`freee の${what}の応答に deal が無い`)
      return readDeal(raw)
    },
    async incomingTxns({ from, offset }) {
      const what = "口座の明細"
      const answer = await get(what, "wallet_txns", { entry_side: "income", start_date: from, sort_type: "created_at_desc", limit: FREEE_PAGE_SIZE, offset })
      return rowsOf(what, answer, "wallet_txns").map(readTxn)
    },
  }
}
