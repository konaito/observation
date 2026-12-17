import type { JudgeSettings } from "../core/judge"
import type { HookDeps } from "../core/hooks/types"
import { brokenJudge, createJudge } from "../judges"
import { aiIn, type Ai } from "../judges/settings"
import { fingerprint } from "../sources/credentials"

export type JudgeEnv = { AI_SETTINGS?: string; AI_API_KEY?: string; DEV_NO_AUTH?: string }

export const VISIBLE_ASCII = /^[\x21-\x7e]+$/

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** lib/settings.ts が検査して書くが、手で書き換えた vars で Hook 全体を落とさないよう、読めなければ設定が無いものとして扱う */
function readAi(env: JudgeEnv): Ai | null {
  try {
    const ai: unknown = aiIn(env)
    return isObject(ai) && typeof ai.provider === "string" && typeof ai.model === "string" && isObject(ai.price) && isObject(ai.limits) ? (ai as Ai) : null
  } catch {
    return null
  }
}

// http:// は偽の AI で試すためのもの（docs/design/phase-5-ai.md の6.1）
const allowsBase = (baseUrl: string | undefined, allowsHttp: boolean) => {
  if (baseUrl === undefined) return true
  const protocol = URL.parse(baseUrl)?.protocol
  return protocol === "https:" || (allowsHttp && protocol === "http:")
}

/** 設定の ai と secret の AI_API_KEY がそろったときだけ作る。どちらかが無ければ null で、判定の段は unconfigured で止まる */
export function judgeSettings(env: JudgeEnv, fetch: HookDeps["fetch"]): JudgeSettings | null {
  const ai = readAi(env)
  const key = env.AI_API_KEY
  if (ai === null || !key) return null
  const allowsHttp = env.DEV_NO_AUTH === "1"
  const judge = !VISIBLE_ASCII.test(key)
    ? brokenJudge(ai.model, "auth", "AI_API_KEY を、空白の無い ASCII の文字で入れる")
    : allowsBase(ai.baseUrl, allowsHttp)
      ? createJudge(ai, key, fetch)
      : brokenJudge(ai.model, "config", "ai.baseUrl の http:// は、DEV_NO_AUTH で動く手元の Worker でだけ使える")
  // DEV_NO_AUTH も入れる。http:// で止めた後に手元で付け直したとき、止めが外れるように
  return { judge, price: ai.price, limits: ai.limits, fingerprint: () => fingerprint(env.AI_SETTINGS ?? "", key, allowsHttp) }
}
