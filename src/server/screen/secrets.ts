// 秘密の値があるかどうか（docs/design/phase-6-dashboard.md の10章）。値、長さ、先頭の文字を、このファイルの外へ返さない
import type { HookDeps } from "../../core/hooks/types"
import { readCredential } from "../../sources/credentials"
import { KINDS, sourcesIn } from "../../sources/kinds"
import { actionEnvName, actionVars, legacyNameUsed, type ActionField } from "../action-env"
import { hookDeps } from "../hook-env"
import { VISIBLE_ASCII } from "../judge-env"
import { labelOf } from "../action"

export type SecretState = "present" | "absent" | "malformed"
/** needed は無いと動かない。optional は無くても動くか、足りない名前を hookSecretStates が言う。unused は、いまの設定で使う所が無い */
export type SecretUse = "needed" | "optional" | "unused"
/** uses は使う所。error は、形のどこが違うかの文。legacy は、値が入っている前の名前 */
export type SecretPresence = { name: string; state: SecretState; use: SecretUse; uses: string[]; error: string | null; legacy?: string }
export type HookSecret = { target: string; name: string }

type Env = Record<string, unknown> & { SOURCES?: string }

const isSet = (env: Env, name: string) => typeof env[name] === "string" && env[name] !== ""
const stateIn = (env: Env, name: string): SecretState => (isSet(env, name) ? "present" : "absent")

const plain = (env: Env, name: string, used: boolean, uses: string, use: SecretUse = "needed"): SecretPresence => ({
  name,
  state: stateIn(env, name),
  use: used ? use : "unused",
  uses: used ? [uses] : [],
  error: null,
})

// hookDeps は、宛先が1つも無いと HOOK_SECRETS を読まない
const SOME_TARGET = JSON.stringify({ example: { origin: "https://example.com" } })

/** 形が違えば null。例外の文は、値を含まないと決まっている HOOK_SECRETS の形の説明でも、ここで捨てる */
function readHookSecrets(env: Env): HookDeps["secrets"] | null {
  try {
    return hookDeps({ DB: undefined as never, HOOK_TARGETS: SOME_TARGET, HOOK_SECRETS: env.HOOK_SECRETS as string | undefined }, {}).secrets
  } catch {
    return null
  }
}

function hookSecretsPresence(env: Env): SecretPresence {
  const used = isSet(env, "HOOK_TARGETS")
  const readable = readHookSecrets(env) !== null
  return {
    ...plain(env, "HOOK_SECRETS", used, "Hookとwatchesが送るheader", "optional"),
    ...(readable ? {} : { state: "malformed" as const, error: '{"<宛先>":{"<名前>":"<値>"}}の形のJSONにする。値は空でないASCIIの文字' }),
  }
}

export function aiKeyPresence(env: Env): SecretPresence {
  const key = env.AI_API_KEY
  const given = plain(env, "AI_API_KEY", isSet(env, "AI_SETTINGS"), "AIの判定")
  return given.state === "present" && !VISIBLE_ASCII.test(String(key)) ? { ...given, state: "malformed", error: "空白と改行の無いASCIIの文字で入れる" } : given
}

function sourceSecrets(env: Env): SecretPresence[] {
  const sources = sourcesIn(env)
  return [...new Set(Object.values(KINDS).map(({ secret }) => secret.name))].map((name) => {
    const users = sources.filter(({ kind }) => KINDS[kind].secret.name === name)
    const errors = users.flatMap(({ kind, credential }) => {
      const read = readCredential(env, KINDS[kind].secret, credential)
      return read.ok ? [] : [read.error]
    })
    const wrong = isSet(env, name) && errors.length > 0
    return {
      name,
      state: wrong ? "malformed" : stateIn(env, name),
      use: users.length > 0 ? "needed" : "unused",
      uses: users.map(({ id }) => `Source「${id}」`),
      error: wrong ? [...new Set(errors)].join("。") : null,
    }
  })
}

/** env.ts にある秘密の値の全部 */
export function secretPresence(env: object): SecretPresence[] {
  const e = env as Env
  const vars = actionVars(e)
  const connected = vars.url !== ""
  const handedOver = vars.hook !== ""
  const label = labelOf(e)
  const actionSecret = (field: ActionField, used: boolean, uses: string, use?: SecretUse): SecretPresence => {
    const legacy = legacyNameUsed(e, field)
    return { ...plain(e, actionEnvName(field), used, uses, use), ...(legacy ? { state: "present" as const, legacy } : {}) }
  }
  return [
    plain(e, "GITHUB_WEBHOOK_SECRET", true, "GitHubのwebhookの署名"),
    hookSecretsPresence(e),
    ...sourceSecrets(e),
    aiKeyPresence(e),
    ...(["clientId", "clientSecret", "token"] as const).map((field) => actionSecret(field, connected, handedOver ? "issueの画面でactionのrunとPRを読む" : `${label}ラベルと、issueの画面でrunとPRを読む`)),
    actionSecret("model", connected && !handedOver, `${label}ラベルのモデル。無ければactionの既定`, "optional"),
  ]
}

/** HOOK_SECRETS の形が違うときは、どの名前も malformed */
export function hookSecretStates(env: object): (secret: HookSecret) => SecretState {
  const secrets = readHookSecrets(env as Env)
  return ({ target, name }) => {
    if (secrets === null) return "malformed"
    return Object.hasOwn(secrets, target) && Object.hasOwn(secrets[target], name) ? "present" : "absent"
  }
}
