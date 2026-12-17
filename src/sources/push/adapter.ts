import type { Json, Observation, Rejection, SourceAdapter } from "../../core/types"
import { KINDS } from "../kinds"

export const PUSH_MAX_BYTES = 256 * 1024

// Worker が自分で書く Event の type の頭。Hook は type で当たるので、外から送った Event がこれらの Hook を動かさないようにする（Phase 2 の設計の10.4）。
// Source の種類と、Source が止まった知らせの source も同じ（Phase 4 の設計の3.2）。
// manual. は人が自分の Event に使っているので、画面が書く manual.relation. だけを断る（Phase 6 の設計の12章）
export const RESERVED_TYPE_HEADS: readonly string[] = ["github", "schedule", "watch", "hook", "execution", "intervention", "judgment", ...Object.keys(KINDS), "source", "manual.relation."]

type JsonObject = { [key: string]: Json }

export type PushResource = { type: string; externalId: string; title: string | null; url: string | null; state: string | null; data: JsonObject }

export type PushAccepted = {
  type: string
  deduplicationKey: string
  occurredAt: number | null
  actor: string | null
  resource: PushResource | null
  after: JsonObject | null
  payload: JsonObject | null
  causedBy: string | null
}

export type Problem = { path: string; message: string }

const EVENT_KEYS = ["type", "deduplicationKey", "occurredAt", "actor", "resource", "after", "payload", "causedBy"]
const RESOURCE_KEYS = ["type", "externalId", "title", "url", "state", "data"]
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/

const reject = (status: number, body: JsonObject): { ok: false; rejection: Rejection } => ({ ok: false, rejection: { status, body } })

export const TOO_LARGE: Rejection = { status: 413, body: { error: "too large" } }

const invalid = (problems: Problem[]): Rejection => ({ status: 400, body: { error: "invalid event", details: problems } })

export const unknownCause = (): Rejection => invalid([{ path: "causedBy", message: "no such execution" }])

const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value)

export function acceptBeforeBody(headers: Headers): { ok: true } | { ok: false; rejection: Rejection } {
  if (headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return reject(415, { error: "content-type must be application/json" })
  return { ok: true }
}

const prefixOf = (head: string) => (head.endsWith(".") ? head : `${head}.`)

export function reservedTypePrefix(type: string): string | null {
  const lower = type.toLowerCase()
  const head = RESERVED_TYPE_HEADS.find((head) => lower === head || lower.startsWith(prefixOf(head)))
  return head === undefined ? null : prefixOf(head)
}

function checkKeys(value: JsonObject, allowed: string[], at: string, problems: Problem[]): void {
  for (const key of Object.keys(value)) {
    if (allowed.includes(key)) continue
    const path = at ? `${at}.${key}` : key
    problems.push({ path, message: !at && key === "source" ? "source is set by the service token, not by the body" : "unknown key" })
  }
}

function checkResource(value: unknown, problems: Problem[]): PushResource | null {
  if (value === undefined || value === null) return null
  if (!isObject(value)) {
    problems.push({ path: "resource", message: "must be an object" })
    return null
  }
  checkKeys(value, RESOURCE_KEYS, "resource", problems)
  const text = (key: string, required: boolean): string | null => {
    const v = value[key]
    if (v === undefined || v === null) {
      if (required) problems.push({ path: `resource.${key}`, message: "is required" })
      return null
    }
    if (typeof v !== "string" || (required && v === "")) {
      problems.push({ path: `resource.${key}`, message: required ? "must be a non-empty string" : "must be a string or null" })
      return null
    }
    return v
  }
  const type = text("type", true)
  const externalId = text("externalId", true)
  const title = text("title", false)
  const url = text("url", false)
  const state = text("state", false)
  if (url !== null && !["http:", "https:"].includes(URL.parse(url)?.protocol ?? "")) problems.push({ path: "resource.url", message: "must be an absolute http or https URL" })
  const data = value.data ?? {}
  if (!isObject(data)) problems.push({ path: "resource.data", message: "must be an object" })
  if (type === null || externalId === null || !isObject(data)) return null
  return { type, externalId, title, url, state, data }
}

export function checkPushEvent(value: unknown): { ok: true; value: PushAccepted } | { ok: false; problems: Problem[] } {
  if (!isObject(value)) return { ok: false, problems: [{ path: "", message: "must be a JSON object" }] }
  const problems: Problem[] = []
  checkKeys(value, EVENT_KEYS, "", problems)

  const required = (key: string): string | null => {
    const v = value[key]
    if (typeof v === "string" && v !== "") return v
    problems.push({ path: key, message: v === undefined ? "is required" : "must be a non-empty string" })
    return null
  }
  const optionalText = (key: string): string | null => {
    const v = value[key]
    if (v === undefined || v === null) return null
    if (typeof v === "string") return v
    problems.push({ path: key, message: "must be a string or null" })
    return null
  }
  const optionalObject = (key: string): JsonObject | null => {
    const v = value[key]
    if (v === undefined || v === null) return null
    if (isObject(v)) return v
    problems.push({ path: key, message: "must be an object or null" })
    return null
  }

  const type = required("type")
  const prefix = type === null ? null : reservedTypePrefix(type)
  if (prefix !== null) problems.push({ path: "type", message: `the "${prefix}" prefix is reserved for events the Worker writes` })
  const deduplicationKey = required("deduplicationKey")

  let occurredAt: number | null = null
  const time = optionalText("occurredAt")
  if (time !== null) {
    const ms = Date.parse(time)
    if (!ISO_TIME.test(time) || !Number.isFinite(ms)) problems.push({ path: "occurredAt", message: "must be an ISO 8601 time with a time zone, such as 2026-12-16T00:00:00Z" })
    else occurredAt = ms
  }

  const actor = optionalText("actor")
  const resource = checkResource(value.resource, problems)
  const after = optionalObject("after")
  const payload = optionalObject("payload")

  let causedBy: string | null = null
  if (value.causedBy !== undefined && value.causedBy !== null) {
    if (typeof value.causedBy === "string" && value.causedBy !== "") causedBy = value.causedBy
    else problems.push({ path: "causedBy", message: "must be an execution id string or null" })
  }

  if (problems.length > 0 || type === null || deduplicationKey === null) return { ok: false, problems }
  return { ok: true, value: { type, deduplicationKey, occurredAt, actor, resource, after, payload, causedBy } }
}

export function normalizePush(accepted: PushAccepted, receivedAt: number): Observation {
  const occurredAt = accepted.occurredAt ?? receivedAt
  const { resource } = accepted
  return {
    events: [
      {
        type: accepted.type,
        dedupKey: accepted.deduplicationKey,
        resourceExternalId: resource?.externalId ?? null,
        actor: accepted.actor,
        occurredAt,
        before: null,
        after: accepted.after,
        payload: accepted.payload === null ? null : JSON.stringify(accepted.payload),
        ...(accepted.causedBy !== null && { causedBy: accepted.causedBy }),
      },
    ],
    // 遅れて届いた古い Event が、新しい Event の書いた状態を上書きしないよう、Event の時刻を Resource の更新時刻にする
    resources: resource === null ? [] : [{ ...resource, createdAt: null, updatedAt: occurredAt }],
  }
}

// source は送り手のトークンごとに決まる（access.eventClients）。本文では名乗れない
export function pushAdapter(source: string): SourceAdapter<unknown, PushAccepted> {
  return {
    id: source,
    async accept(request) {
      const before = acceptBeforeBody(request.headers)
      if (!before.ok) return before
      if (new TextEncoder().encode(request.body).length > PUSH_MAX_BYTES) return { ok: false, rejection: TOO_LARGE }
      let parsed: unknown
      try {
        parsed = JSON.parse(request.body)
      } catch {
        return reject(400, { error: "bad json" })
      }
      const checked = checkPushEvent(parsed)
      if (!checked.ok) return { ok: false, rejection: invalid(checked.problems) }
      return { ok: true, value: checked.value }
    },
    normalize(accepted, _env, receivedAt) {
      return normalizePush(accepted, receivedAt)
    },
  }
}
