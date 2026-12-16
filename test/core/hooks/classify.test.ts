import { describe, expect, test } from "bun:test"
import { classify, LIMITED_DEFAULT_MS, LIMITED_MAX_MS, LIMITED_MIN_MS, retryAfterAt } from "../../../src/core/hooks/classify"

const NOW = Date.parse("2026-12-17T00:00:00Z")
const MINUTE = 60_000
const DAY = 86_400_000
const headers = (retryAfter?: string) => new Headers(retryAfter === undefined ? {} : { "retry-after": retryAfter })

describe("7.1の表", () => {
  test.each([200, 201, 202, 204, 299])("%d は sent", (status) => {
    expect(classify(status, headers(), [], NOW)).toEqual({ kind: "sent" })
  })

  test("acceptStatus にある値は sent。無い 409 は rejected", () => {
    expect(classify(409, headers(), [409], NOW)).toEqual({ kind: "sent" })
    expect(classify(409, headers(), [], NOW)).toEqual({ kind: "rejected" })
  })

  test("acceptStatus は 429 や 5xx より先に見る", () => {
    expect(classify(503, headers("10"), [503], NOW)).toEqual({ kind: "sent" })
  })

  test("429 は limited。Retry-After が無ければ1時間", () => {
    expect(classify(429, headers(), [], NOW)).toEqual({ kind: "limited", until: NOW + LIMITED_DEFAULT_MS })
    expect(LIMITED_DEFAULT_MS).toBe(60 * MINUTE)
  })

  test("Retry-After の付いた 403 は limited。付いていない 403 は rejected", () => {
    expect(classify(403, headers("600"), [], NOW)).toEqual({ kind: "limited", until: NOW + 600_000 })
    expect(classify(403, headers(), [], NOW)).toEqual({ kind: "rejected" })
  })

  test("つながらない、時間切れ（status が null）、408、5xx は transient", () => {
    for (const status of [null, 408, 500, 502, 503, 504, 599]) expect(classify(status, null, [], NOW)).toEqual({ kind: "transient", notBefore: null })
  })

  test("3xx と、ほかの 4xx は rejected", () => {
    for (const status of [300, 301, 302, 303, 304, 307, 308, 400, 401, 404, 410, 422]) expect(classify(status, headers(), [], NOW)).toEqual({ kind: "rejected" })
  })

  test("2xx から 5xx の外の値は rejected", () => {
    for (const status of [0, 101, 600]) expect(classify(status, headers(), [], NOW)).toEqual({ kind: "rejected" })
  })
})

describe("Retry-After（7.2）", () => {
  test("秒の数と日付の2つの形を読む", () => {
    expect(retryAfterAt("120", NOW)).toBe(NOW + 120_000)
    expect(retryAfterAt(" 120 ", NOW)).toBe(NOW + 120_000)
    expect(retryAfterAt("Thu, 17 Dec 2026 02:00:00 GMT", NOW)).toBe(NOW + 2 * 60 * MINUTE)
    expect(retryAfterAt("Thursday, 17-Dec-26 02:00:00 GMT", NOW)).toBe(NOW + 2 * 60 * MINUTE)
    expect(retryAfterAt("Thu Dec 17 02:00:00 2026", NOW)).toBe(NOW + 2 * 60 * MINUTE)
    expect(retryAfterAt(null, NOW)).toBeNull()
    for (const broken of ["", "soon", "1.5", "-10", "1e3", "2026-12-17", "Thu, nonsense"]) expect(retryAfterAt(broken, NOW)).toBeNull()
  })

  test("429 の時刻は、短くても5分、長くても7日", () => {
    expect(classify(429, headers("1"), [], NOW)).toEqual({ kind: "limited", until: NOW + LIMITED_MIN_MS })
    expect(classify(429, headers("Thu, 17 Dec 2026 00:00:30 GMT"), [], NOW)).toEqual({ kind: "limited", until: NOW + LIMITED_MIN_MS })
    expect(classify(429, headers("Wed, 16 Dec 2026 00:00:00 GMT"), [], NOW)).toEqual({ kind: "limited", until: NOW + LIMITED_MIN_MS })
    expect(classify(429, headers("3600"), [], NOW)).toEqual({ kind: "limited", until: NOW + 3_600_000 })
    expect(classify(429, headers("Sat, 19 Dec 2026 00:00:00 GMT"), [], NOW)).toEqual({ kind: "limited", until: NOW + 2 * DAY })
    expect(classify(429, headers(String(30 * 86_400)), [], NOW)).toEqual({ kind: "limited", until: NOW + LIMITED_MAX_MS })
    expect(classify(429, headers("99999999999999999999"), [], NOW)).toEqual({ kind: "limited", until: NOW + LIMITED_MAX_MS })
    expect(classify(429, headers("Fri, 01 Jan 2100 00:00:00 GMT"), [], NOW)).toEqual({ kind: "limited", until: NOW + LIMITED_MAX_MS })
    expect([LIMITED_MIN_MS, LIMITED_MAX_MS]).toEqual([5 * MINUTE, 7 * DAY])
  })

  test("読めない Retry-After の 429 は、無いときと同じ1時間", () => {
    expect(classify(429, headers("soon"), [], NOW)).toEqual({ kind: "limited", until: NOW + LIMITED_DEFAULT_MS })
  })

  test("transient の Retry-After は、送ってよい時刻として返す。7日より先は7日", () => {
    expect(classify(503, headers("900"), [], NOW)).toEqual({ kind: "transient", notBefore: NOW + 900_000 })
    expect(classify(503, headers("Thu, 17 Dec 2026 01:00:00 GMT"), [], NOW)).toEqual({ kind: "transient", notBefore: NOW + 60 * MINUTE })
    expect(classify(503, headers(String(30 * 86_400)), [], NOW)).toEqual({ kind: "transient", notBefore: NOW + LIMITED_MAX_MS })
    expect(classify(503, headers("soon"), [], NOW)).toEqual({ kind: "transient", notBefore: null })
  })
})
