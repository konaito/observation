import type { Watch } from "../../../lib/settings"
import { PollError, type Poller } from "../../core/poll"
import type { Json, Observation } from "../../core/types"

export type WatchDeps = {
  targets: Record<string, { origin: string }>
  secrets: Record<string, Record<string, string>>
  fetch: (input: string, init: RequestInit) => Promise<Response>
  timeoutMs?: number
}

export type WatchSpec = Watch & { everyMinutes: number }

export const WATCH_SOURCE = "watch"
export const WATCH_TIMEOUT_MS = 10_000
export const WATCH_MAX_BODY_BYTES = 1024 * 1024
export const WATCH_MAX_PAYLOAD_BYTES = 64 * 1024
const RETRY_AFTER_DEFAULT_MS = 60 * 60_000

type Position = { hash: string; changes: number }

const SECRET = /\{\{secret\.([A-Za-z0-9_-]+)\}\}/g
const UNSAFE_HEADER_VALUE = /[^\x20-\x7e]/

const bytes = (text: string) => new TextEncoder().encode(text).length
const empty = (): Observation => ({ events: [], resources: [] })

function readPosition(position: string | null, id: string): Position | null {
  if (position === null) return null
  try {
    const p = JSON.parse(position) as Position
    if (typeof p.hash === "string" && Number.isSafeInteger(p.changes) && p.changes >= 0) return p
  } catch {}
  // 回数を0に戻すと、前に書いた <id>:1 と重なり、次の変化の Event が黙って捨てられる
  throw new Error(`watch ${id} の前回の位置が読めない`)
}

function fillHeaders(watch: WatchSpec, secrets: Record<string, string> | undefined): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json", "user-agent": "observation" }
  for (const [name, template] of Object.entries(watch.headers ?? {})) {
    const value = template.replace(SECRET, (_, key: string) => {
      if (!secrets || !Object.hasOwn(secrets, key)) throw new Error(`watch ${watch.id} の秘密の値 ${key} が HOOK_SECRETS の ${watch.target} に無い`)
      return secrets[key]
    })
    if (UNSAFE_HEADER_VALUE.test(value)) throw new Error(`watch ${watch.id} の header ${name} に使えない文字がある`)
    headers[name.toLowerCase()] = value
  }
  return headers
}

function retryAt(headers: Headers, now: number): number {
  const value = headers.get("retry-after")?.trim()
  if (!value) return now + RETRY_AFTER_DEFAULT_MS
  if (/^\d+$/.test(value)) return now + Number(value) * 1000
  const date = Date.parse(value)
  return Number.isNaN(date) ? now + RETRY_AFTER_DEFAULT_MS : date
}

// content-length は相手が名乗る値なので使わず、読んだ量で数える
async function readCapped(response: Response, max: number): Promise<string | null> {
  if (!response.body) return ""
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  const all = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    all.set(c, at)
    at += c.byteLength
  }
  return new TextDecoder().decode(all)
}

function pick(value: Json, select: string | undefined, id: string): Json {
  if (select === undefined) return value
  let at: Json = value
  for (const key of select.split(".")) {
    if (at !== null && typeof at === "object" && Object.hasOwn(at, key)) at = (at as Record<string, Json>)[key]
    else throw new Error(`watch ${id} の select ${select} が応答に無い`)
  }
  return at
}

// キーの順だけが違う応答を、変化に数えない
function canonical(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`
  return JSON.stringify(value)
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

// payload は Hook で別の宛先へ送れるので、どの宛先の秘密の値も残さない（6.2）
function maskedPayload(body: Json, secrets: WatchDeps["secrets"]): string | null {
  const values = Object.values(secrets)
    .flatMap((s) => Object.values(s))
    .filter((v) => v.length > 0)
    .sort((a, b) => b.length - a.length)
  let text = JSON.stringify(body)
  for (const v of values) text = text.replaceAll(v, "***").replaceAll(JSON.stringify(v).slice(1, -1), "***")
  if (bytes(text) > WATCH_MAX_PAYLOAD_BYTES) return null
  try {
    JSON.parse(text)
    return text
  } catch {
    return null
  }
}

async function fetchWithin(deps: WatchDeps, url: string, headers: Record<string, string>, id: string, timeoutMs: number, now: number): Promise<Json> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error(`watch ${id} の応答が ${timeoutMs / 1000} 秒で終わらない`))
    }, timeoutMs)
  })
  const read = async (): Promise<Json> => {
    let response: Response
    try {
      response = await deps.fetch(url, { method: "GET", headers, redirect: "manual", signal: controller.signal })
    } catch {
      throw new Error(`watch ${id} の宛先につながらない`)
    }
    const status = response.status
    if (response.type === "opaqueredirect" || status === 0 || (status >= 300 && status < 400)) {
      await response.body?.cancel()
      throw new Error(`watch ${id} の応答が転送（${status}）で、追わない`)
    }
    if (status === 429 || (status === 403 && response.headers.has("retry-after"))) {
      await response.body?.cancel()
      throw new PollError("limited", `watch ${id} の応答が ${status} で、時刻まで待つ`, retryAt(response.headers, now))
    }
    if (status < 200 || status >= 300) {
      await response.body?.cancel()
      throw new Error(`watch ${id} の応答が ${status}`)
    }
    let text: string | null
    try {
      text = await readCapped(response, WATCH_MAX_BODY_BYTES)
    } catch {
      throw new Error(`watch ${id} の応答の本文を読めない`)
    }
    if (text === null) throw new Error(`watch ${id} の応答が ${WATCH_MAX_BODY_BYTES} バイトを超えた`)
    try {
      return JSON.parse(text) as Json
    } catch {
      throw new Error(`watch ${id} の応答が JSON でない`)
    }
  }
  try {
    return await Promise.race([read(), deadline])
  } finally {
    clearTimeout(timer)
  }
}

export function watchPoller(watch: WatchSpec, deps: WatchDeps): Poller {
  const id = watch.id
  return {
    name: `${WATCH_SOURCE}:${id}`,
    everyMinutes: watch.everyMinutes,
    adapter: { id: WATCH_SOURCE },
    async poll(position, now) {
      const previous = readPosition(position, id)
      if (!Object.hasOwn(deps.targets, watch.target)) throw new Error(`watch ${id} の宛先 ${watch.target} が HOOK_TARGETS に無い`)
      const { origin } = deps.targets[watch.target]
      const url = URL.parse(`${origin}${watch.path}`)
      if (url?.origin !== origin) throw new Error(`watch ${id} の path が宛先の外を指す`)
      const secrets = Object.hasOwn(deps.secrets, watch.target) ? deps.secrets[watch.target] : undefined
      const body = await fetchWithin(deps, url.href, fillHeaders(watch, secrets), id, deps.timeoutMs ?? WATCH_TIMEOUT_MS, now)
      const hash = await sha256(canonical(pick(body, watch.select, id)))
      if (previous === null) return { observation: empty(), position: JSON.stringify({ hash, changes: 0 }) }
      if (previous.hash === hash) return { observation: empty(), position: JSON.stringify(previous) }
      const changes = previous.changes + 1
      return {
        observation: {
          events: [
            {
              type: `${WATCH_SOURCE}.changed`,
              dedupKey: `${id}:${changes}`,
              resourceExternalId: id,
              actor: null,
              occurredAt: now,
              before: { hash: previous.hash },
              after: { hash, changes },
              payload: maskedPayload(body, deps.secrets),
            },
          ],
          resources: [
            {
              type: WATCH_SOURCE,
              externalId: id,
              title: id,
              url: url.href,
              state: null,
              data: { target: watch.target, path: watch.path, select: watch.select ?? null, hash, changes },
              createdAt: null,
              updatedAt: now,
            },
          ],
        },
        position: JSON.stringify({ hash, changes }),
      }
    },
  }
}

export const watchPollers = (watches: WatchSpec[], deps: WatchDeps): Poller[] => watches.map((w) => watchPoller(w, deps))
