import type Anthropic from "@anthropic-ai/sdk"
import type { APIError } from "@anthropic-ai/sdk"
import { MAX_OUTPUT_TOKENS, SYSTEM_PROMPT, userPrompt, type Judge, type JudgeAnswer, type JudgeInput, type JudgeUsage } from "../core/judge"
import { LIMITED_MAX_MS, retryAfterAt } from "../core/hooks/classify"
import { masker } from "../core/hooks/template"
import type { HookDeps } from "../core/hooks/types"
import type { Ai } from "./settings"

export const ANTHROPIC_BASE_URL = "https://api.anthropic.com"
export const JUDGE_TIMEOUT_MS = 15_000
const PAUSED_DEFAULT_MS = 5 * 60_000

/** 7.2 の構造化出力。ほかのキーの答えは malformed にする */
export const ANSWER_SCHEMA = {
  type: "object",
  properties: { match: { type: "boolean" }, reason: { type: "string" } },
  required: ["match", "reason"],
  additionalProperties: false,
}

export type AnthropicOptions = { now?: () => number; timeoutMs?: number }

type Body = { ok: true; text: string } | { ok: false }

const RETRY_STATUSES = [408, 409]
// サーバーがその要求に対応していないという意味で、同じ要求を送り直しても直らない（RFC 9110 の15.6.2と15.6.6）
const UNSUPPORTED_STATUSES = [501, 505]
const AUTH_STATUSES = [401, 403]
const PAUSE_STATUSES = [429, 529]
const ERROR_TYPE = /^[a-z_]{1,40}$/
const REQUEST_ID = /^[A-Za-z0-9_-]{1,80}$/

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

function usageOf(message: Record<string, unknown>): JudgeUsage | null {
  const usage = message.usage
  if (!isObject(usage) || !isCount(usage.input_tokens) || !isCount(usage.output_tokens)) return null
  return { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** 応答の本文を、AI が書いた文も含めて信用せずに読む。baseUrl は Anthropic の外も指せる */
function answerOf(text: string, mask: (text: string) => string): JudgeAnswer {
  const message = parseJson(text)
  if (!isObject(message) || !Array.isArray(message.content)) return { kind: "malformed", detail: "応答の本文が Message の形の JSON でない", stopReason: null, usage: null }
  const stopReason = typeof message.stop_reason === "string" ? message.stop_reason : null
  const usage = usageOf(message)
  if (usage === null) return { kind: "malformed", detail: "応答に usage のトークン数が無い", stopReason, usage: null }
  if (stopReason === "refusal") return { kind: "refused", stopReason, usage }
  if (stopReason === "max_tokens" || stopReason === "model_context_window_exceeded") return { kind: "malformed", detail: `答えが ${stopReason} で切れた`, stopReason, usage }
  const said = message.content.flatMap((block) => (isObject(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [])).join("")
  const value = parseJson(said)
  if (!isObject(value)) return { kind: "malformed", detail: "答えが JSON の object として読めない", stopReason, usage }
  const keys = Object.keys(value).sort()
  if (keys.join() !== "match,reason" || typeof value.match !== "boolean" || typeof value.reason !== "string") {
    return { kind: "malformed", detail: "答えのキーが、真偽の match と文字列の reason の2つでない", stopReason, usage }
  }
  return { kind: "answer", match: value.match, reason: mask(value.reason), stopReason, usage }
}

function pausedUntil(headers: Headers | undefined, now: number): number {
  const at = retryAfterAt(headers?.get("retry-after") ?? null, now)
  return at === null ? now + PAUSED_DEFAULT_MS : Math.min(Math.max(at, now), now + LIMITED_MAX_MS)
}

/** 上流の文は鍵を写し返しうる第三者の文なので入れない。決まった形の値と、ここで書いた文だけで組む */
function statusText(error: APIError): string {
  const type = typeof error.type === "string" && ERROR_TYPE.test(error.type) ? ` ${error.type}` : ""
  const id = typeof error.requestID === "string" && REQUEST_ID.test(error.requestID) ? ` (request-id ${error.requestID})` : ""
  return `AI の API が ${error.status}${type} を返した${id}`
}

function failureOf(error: unknown, sdk: typeof Anthropic, now: number, timedOut: boolean): JudgeAnswer {
  if (error instanceof sdk.APIUserAbortError || error instanceof sdk.APIConnectionTimeoutError) {
    return { kind: "retry", detail: timedOut || error instanceof sdk.APIConnectionTimeoutError ? "AI の API が時間内に答えなかった" : "判定を打ち切った" }
  }
  if (error instanceof sdk.APIConnectionError) return { kind: "retry", detail: "AI の API につながらなかった" }
  if (!(error instanceof sdk.APIError) || typeof error.status !== "number") {
    return { kind: "retry", detail: `AI の呼び出しが ${error instanceof Error ? error.name : typeof error} で失敗した` }
  }
  const status = error.status
  const detail = statusText(error)
  if (PAUSE_STATUSES.includes(status)) return { kind: "paused", until: pausedUntil(error.headers, now), detail }
  if (AUTH_STATUSES.includes(status)) return { kind: "broken", reason: "auth", detail }
  if ((status >= 500 && !UNSUPPORTED_STATUSES.includes(status)) || RETRY_STATUSES.includes(status)) return { kind: "retry", detail }
  return { kind: "broken", reason: "config", detail }
}

function readBody(response: Response, deadline: AbortSignal): Promise<Body> {
  if (deadline.aborted) return Promise.resolve({ ok: false })
  return new Promise((resolve) => {
    const stop = () => {
      resolve({ ok: false })
      response.body?.cancel().catch(() => {})
    }
    deadline.addEventListener("abort", stop, { once: true })
    response.text().then(
      (text) => resolve({ ok: true, text }),
      () => resolve({ ok: false }),
    ).finally(() => deadline.removeEventListener("abort", stop))
  })
}

/**
 * Anthropic の Messages API で判定する（docs/design/phase-5-ai.md の3.5、6.3、7.2）。
 * SDK は判定を初めて呼ぶときに読む。AI を使わない導入先と、判定の無い要求で読まずに済ませる
 */
export function anthropicJudge(ai: Ai, apiKey: string, fetch: HookDeps["fetch"], options: AnthropicOptions = {}): Judge {
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? JUDGE_TIMEOUT_MS
  const mask = masker({ ai: { key: apiKey } })
  let loaded: Promise<{ sdk: typeof Anthropic; client: Anthropic }> | null = null
  const load = () =>
    (loaded ??= import("@anthropic-ai/sdk").then(({ default: sdk }) => ({
      sdk,
      client: new sdk({
        apiKey,
        // 省くと ANTHROPIC_BASE_URL を読む
        baseURL: ai.baseUrl ?? ANTHROPIC_BASE_URL,
        maxRetries: 0,
        timeout: timeoutMs,
        fetch: (input, init) => fetch(input instanceof Request ? input.url : input.toString(), init ?? {}),
        // SDK のログは hookDeps の log を通らず、鍵を伏せない
        logLevel: "off",
        openTelemetry: false,
      }),
    })))

  async function judge(input: JudgeInput, signal: AbortSignal): Promise<JudgeAnswer> {
    const timer = AbortSignal.timeout(timeoutMs)
    const deadline = AbortSignal.any([signal, timer])
    let sdk: typeof Anthropic | null = null
    try {
      const loadedSdk = await load()
      sdk = loadedSdk.sdk
      const response = await loadedSdk.client.messages
        .create(
          {
            model: ai.model,
            max_tokens: MAX_OUTPUT_TOKENS,
            system: SYSTEM_PROMPT,
            messages: [{ role: "user", content: userPrompt(input) }],
            thinking: { type: "disabled" },
            output_config: { effort: "low", format: { type: "json_schema", schema: ANSWER_SCHEMA } },
          },
          { signal: deadline },
        )
        // fetch が返った後の本文の読み取りは SDK の時間の外になるので、本文は deadline の中で自分で読む
        .asResponse()
      const body = await readBody(response, deadline)
      if (!body.ok) return { kind: "retry", detail: timer.aborted ? "AI の API が時間内に本文を返さなかった" : "判定を打ち切った" }
      return answerOf(body.text, mask)
    } catch (error) {
      if (sdk === null) return { kind: "retry", detail: "AI の SDK を読めなかった" }
      const answer = failureOf(error, sdk, now(), timer.aborted)
      return "detail" in answer ? { ...answer, detail: mask(answer.detail) } : answer
    }
  }

  return { model: ai.model, judge }
}
