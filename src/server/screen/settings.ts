// /settings が読む値（docs/design/phase-6-dashboard.md の10章）。D1 は、ナビの1回のほかに1回の batch で読む
import { ENABLED_HOOKS_MAX } from "../../core/hooks/store"
import { isSecret, splitTemplate } from "../../core/hooks/template"
import type { Targets } from "../../core/hooks/types"
import type { Executor, Json, Statement } from "../../core/types"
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
export type AccessRow = { key: "teamDomain" | "aud"; present: boolean }
export type TokenRow = { key: "apiClientIds" | "hookClientIds" | "eventClients"; count: number }

export type Missing =
  | { kind: "source"; source: SourceRow }
  | { kind: "target"; target: TargetRow }
  | { kind: "hook-secret"; secret: SecretRow }
  | { kind: "secret"; secret: SecretPresence }
  | { kind: "access"; access: AccessRow }

export type SettingsView = {
  missing: Missing[]
  sources: SourceRow[]
  /** 設定に sources か watches があるか。github と、外から送れる source の行は、設定に無くても sources に入る */
  observing: boolean
  targets: TargetRow[]
  secrets: SecretPresence[]
  access: AccessRow[]
  tokens: TokenRow[]
}

export type SettingsEnv = SourcesEnv & { CF_ACCESS_TEAM_DOMAIN?: string; CF_ACCESS_AUD?: string; ACCESS_API_CLIENT_IDS?: string; ACCESS_HOOK_CLIENT_IDS?: string }

// 秘密の値は headers にだけ書ける（src/core/hooks/definition.ts）。CROSS JOIN の理由は hooks.tsx の CURRENT_VERSION と同じ
export const ENABLED_HOOKS: Statement = {
  sql: `SELECT h.id, json_extract(v.definition, '$.name') AS name, json_extract(v.definition, '$.action.target') AS target, json_extract(v.definition, '$.action.headers') AS headers
FROM hooks h CROSS JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version
WHERE h.enabled = 1 ORDER BY h.created_at, h.id LIMIT ${ENABLED_HOOKS_MAX}`,
  params: [],
}

type HookRow = HookName & { target: string; headers: string | null }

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

const lacking = ({ state, use }: SecretPresence) => use !== "unused" && (state === "malformed" || (state === "absent" && use === "needed"))

export async function readSettings(exec: Executor, env: SettingsEnv, targets: Targets): Promise<SettingsView> {
  const x = together(exec)
  const [listed, [hooks]] = await Promise.all([listSources(x, env), x.batch([ENABLED_HOOKS])])
  const sources = listed.sources as unknown as SourceRow[]
  const watches: WatchSpec[] = env.WATCHES ? JSON.parse(env.WATCHES) : []
  const rows = targetRows(targets, hooks.rows as HookRow[], watches, env)
  const secrets = secretPresence(env)
  const access: AccessRow[] = [
    { key: "teamDomain", present: Boolean(env.CF_ACCESS_TEAM_DOMAIN) },
    { key: "aud", present: Boolean(env.CF_ACCESS_AUD) },
  ]
  return {
    missing: [
      ...sources.filter(({ state }) => state === "stopped").map((source): Missing => ({ kind: "source", source })),
      ...rows.filter(({ origin }) => origin === null).map((target): Missing => ({ kind: "target", target })),
      // 形が違うときは、HOOK_SECRETS の1行にまとめて出る
      ...rows.flatMap((row) => row.secrets.filter(({ state }) => state === "absent")).map((secret): Missing => ({ kind: "hook-secret", secret })),
      ...secrets.filter(lacking).map((secret): Missing => ({ kind: "secret", secret })),
      ...access.filter(({ present }) => !present).map((row): Missing => ({ kind: "access", access: row })),
    ],
    sources,
    observing: sourcesIn(env).length > 0 || watches.length > 0,
    targets: rows,
    secrets,
    access,
    tokens: [
      { key: "apiClientIds", count: countOf(env.ACCESS_API_CLIENT_IDS) },
      { key: "hookClientIds", count: countOf(env.ACCESS_HOOK_CLIENT_IDS) },
      { key: "eventClients", count: countOf(env.ACCESS_EVENT_CLIENTS) },
    ],
  }
}
