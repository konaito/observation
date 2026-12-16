import { readTextWithin } from "../../core/body"
import { retryAfterAt } from "../../core/hooks/classify"
import type { PollContext } from "../../core/poll"

const CODE = /^[a-z_]{1,40}$/

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
export const objectsIn = (value: unknown) => (Array.isArray(value) ? value.filter(isObject) : [])
export const nameOf = (error: unknown) => (error instanceof Error ? error.name : typeof error)

export type Answer = { status: number; headers: Headers; body: unknown }

/** JSON でない本文は undefined。例外の文は、金額やトークンの入った応答の一部を含みうるので、名前だけを残す */
export async function ask(ctx: Pick<PollContext, "fetch">, what: string, url: string, init: RequestInit, maxBytes: number): Promise<Answer> {
  let response: Response
  let read: Awaited<ReturnType<typeof readTextWithin>>
  try {
    response = await ctx.fetch(url, init)
    read = await readTextWithin({ headers: new Headers(), body: response.body }, maxBytes)
  } catch (error) {
    throw new Error(`${what}の応答を受け取れない（${nameOf(error)}）`)
  }
  if (!read.ok) throw new Error(`${what}の応答が ${maxBytes} バイトを超えた`)
  const { status, headers } = response
  try {
    return { status, headers, body: JSON.parse(read.text) }
  } catch {
    return { status, headers, body: undefined }
  }
}

/** エラーの種類は、応答ごとに code、error、error_code、errors[].codes のどれかに入る（会計のスキーマの unauthorizedError と forbiddenError） */
export function codesIn(body: unknown): string[] {
  if (!isObject(body)) return []
  const given = [body.code, body.error, body.error_code, ...objectsIn(body.errors).flatMap((e) => (Array.isArray(e.codes) ? e.codes : []))]
  return given.filter((code): code is string => typeof code === "string" && CODE.test(code))
}

/** 会計 API の429は、x-ratelimit-reset に時刻を入れる（会計のスキーマの「API 使用制限」） */
export function limitedUntil(headers: Headers, now: number): number | null {
  const reset = Date.parse(headers.get("x-ratelimit-reset") ?? "")
  return Number.isNaN(reset) ? retryAfterAt(headers.get("retry-after"), now) : reset
}
