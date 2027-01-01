import { FIELDS_MAX, FIELDS_MAX_BYTES, promptBytes, QUESTION_MAX_CHARS } from "../judge"
import type { Json } from "../types"
import { nextRun, SCHEDULE_TYPE } from "./schedule"
import { byteLength, isSecret, pathProblem, splitTemplate, UNTRUSTED_HEADER } from "./template"
import { NOTIFY_UNSET } from "./notify"
import type { HookDefinition, HttpAction, Notify, Op, RunState, Targets } from "./types"

export type DefinitionError = { path: string; message: string }

const DEFINITION_MAX_BYTES = 16 * 1024
const CONDITIONS_MAX = 20
const EVENT_TYPES_MAX = 10
export const DELAY_MAX_MINUTES = 30 * 24 * 60
const SCHEDULE_MIN_INTERVAL = 5 * 60_000
const SCHEDULE_RUNS_CHECKED = 10
const STATE_PATHS_MAX = 5
const ARTIFACT_URLS_MAX = 10
const COOLDOWN_MAX_MINUTES = 24 * 60

const OPS: readonly Op[] = ["eq", "in", "contains", "gt", "gte", "lt", "lte", "exists", "empty"]
const METHODS: readonly HttpAction["method"][] = ["GET", "POST", "PUT", "PATCH", "DELETE"]
const REFUSED_HEADERS = ["host", "content-length", "cookie", UNTRUSTED_HEADER]
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const SECRET_PATH = /^secret\.[\w-]+$/
const TRACKED_STATES: readonly Exclude<RunState, "unknown">[] = ["queued", "running", "needs_input", "succeeded", "failed", "cancelled"]
const RUN_ID = "run.id"
const JUDGMENT_PATH = "judgment.match"

const VALUES = [
  ...["id", "type", "source", "deduplicationKey", "resourceId", "actor", "occurredAt", "receivedAt"].map((n) => `event.${n}`),
  ...["id", "type", "externalId", "title", "url", "state", "createdAt", "updatedAt"].map((n) => `resource.${n}`),
]
const TREES = ["event.before", "event.after", "event.payload", "resource.data", "resource.detail"]
const HOOK_VALUES = ["hook.id", "hook.name", "execution.id"]

const isPath = (path: string) => !/[{}\s]/.test(path) && !path.split(".").includes("")
const isReadable = (path: string) =>
  isPath(path) && (VALUES.includes(path) || TREES.some((t) => path === t || path.startsWith(`${t}.`)))

function scheduleProblem(cron: string, timezone: string): string | null {
  if (cron.trim().split(/\s+/).length !== 5) return "cron は、分、時、日、月、曜日の5つで書く"
  try {
    let at = nextRun(cron, timezone, Date.now())
    if (at === null) return "次に動く時刻が無い"
    for (let i = 0; i < SCHEDULE_RUNS_CHECKED; i++) {
      const next = nextRun(cron, timezone, at)
      if (next === null) return null
      if (next - at < SCHEDULE_MIN_INTERVAL) return "間隔は5分以上にする"
      at = next
    }
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** action を省いた定義は、既定の通知先へ知らせる短い形として保存する */
export function parseDefinition(input: unknown, targets: Targets, notify: Notify | null | undefined): { ok: true; value: HookDefinition } | { ok: false; errors: DefinitionError[] } {
  const errors: DefinitionError[] = []
  const fail = (path: string, message: string) => void errors.push({ path, message })
  const under = (at: string, key: string | number) => (at === "" ? String(key) : `${at}.${key}`)

  const object = (value: unknown, at: string, keys: string[]): Record<string, unknown> | null => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      fail(at, "オブジェクトにする")
      return null
    }
    for (const key of Object.keys(value)) if (!keys.includes(key)) fail(under(at, key), "知らないキー")
    return value as Record<string, unknown>
  }
  const integer = (value: unknown, at: string, min: number, max: number) => {
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) fail(at, `${min} から ${max} の整数にする`)
  }
  const filled = (value: unknown, at: string): value is string => {
    if (typeof value === "string" && value.trim() !== "") return true
    fail(at, "空でない文字列にする")
    return false
  }

  const trigger = (value: unknown, at: string) => {
    const t = object(value, at, ["event", "delayMinutes", "schedule"])
    if (!t) return
    if ((t.event === undefined) === (t.schedule === undefined)) return fail(at, "event と schedule のどちらか1つを書く")
    if (t.schedule !== undefined) {
      if (t.delayMinutes !== undefined) fail(under(at, "delayMinutes"), "schedule とは同時に書けない")
      const s = object(t.schedule, under(at, "schedule"), ["cron", "timezone"])
      if (!s) return
      const [cron, timezone] = [filled(s.cron, under(at, "schedule.cron")), filled(s.timezone, under(at, "schedule.timezone"))]
      const problem = cron && timezone ? scheduleProblem(s.cron as string, s.timezone as string) : null
      if (problem) fail(under(at, "schedule"), problem)
      return
    }
    const types = Array.isArray(t.event) ? t.event : [t.event]
    if (types.length < 1 || types.length > EVENT_TYPES_MAX) fail(under(at, "event"), `1 から ${EVENT_TYPES_MAX} 個にする`)
    types.forEach((type, i) => {
      const where = Array.isArray(t.event) ? under(at, `event.${i}`) : under(at, "event")
      if (filled(type, where) && type === SCHEDULE_TYPE) fail(where, "時刻で動かすときは trigger.schedule を書く")
    })
    if (t.delayMinutes !== undefined) integer(t.delayMinutes, under(at, "delayMinutes"), 1, DELAY_MAX_MINUTES)
  }

  const judge = (c: Record<string, unknown>, at: string, inAny: boolean) => {
    if (inAny) fail(under(at, "judge"), "any の中には書けない")
    if (c.path !== JUDGMENT_PATH) fail(under(at, "path"), `judge を書く条件は ${JUDGMENT_PATH} にする`)
    if (c.op !== "eq") fail(under(at, "op"), "judge を書く条件は eq にする")
    if (c.value !== true) fail(under(at, "value"), "judge を書く条件は true にする")
    for (const key of ["not", "ignoreCase"]) if (c[key] !== undefined) fail(under(at, key), "judge を書く条件には書けない")
    const j = object(c.judge, under(at, "judge"), ["question", "fields"])
    if (!j) return
    if (filled(j.question, under(at, "judge.question")) && [...j.question].length > QUESTION_MAX_CHARS) fail(under(at, "judge.question"), `${QUESTION_MAX_CHARS} 文字までにする`)
    const [fields, where] = [j.fields, under(at, "judge.fields")]
    if (!Array.isArray(fields) || fields.length === 0 || fields.length > FIELDS_MAX) return fail(where, `1 から ${FIELDS_MAX} 個の path の配列にする`)
    fields.forEach((path: unknown, i) => {
      if (typeof path !== "string" || !isReadable(path)) fail(under(where, i), "event. か resource. の、読める値にする")
      else if (fields.indexOf(path) !== i) fail(under(where, i), `${path} は2回書いてある`)
    })
    if (promptBytes(fields) > FIELDS_MAX_BYTES) fail(where, `path は、合わせて ${FIELDS_MAX_BYTES} バイトまでにする`)
  }

  const condition = (value: unknown, at: string, inAny = false) => {
    const c = object(value, at, ["path", "op", "value", "not", "ignoreCase", "judge"])
    if (!c) return
    if (c.judge !== undefined) return judge(c, at, inAny)
    if (typeof c.path !== "string" || !isReadable(c.path)) fail(under(at, "path"), "event. か resource. の、読める値にする")
    for (const key of ["not", "ignoreCase"]) if (c[key] !== undefined && typeof c[key] !== "boolean") fail(under(at, key), "true か false にする")
    const where = under(at, "value")
    switch (c.op as Op) {
      case "exists":
      case "empty":
        if (c.value !== undefined) fail(where, `${c.op} には書けない`)
        return
      case "eq":
      case "contains":
        if (c.value === undefined) fail(where, "必ず書く")
        return
      case "in":
        if (!Array.isArray(c.value)) fail(where, "配列にする")
        return
      case "gt":
      case "gte":
      case "lt":
      case "lte":
        if (typeof c.value !== "number" && typeof c.value !== "string") fail(where, "数か文字列にする")
        return
      default:
        fail(under(at, "op"), `${OPS.join("、")} のどれかにする`)
    }
  }

  const conditions = (value: unknown, at: string) => {
    if (!Array.isArray(value)) return fail(at, "配列にする")
    let count = 0
    const judged: string[] = []
    const judging = (c: unknown) => typeof c === "object" && c !== null && Object.hasOwn(c, "judge")
    value.forEach((group: unknown, i) => {
      const where = under(at, i)
      if (typeof group !== "object" || group === null || !Object.hasOwn(group, "any")) {
        count += 1
        if (judging(group)) judged.push(where)
        return condition(group, where)
      }
      const any = object(group, where, ["any"])?.any
      if (!Array.isArray(any) || any.length === 0) return fail(under(where, "any"), "1つ以上の条件の配列にする")
      count += any.length
      any.forEach((c: unknown, k) => condition(c, under(where, `any.${k}`), true))
    })
    if (count > CONDITIONS_MAX) fail(at, `条件は ${CONDITIONS_MAX} 個までにする`)
    for (const where of judged.slice(1)) fail(under(where, "judge"), "judge を書く条件は、1つの Hook に1つだけにする")
  }

  const template = (text: string, at: string, secrets: boolean) => {
    const pieces = splitTemplate(text)
    if (!pieces) return fail(at, "差し込みは {{event.after.title}} の形で書く")
    for (const { path } of pieces) {
      if (path === null) continue
      if (isSecret(path) ? !secrets : !isReadable(path) && !HOOK_VALUES.includes(path)) fail(at, isSecret(path) ? "{{secret.<名前>}} は path と headers にだけ書ける" : `{{${path}}} は読める値でない`)
      else if (isSecret(path) && !SECRET_PATH.test(path)) fail(at, "秘密の値の名前は、英数字、_、- にする")
    }
  }

  const body = (node: Json, at: string): void => {
    if (typeof node === "string") return template(node, at, false)
    if (typeof node !== "object" || node === null) return
    for (const [key, value] of Object.entries(node)) {
      if (key.includes("{{")) fail(under(at, key), "キーには差し込めない")
      body(value, under(at, key))
    }
  }

  const headers = (value: unknown, at: string) => {
    const h = object(value, at, Object.keys(value ?? {}))
    for (const [name, text] of Object.entries(h ?? {})) {
      const where = under(at, name)
      if (!HEADER_NAME.test(name)) fail(where, "header の名前に使えない文字がある")
      if (REFUSED_HEADERS.includes(name.toLowerCase())) fail(where, `${REFUSED_HEADERS.join("、")} は書けない`)
      if (typeof text !== "string") fail(where, "文字列にする")
      else if (/[\u0000-\u001f\u007f]/.test(text)) fail(where, "改行と制御文字は書けない")
      else template(text, where, true)
    }
  }

  const requestPath = (value: unknown, at: string): value is string => {
    if (typeof value !== "string") {
      fail(at, "文字列にする")
      return false
    }
    const problem = pathProblem(value.replace(/\{\{[^{}]*\}\}/g, "x"))
    if (problem) fail(at, problem)
    return true
  }

  const track = (value: unknown, at: string) => {
    const t = object(value, at, ["id", "path", "state", "states", "url", "artifactUrls", "question", "error", "errorCode", "retryAt"])
    if (!t) return
    const place = (v: unknown, where: string) => {
      if (typeof v !== "string" || !isPath(v)) fail(where, "応答の中の場所を run.id の形で書く")
    }
    const places = (v: unknown[], where: string, min: number, max: number) => {
      if (v.length < min || v.length > max) fail(where, `${min} から ${max} 個にする`)
      v.forEach((p, i) => place(p, under(where, i)))
    }

    place(t.id, under(at, "id"))
    if (requestPath(t.path, under(at, "path"))) {
      const inserted = splitTemplate(t.path)?.flatMap((p) => (p.path === null ? [] : [p.path]))
      if (!inserted?.includes(RUN_ID) || inserted.some((p) => p !== RUN_ID)) fail(under(at, "path"), `{{${RUN_ID}}} を1つ以上書く。ほかの値は差し込めない`)
    }
    if (Array.isArray(t.state)) places(t.state, under(at, "state"), 1, STATE_PATHS_MAX)
    else place(t.state, under(at, "state"))

    const states = object(t.states, under(at, "states"), [...TRACKED_STATES])
    const seen = new Map<string, string>()
    for (const state of states ? TRACKED_STATES : []) {
      const where = under(at, `states.${state}`)
      const given = states?.[state]
      if (given === undefined) {
        if (state === "succeeded" || state === "failed") fail(where, "必ず書く")
        continue
      }
      if (!Array.isArray(given) || given.length === 0) {
        fail(where, "1つ以上の文字列の配列にする")
        continue
      }
      given.forEach((v: unknown, i) => {
        if (!filled(v, under(where, i))) return
        const before = seen.get(v)
        if (before !== undefined) fail(under(where, i), `${v} は ${before} にも書いてある`)
        else seen.set(v, state)
      })
    }

    for (const key of ["url", "question", "error", "errorCode", "retryAt"]) if (t[key] !== undefined) place(t[key], under(at, key))
    if (t.artifactUrls !== undefined) {
      if (Array.isArray(t.artifactUrls)) places(t.artifactUrls, under(at, "artifactUrls"), 0, ARTIFACT_URLS_MAX)
      else fail(under(at, "artifactUrls"), "配列にする")
    }
  }

  const notifyAction = (a: Record<string, unknown>, at: string) => {
    for (const key of Object.keys(a)) if (key !== "type" && key !== "content") fail(under(at, key), "知らないキー。type が notify のときに書けるのは content だけ")
    if (!notify) fail(at, `${NOTIFY_UNSET}ので、type notify は使えない。observation.config.json に notify を書くか、type http で書く`)
    if (a.content !== undefined && filled(a.content, under(at, "content"))) template(a.content, under(at, "content"), false)
  }

  const action = (value: unknown, at: string) => {
    if (typeof value === "object" && value !== null && (value as { type?: unknown }).type === "notify") return notifyAction(value as Record<string, unknown>, at)
    const a = object(value, at, ["type", "target", "method", "path", "headers", "body", "acceptStatus", "track"])
    if (!a) return
    if (a.type !== "http") fail(under(at, "type"), "http か notify にする")
    if (typeof a.target !== "string" || !Object.hasOwn(targets, a.target)) fail(under(at, "target"), "設定の targets にある名前にする")
    if (!METHODS.includes(a.method as HttpAction["method"])) fail(under(at, "method"), `${METHODS.join("、")} のどれかにする`)
    if (requestPath(a.path, under(at, "path"))) template(a.path, under(at, "path"), true)
    if (a.headers !== undefined) headers(a.headers, under(at, "headers"))
    if (a.body !== undefined) body(a.body as Json, under(at, "body"))
    // fetch は、body の付いた GET を例外にする（https://fetch.spec.whatwg.org/#dom-request）
    if (a.method === "GET" && a.body !== undefined) fail(under(at, "body"), "GET には書けない")
    if (a.acceptStatus !== undefined) {
      if (!Array.isArray(a.acceptStatus)) fail(under(at, "acceptStatus"), "配列にする")
      else a.acceptStatus.forEach((s, i) => integer(s, under(at, `acceptStatus.${i}`), 200, 599))
    }
    if (a.track !== undefined) track(a.track, under(at, "track"))
  }

  const policy = (value: unknown, at: string, tracked: boolean) => {
    const p = object(value, at, ["maxPerHour", "maxAttempts", "approval", "review", "cooldownMinutes", "stopOnRunFailures"])
    if (!p) return
    if (p.maxPerHour !== undefined) integer(p.maxPerHour, under(at, "maxPerHour"), 1, 300)
    if (p.maxAttempts !== undefined) integer(p.maxAttempts, under(at, "maxAttempts"), 1, 3)
    for (const key of ["approval", "review", "stopOnRunFailures"]) if (p[key] !== undefined && typeof p[key] !== "boolean") fail(under(at, key), "true か false にする")
    for (const key of ["review", "stopOnRunFailures"]) if (p[key] === true && !tracked) fail(under(at, key), "action.track の無い定義には書けない")
    if (p.cooldownMinutes !== undefined) integer(p.cooldownMinutes, under(at, "cooldownMinutes"), 1, COOLDOWN_MAX_MINUTES)
  }

  const text = JSON.stringify(input) ?? "null"
  if (byteLength(text) > DEFINITION_MAX_BYTES) return { ok: false, errors: [{ path: "", message: `定義は ${DEFINITION_MAX_BYTES} バイトまでにする` }] }
  const value: unknown = JSON.parse(text)
  const d = object(value, "", ["name", "trigger", "conditions", "action", "policy"])
  if (d) {
    filled(d.name, "name")
    trigger(d.trigger, "trigger")
    conditions(d.conditions, "conditions")
    if (d.action === undefined) d.action = { type: "notify" }
    action(d.action, "action")
    if (d.policy !== undefined) policy(d.policy, "policy", (d.action as { track?: unknown } | null | undefined)?.track !== undefined)
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: value as HookDefinition }
}
