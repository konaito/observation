// /settings が読む値（docs/design/phase-6-dashboard.md の10章）。D1 は、ナビの1回のほかに1回の batch で読む
import { ENABLED_HOOKS_MAX } from "../../core/hooks/store"
import { isSecret, splitTemplate } from "../../core/hooks/template"
import type { Targets } from "../../core/hooks/types"
import { costCeiling, nanoUsd, type JudgeLimits } from "../../core/judge"
import { readUsage, type Usage } from "../../core/judgment"
import type { Executor, Json, Statement } from "../../core/types"
import { aiIn, type Ai } from "../../judges/settings"
import { sourcesIn } from "../../sources/kinds"
import type { WatchSpec } from "../../sources/watch/adapter"
import { listSources, type SourcesEnv } from "../sources-api"
import { together } from "./hooks"
import { hookSecretStates, secretPresence, type HookSecret, type SecretPresence, type SecretState } from "./secrets"

/** GET /api/sources の1件。method が webhook と push の state は、いつも active */
export type SourceRow = {
  id: string
  kind: string
  /** watch だけが持つ。設定の watches の id */
  name?: string
  method: "webhook" | "poll" | "push"
  state: "active" | "failing" | "stopped"
  scope?: { [key: string]: Json }
  retentionDays?: number
  lastRunAt?: string | null
  failures?: number
  lastError?: string | null
  stoppedReason?: string | null
  stoppedAt?: string | null
  lastEventAt: string | null
}

export type HookName = { id: string; name: string }
export type SecretRow = HookSecret & { state: SecretState; hooks: HookName[]; watches: string[] }
/** origin が null なのは、有効な Hook が使うのに、設定の targets に無い宛先 */
export type TargetRow = { name: string; origin: string | null; approval: boolean; hooks: HookName[]; watches: string[]; secrets: SecretRow[] }
/** optional は、無くても足りないものに入れない */
export type AccessRow = { key: "teamDomain" | "aud" | "mcp"; present: boolean; optional: boolean }
export type TokenRow = { key: "apiClientIds" | "hookClientIds" | "eventClients"; count: number }

/** limited は、次の1回を呼ぶと1日の上限を超えるとき。判定の段（src/core/judgment.ts）の RESERVE と同じ比べ方をする */
export type AiState = "ready" | "no-key" | "stopped" | "paused" | "limited"
export type AiView = { model: string; limits: JudgeLimits; usage: Usage; state: AiState }

export type Missing =
  | { kind: "source"; source: SourceRow }
  | { kind: "target"; target: TargetRow }
  | { kind: "hook-secret"; secret: SecretRow }
  | { kind: "secret"; secret: SecretPresence }
  | { kind: "ai-stopped"; reason: string; at: number }
  /** 有効な Hook が AI の判定を使うのに、設定に ai が無い */
  | { kind: "ai-settings"; hooks: HookName[] }
  | { kind: "access"; access: AccessRow }

export type SettingsView = {
  missing: Missing[]
  sources: SourceRow[]
  /** 設定に sources か watches があるか。github と、外から送れる source の行は、設定に無くても sources に入る */
  observing: boolean
  targets: TargetRow[]
  secrets: SecretPresence[]
  /** 設定に ai が無ければ null */
  ai: AiView | null
  access: AccessRow[]
  tokens: TokenRow[]
}

export type SettingsEnv = SourcesEnv & { CF_ACCESS_TEAM_DOMAIN?: string; CF_ACCESS_AUD?: string; CF_ACCESS_MCP_AUD?: string; AI_SETTINGS?: string; ACCESS_API_CLIENT_IDS?: string; ACCESS_HOOK_CLIENT_IDS?: string }

// 秘密の値は headers にだけ書ける（src/core/hooks/definition.ts）。CROSS JOIN の理由は hooks.tsx の CURRENT_VERSION と同じ
export const ENABLED_HOOKS: Statement = {
  sql: `SELECT h.id, json_extract(v.definition, '$.name') AS name, json_extract(v.definition, '$.action.target') AS target, json_extract(v.definition, '$.action.headers') AS headers,
  EXISTS (SELECT 1 FROM json_each(v.definition, '$.conditions') c WHERE json_extract(c.value, '$.judge') IS NOT NULL) AS judges
FROM hooks h CROSS JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version
WHERE h.enabled = 1 ORDER BY h.created_at, h.id LIMIT ${ENABLED_HOOKS_MAX}`,
  params: [],
}

type HookRow = HookName & { target: string; headers: string | null; judges: number }

const SECRET_PREFIX = "secret."

export const secretNames = (headers: Record<string, string>): string[] => [
  ...new Set(Object.values(headers).flatMap((value) => (splitTemplate(value) ?? []).flatMap(({ path }) => (path !== null && isSecret(path) ? [path.slice(SECRET_PREFIX.length)] : [])))),
]

const countOf = (list: string | undefined) => (list ?? "").split(",").filter((entry) => entry.trim() !== "").length

function targetRows(targets: Targets, hooks: HookRow[], watches: WatchSpec[], env: object): TargetRow[] {
  const uses = [
    ...hooks.map(({ id, name, target, headers }) => ({ target, hook: { id, name }, watch: null, secrets: secretNames(headers === null ? {} : JSON.parse(headers)) })),
    ...watches.map(({ id, target, headers }) => ({ target, hook: null, watch: id, secrets: secretNames(headers ?? {}) })),
  ]
  const stateOf = hookSecretStates(env)
  const users = (of: typeof uses) => ({ hooks: of.flatMap(({ hook }) => hook ?? []), watches: of.flatMap(({ watch }) => watch ?? []) })
  return [...new Set([...Object.keys(targets), ...uses.map(({ target }) => target)])].map((name) => {
    const here = uses.filter(({ target }) => target === name)
    const wanted = [...new Set(here.flatMap(({ secrets }) => secrets))].map((secret) => ({ target: name, name: secret }))
    const target = Object.hasOwn(targets, name) ? targets[name] : null
    return {
      name,
      origin: target?.origin ?? null,
      approval: target?.approval ?? false,
      ...users(here),
      secrets: wanted.map((secret) => ({ ...secret, state: stateOf(secret), ...users(here.filter(({ secrets }) => secrets.includes(secret.name))) })),
    }
  })
}

function aiState({ price, limits }: Ai, usage: Usage, key: SecretState): AiState {
  if (key !== "present") return "no-key"
  if (usage.stopped !== null) return "stopped"
  if (usage.pausedUntil !== null) return "paused"
  return usage.calls >= limits.callsPerDay || usage.costNusd + costCeiling(price) > nanoUsd(limits.usdPerDay) ? "limited" : "ready"
}

const lacking = ({ state, use }: SecretPresence) => use !== "unused" && (state === "malformed" || (state === "absent" && use === "needed"))

export async function readSettings(exec: Executor, env: SettingsEnv, targets: Targets, now: number): Promise<SettingsView> {
  const x = together(exec)
  const setting = aiIn(env)
  const [listed, [enabled], usage] = await Promise.all([listSources(x, env), x.batch([ENABLED_HOOKS]), setting && readUsage(x, now)])
  const hooks = enabled.rows as HookRow[]
  const sources = listed.sources as unknown as SourceRow[]
  const watches: WatchSpec[] = env.WATCHES ? JSON.parse(env.WATCHES) : []
  const rows = targetRows(targets, hooks, watches, env)
  const secrets = secretPresence(env)
  const access: AccessRow[] = [
    { key: "teamDomain", present: Boolean(env.CF_ACCESS_TEAM_DOMAIN), optional: false },
    { key: "aud", present: Boolean(env.CF_ACCESS_AUD), optional: false },
    { key: "mcp", present: Boolean(env.CF_ACCESS_MCP_AUD), optional: true },
  ]
  const ai = setting && usage && { model: setting.model, limits: setting.limits, usage, state: aiState(setting, usage, secrets.find(({ name }) => name === "AI_API_KEY")!.state) }
  const judging = hooks.filter(({ judges }) => judges === 1).map(({ id, name }) => ({ id, name }))
  return {
    missing: [
      ...sources.filter(({ state }) => state === "stopped").map((source): Missing => ({ kind: "source", source })),
      ...rows.filter(({ origin }) => origin === null).map((target): Missing => ({ kind: "target", target })),
      // 形が違うときは、HOOK_SECRETS の1行にまとめて出る
      ...rows.flatMap((row) => row.secrets.filter(({ state }) => state === "absent")).map((secret): Missing => ({ kind: "hook-secret", secret })),
      ...secrets.filter(lacking).map((secret): Missing => ({ kind: "secret", secret })),
      ...(ai?.usage.stopped ? [{ kind: "ai-stopped" as const, ...ai.usage.stopped }] : []),
      ...(ai === null && judging.length > 0 ? [{ kind: "ai-settings" as const, hooks: judging }] : []),
      ...access.filter(({ present, optional }) => !present && !optional).map((row): Missing => ({ kind: "access", access: row })),
    ],
    sources,
    observing: sourcesIn(env).length > 0 || watches.length > 0,
    targets: rows,
    secrets,
    ai,
    access,
    tokens: [
      { key: "apiClientIds", count: countOf(env.ACCESS_API_CLIENT_IDS) },
      { key: "hookClientIds", count: countOf(env.ACCESS_HOOK_CLIENT_IDS) },
      { key: "eventClients", count: countOf(env.ACCESS_EVENT_CLIENTS) },
    ],
  }
}
