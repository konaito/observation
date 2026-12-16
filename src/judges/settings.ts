// lib/settings.ts から void.config.ts が読むので、Worker の値や binding を使うファイルを import しない
import type { JudgeLimits, JudgePrice } from "../core/judge"

export const AI_PROVIDERS = ["anthropic"] as const
export type AiProvider = (typeof AI_PROVIDERS)[number]

/** 仮の値。導入する人が決める（docs/design/phase-5-ai.md の5.1と16.3） */
export const AI_LIMITS: JudgeLimits = { usdPerCall: 0.01, usdPerDay: 0.5, callsPerDay: 300, callsPerHookPerDay: 50, testCallsPerDay: 20 }

/** vars の AI_SETTINGS に JSON で入る形 */
export type Ai = { provider: AiProvider; model: string; baseUrl?: string; price: JudgePrice; limits: JudgeLimits }
/** 設定ファイルに書く形 */
export type AiSetting = Omit<Ai, "limits"> & { limits?: Partial<JudgeLimits> }

export const withLimits = (setting: AiSetting): Ai => ({ ...setting, limits: { ...AI_LIMITS, ...setting.limits } })

/**
 * AI_SETTINGS は lib/settings.ts が検査して書く。無い Worker は、AI の判定を使わない。
 * 名前を AI にしないのは、void 1.14.0 が env の AI を Workers AI の束縛と読み、同じ名前の vars があるビルドを断るため
 */
export const aiIn = (env: { AI_SETTINGS?: string }): Ai | null => (env.AI_SETTINGS ? JSON.parse(env.AI_SETTINGS) : null)
