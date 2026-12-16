export type Classification = { kind: "sent" } | { kind: "limited"; until: number } | { kind: "transient"; notBefore: number | null } | { kind: "rejected" }

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

export const LIMITED_DEFAULT_MS = HOUR
export const LIMITED_MIN_MS = 5 * MINUTE
export const LIMITED_MAX_MS = 7 * DAY

// HTTP-date の3つの形は、どれも曜日の名前で始まる（RFC 9110 の5.6.7）。Date.parse は "1.5" も日付と読む
const HTTP_DATE = /^[A-Za-z]{3,9},?\s/

/** Retry-After の秒の数か日付（RFC 9110 の10.2.3）を時刻にする。読めなければ null */
export function retryAfterAt(value: string | null, now: number): number | null {
  if (value === null) return null
  const text = value.trim()
  if (/^\d+$/.test(text)) return now + Number(text) * 1000
  const at = HTTP_DATE.test(text) ? Date.parse(text) : Number.NaN
  return Number.isNaN(at) ? null : at
}

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max)

/** status が null なのは、つながらないか時間切れのとき */
export function classify(status: number | null, headers: Headers | null, acceptStatus: number[], now: number): Classification {
  if (status !== null && ((status >= 200 && status < 300) || acceptStatus.includes(status))) return { kind: "sent" }
  const retryAfter = headers?.get("retry-after") ?? null
  const at = retryAfterAt(retryAfter, now)
  if (status === 429 || (status === 403 && retryAfter !== null)) {
    return { kind: "limited", until: now + clamp(at === null ? LIMITED_DEFAULT_MS : at - now, LIMITED_MIN_MS, LIMITED_MAX_MS) }
  }
  if (status === null || status === 408 || (status >= 500 && status < 600)) return { kind: "transient", notBefore: at === null ? null : Math.min(at, now + LIMITED_MAX_MS) }
  return { kind: "rejected" }
}
