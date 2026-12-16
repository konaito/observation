// AI の判定の相手の形と、費用の数え方（docs/design/phase-5-ai.md の5.2と6.3）。
// lib/settings.ts の設定の検査も読むので、D1 と Worker の値に触るファイルを import しない
import type { Json } from "./types"

export type JudgeInput = { question: string; data: Record<string, Json>; untrusted: string[] }
export type JudgeUsage = { inputTokens: number; outputTokens: number }
export type JudgeAnswer =
  | { kind: "answer"; match: boolean; reason: string; usage: JudgeUsage }
  | { kind: "refused"; usage: JudgeUsage }
  | { kind: "malformed"; detail: string; usage: JudgeUsage | null }
  | { kind: "retry"; detail: string }
  | { kind: "paused"; until: number; detail: string }
  | { kind: "broken"; reason: "auth" | "config"; detail: string }
export type Judge = { model: string; judge(input: JudgeInput, signal: AbortSignal): Promise<JudgeAnswer> }

/** 100万トークンあたりのドル */
export type JudgePrice = { inputPerMTok: number; outputPerMTok: number }
export type JudgeLimits = { usdPerCall: number; usdPerDay: number; callsPerDay: number; callsPerHookPerDay: number; testCallsPerDay: number }
/** fingerprint は設定の ai と鍵から作る。止めたときの値と違えば、止めを外す（3.5） */
export type JudgeSettings = { judge: Judge; price: JudgePrice; limits: JudgeLimits; fingerprint: string }

export const QUESTION_MAX_CHARS = 500
export const FIELDS_MAX = 8
export const DATA_MAX_BYTES = 8 * 1024
export const MAX_OUTPUT_TOKENS = 256
// system prompt と枠の分の測った値（469トークン）に余裕を足した数（5.2）
export const FIXED_INPUT_TOKENS = 600
// 1バイトあたりのトークン数の測った最大（細工した並びで約1.5）に余裕を足した数（5.2）
export const TOKENS_PER_BYTE = 2
// 1文字（UTF-16 の1単位）が JSON と置き換えで最も長くなるのは、\u003c と、対の無いサロゲートの \udxxx の6バイト
const BYTES_PER_CHAR_MAX = 6
const QUOTES = 2

/** 予約できない額。どの上限よりも大きく、D1 の整数に入る */
export const NEVER_FITS = Number.MAX_SAFE_INTEGER

const NUSD_PER_USD = 1e9
const NUSD_PER_TOKEN_PER_USD_PER_MTOK = NUSD_PER_USD / 1e6

/** AI に送る JSON。本文に </data> と書かれても <data> の外に出られないよう、<、>、& を \u の形にする（7.2） */
export function promptJson(value: Json): string {
  return JSON.stringify(value).replace(/[<>&]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`)
}

/** promptJson にした後の UTF-8 のバイト数。最悪の額と、data の8,192バイトの上限はこの数で数える */
export const promptBytes = (value: Json): number => new TextEncoder().encode(promptJson(value)).length

/** 設定の上限の額を、台帳と同じ10億分の1ドルの整数にする */
export const nanoUsd = (usd: number): number => Math.round(usd * NUSD_PER_USD)

const isPrice = (value: number) => Number.isFinite(value) && value > 0

// 単価の書き間違い（0、負、NaN）と桁あふれで、上限を素通りさせない
function cost(inputTokens: number, outputTokens: number, price: JudgePrice): number {
  if (!isPrice(price.inputPerMTok) || !isPrice(price.outputPerMTok)) return NEVER_FITS
  const nusd = Math.ceil((inputTokens * price.inputPerMTok + outputTokens * price.outputPerMTok) * NUSD_PER_TOKEN_PER_USD_PER_MTOK)
  return Number.isSafeInteger(nusd) && nusd >= 1 ? nusd : NEVER_FITS
}

const worstOfBytes = (bytes: number, price: JudgePrice) => cost(FIXED_INPUT_TOKENS + bytes * TOKENS_PER_BYTE, MAX_OUTPUT_TOKENS, price)

/** 1回の呼び出しの最悪の額（10億分の1ドル、切り上げ）。予約の台帳にこの額を書く */
export function worstCost(input: Pick<JudgeInput, "question" | "data">, price: JudgePrice): number {
  return worstOfBytes(promptBytes(input.question) + promptBytes(input.data), price)
}

/** question が500文字、data が8,192バイトのときの最悪の額。設定の検査が usdPerCall と比べる */
export function costCeiling(price: JudgePrice): number {
  return worstOfBytes(QUESTION_MAX_CHARS * BYTES_PER_CHAR_MAX + QUOTES + DATA_MAX_BYTES, price)
}

/** 応答のトークン数からの実額。トークン数か単価が読めなければ null を返し、精算は予約した額を残す */
export function costOf(usage: JudgeUsage, price: JudgePrice): number | null {
  const counts = [usage.inputTokens, usage.outputTokens]
  if (!counts.every((n) => Number.isSafeInteger(n) && n >= 0)) return null
  const nusd = cost(usage.inputTokens, usage.outputTokens, price)
  return nusd === NEVER_FITS ? null : nusd
}
