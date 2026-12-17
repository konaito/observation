// /settings と /overview が読む、AI の判定の状態（docs/design/phase-6-dashboard.md の3.2と10章）
import { costCeiling, nanoUsd, type JudgeLimits } from "../../core/judge"
import { readUsage, type Usage } from "../../core/judgment"
import type { Executor } from "../../core/types"
import { aiIn } from "../../judges/settings"
import { aiKeyPresence } from "./secrets"

/** limited は、次の1回を呼ぶと1日の上限を超えるとき。判定の段（src/core/judgment.ts）の RESERVE と同じ比べ方をする */
export type AiState = "ready" | "no-key" | "stopped" | "paused" | "limited"
export type AiView = { model: string; limits: JudgeLimits; usage: Usage; state: AiState }
export type AiEnv = { AI_SETTINGS?: string; AI_API_KEY?: string }

/** 設定に ai が無ければ null で、D1 も読まない */
export async function readAi(exec: Executor, env: AiEnv, now: number): Promise<AiView | null> {
  const setting = aiIn(env)
  if (setting === null) return null
  const { model, limits, price } = setting
  const usage = await readUsage(exec, now)
  const state = (): AiState => {
    if (aiKeyPresence(env).state !== "present") return "no-key"
    if (usage.stopped !== null) return "stopped"
    if (usage.pausedUntil !== null) return "paused"
    return usage.calls >= limits.callsPerDay || usage.costNusd + costCeiling(price) > nanoUsd(limits.usdPerDay) ? "limited" : "ready"
  }
  return { model, limits, usage, state: state() }
}
