// freee の代わり。本物の応答は見ていない。次の公式の文書の項目と例の値から組んだ（2026-12-17 に読んだ）。
//   取引、明細、エラーの本文、1日と過度のアクセスの上限: https://github.com/freee/freee-api-schema の v2020_06_15/open-api-3/api-schema.json（2026-12-16 のコミット）
//   トークンの要求と応答、更新トークンは1回だけ使える: https://developer.freee.co.jp/startguide/getting-access-token
//   更新トークンが使えないときの401: https://developer.freee.co.jp/news/6540
//   401 のエラーの種類: https://developer.freee.co.jp/reference/40x-checkpoint と https://developer.freee.co.jp/news/8726
import { FREEE_TOKEN_URL } from "../../../src/sources/freee/oauth"

export const COMPANY = 1
export const SECRET = { clientId: "example-client-id", clientSecret: "example-client-secret", refreshToken: "refresh-0" }

export type RawDeal = { id: number; issue_date: string; status: string; amount: number; due_amount: number; [key: string]: unknown }
export type RawTxn = { id: number; date: string; amount: number; [key: string]: unknown }

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "x-freee-request-id": "example", ...headers } })

/** errors の中に codes が入る形と、code だけの形がある（スキーマの unauthorizedError） */
export const apiError = (status: number, code: string | null, message = "アクセスする権限がありません", headers?: Record<string, string>) =>
  json(status, { status_code: status, errors: [{ type: "status", messages: [message], ...(code && { codes: [code] }) }] }, headers)
export const plainError = (status: number, code: string, message = "ログインをして下さい") => json(status, { message, code })
export const tokenError = (status: number, error: string) =>
  json(status, { error, error_description: "指定された認可グラントは不正か、有効期限切れか、無効か、リダイレクトURIが異なるか、もしくは別のクライアントに適用されています。" })

export const deal = (id: number, changed: Partial<RawDeal> = {}): RawDeal => ({
  id,
  company_id: COMPANY,
  issue_date: "2026-12-10",
  due_date: "2026-12-31",
  amount: 5250,
  due_amount: 5250,
  type: "income",
  partner_id: 201,
  partner_code: "code001",
  ref_number: "123-456",
  status: "unsettled",
  deal_origin_name: "手動",
  details: [{ id: 11, account_item_id: 803, tax_code: 2, item_id: 501, amount: 5250, vat: 250, description: "備考", entry_side: "credit" }],
  ...changed,
})
export const paid = (date: string, amount = 5250) => ({ status: "settled", due_amount: 0, payments: [{ id: 202, date, from_walletable_type: "bank_account", from_walletable_id: 103, amount, partner_id: 201 }] })

export const txn = (id: number, changed: Partial<RawTxn> = {}): RawTxn => ({
  id,
  company_id: COMPANY,
  date: "2026-12-16",
  amount: 5000,
  due_amount: 0,
  balance: 10000,
  entry_side: "income",
  walletable_type: "bank_account",
  walletable_id: 1,
  description: "振込 カ）ABC",
  status: 1,
  rule_matched: false,
  ...changed,
})

export type Sent = { path: string; query: URLSearchParams; token: string | null }

export class FakeFreee {
  /** いま使える更新トークン。使うと次の値に替わる */
  refreshToken = SECRET.refreshToken
  accessToken: string | null = null
  expiresIn: unknown = 21600
  refreshes: string[] = []
  sent: Sent[] = []
  deals = new Map<number, RawDeal>()
  /** 作成の古い順 */
  txns: RawTxn[] = []
  /** 応答を返すと、それを先に使う */
  answer: ((sent: Sent) => Response | null) | null = null
  answerToken: (() => Response | null) | null = null
  private issued = 0

  put(...deals: RawDeal[]): void {
    for (const d of deals) this.deals.set(d.id, d)
  }

  /** 人が認可し直す。前のトークンは使えなくなる */
  authorize(): string {
    this.accessToken = null
    return (this.refreshToken = `refresh-${++this.issued}`)
  }

  fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input)
    if (url.href === FREEE_TOKEN_URL) return this.token(new URLSearchParams(init?.body as string))
    if (url.origin !== "https://api.freee.co.jp" || !url.pathname.startsWith("/api/1/")) throw new Error(`偽物に無い宛先: ${url.origin}${url.pathname}`)
    const sent = { path: url.pathname.slice("/api/1/".length), query: url.searchParams, token: new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? null }
    this.sent.push(sent)
    const given = this.answer?.(sent)
    if (given) return given
    if (sent.token === null || sent.token !== this.accessToken) return plainError(401, "expired_access_token")
    if (sent.query.get("company_id") !== String(COMPANY)) return apiError(401, "company_not_found", "存在しないかすでに削除された事業所です。")
    if (sent.path === "deals") return this.listDeals(sent.query)
    if (sent.path === "wallet_txns") return this.listTxns(sent.query)
    const found = this.deals.get(Number(sent.path.replace("deals/", "")))
    return found ? json(200, { deal: found }) : apiError(404, null, "リソースが見つかりません。")
  }

  private token(form: URLSearchParams): Response {
    const given = form.get("refresh_token")!
    this.refreshes.push(given)
    const answer = this.answerToken?.()
    if (answer) return answer
    if (form.get("client_id") !== SECRET.clientId || form.get("client_secret") !== SECRET.clientSecret) return tokenError(401, "invalid_client")
    if (form.get("grant_type") !== "refresh_token" || given !== this.refreshToken) return tokenError(401, "invalid_grant")
    this.authorize()
    this.accessToken = `access-${this.issued}`
    return json(200, { access_token: this.accessToken, token_type: "bearer", expires_in: this.expiresIn, refresh_token: this.refreshToken, scope: "read write", created_at: 1 })
  }

  private page<T>(found: T[], query: URLSearchParams): T[] {
    const offset = Number(query.get("offset") ?? 0)
    return found.slice(offset, offset + Math.min(Number(query.get("limit") ?? 20), 100))
  }

  private listDeals(query: URLSearchParams): Response {
    const matches = (value: unknown, name: string) => !query.has(name) || value === query.get(name)
    const found = [...this.deals.values()].filter((d) => matches(d.status, "status") && matches(d.type, "type") && d.issue_date >= (query.get("start_issue_date") ?? ""))
    return json(200, { deals: this.page(found, query), meta: { total_count: found.length } })
  }

  private listTxns(query: URLSearchParams): Response {
    const found = this.txns.filter((t) => t.date >= (query.get("start_date") ?? "") && (!query.has("entry_side") || t.entry_side === query.get("entry_side"))).reverse()
    if (query.get("sort_type") !== "created_at_desc") found.sort((a, b) => b.date.localeCompare(a.date))
    return json(200, { wallet_txns: this.page(found, query) })
  }
}
