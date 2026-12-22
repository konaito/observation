import { masker } from "../core/hooks/template"
import type { HookDeps, Notify, SourceReader, Targets } from "../core/hooks/types"
import { aiBoundaries, sourceBoundaries } from "../sources/boundaries"
import { judgeSettings } from "./judge-env"

/** HOOK_SECRETS、AI_API_KEY、DEV_NO_AUTH のほかは、lib/settings.ts が設定から作る文字列。設定に無ければ空 */
export type HookEnv = { DB: D1Database; HOOK_TARGETS?: string; HOOK_NOTIFY?: string; HOOK_SECRETS?: string; WATCHES?: string; SOURCES?: string; ACCESS_EVENT_CLIENTS?: string; AI_SETTINGS?: string; AI_API_KEY?: string; DEV_NO_AUTH?: string; REPO_ALIASES?: string }

type Secrets = HookDeps["secrets"]

const SECRETS_SHAPE = 'HOOK_SECRETS は {"<宛先>":{"<名前>":"<値>"}} の形の JSON にする。値は空でない ASCII の文字'
const HEADER_VALUE = /^[\x20-\x7e]+$/

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** 読めなければ null。JSON.parse の例外は文に入力の一部を含むので、外へ出さない */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** Hook が書く名前で引くので、constructor のような継承した名前が当たらないよう、prototype の無い表にする */
function table<T>(entries: [string, T][]): Record<string, T> {
  return Object.assign(Object.create(null), Object.fromEntries(entries))
}

function readTargets(text: string | undefined, allowHttp: boolean): Targets {
  if (!text) return table([])
  const parsed = parseJson(text)
  if (!isObject(parsed)) throw new Error('HOOK_TARGETS は {"<宛先>":{"origin":"https://..."}} の形の JSON にする')
  return table(
    Object.entries(parsed).map(([name, target]) => {
      const origin = isObject(target) && typeof target.origin === "string" ? target.origin : ""
      const url = URL.parse(origin)
      if (url?.origin !== origin || !(url.protocol === "https:" || (allowHttp && url.protocol === "http:"))) throw new Error(`HOOK_TARGETS の ${name} の origin は https:// とホスト名だけにする`)
      const approval = isObject(target) ? target.approval : undefined
      if (approval === undefined) return [name, { origin }]
      if (typeof approval !== "boolean") throw new Error(`HOOK_TARGETS の ${name} の approval は true か false にする`)
      return [name, { origin, approval }]
    }),
  )
}

// targets だけを空にして全部を止めたときに、tick と API が落ちないよう、宛先の無い既定の通知先は無いものとして扱う
function readNotify(text: string | undefined, targets: Targets): Notify | null {
  if (!text) return null
  const parsed = parseJson(text)
  if (!isObject(parsed) || parsed.kind !== "discord" || typeof parsed.target !== "string" || (parsed.site !== undefined && typeof parsed.site !== "string")) {
    throw new Error('HOOK_NOTIFY は {"kind":"discord","target":"<宛先>"} の形の JSON にする')
  }
  if (!Object.hasOwn(targets, parsed.target)) return null
  return { kind: "discord", target: parsed.target, ...(parsed.site === undefined ? {} : { site: parsed.site as string }) }
}

function readSecrets(text: string | undefined): Secrets {
  if (!text) return table([])
  const parsed = parseJson(text)
  if (!isObject(parsed)) throw new Error(SECRETS_SHAPE)
  return table(
    Object.entries(parsed).map(([target, values]) => {
      if (!isObject(values)) throw new Error(SECRETS_SHAPE)
      return [
        target,
        table(
          Object.entries(values).map(([name, value]) => {
            if (typeof value !== "string" || !HEADER_VALUE.test(value)) throw new Error(SECRETS_SHAPE)
            return [name, value]
          }),
        ),
      ]
    }),
  )
}

export function hookDeps(env: HookEnv, readers: Record<string, SourceReader>): HookDeps {
  // 手元の偽の宛先は http://127.0.0.1 で立つ
  const targets = readTargets(env.HOOK_TARGETS, env.DEV_NO_AUTH === "1")
  // 宛先が無ければ何も送らない。targets を空にして全部を止めるときに、HOOK_SECRETS の誤りで失敗しないよう読まない
  const secrets = Object.keys(targets).length > 0 ? readSecrets(env.HOOK_SECRETS) : table<Record<string, string>>([])
  // 宛先が無く secrets を読まないときも、AI の鍵は伏せる
  const mask = masker(Object.fromEntries([...Object.values(secrets), ...(env.AI_API_KEY ? [{ key: env.AI_API_KEY }] : [])].entries()))
  return {
    targets,
    notify: readNotify(env.HOOK_NOTIFY, targets),
    secrets,
    readers,
    boundaries: sourceBoundaries(env),
    aiBoundaries: aiBoundaries(env),
    judge: judgeSettings(env, (input, init) => fetch(input, init)),
    // workerd の fetch は、deps のメソッドとして呼ぶと this が違うので落ちる
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    log: (line) => console.error(mask(line)),
  }
}
