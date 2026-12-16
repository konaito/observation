import type { Judge } from "../core/judge"
import type { HookDeps } from "../core/hooks/types"
import { anthropicJudge } from "./anthropic"
import type { Ai } from "./settings"

/** 呼ばずに止める Judge。判定の段は、指紋が変わるまでこの理由で止まる */
export const brokenJudge = (model: string, reason: "auth" | "config", detail: string): Judge => ({
  model,
  judge: async () => ({ kind: "broken", reason, detail }),
})

/** 会社ごとの中身を provider で選ぶ（docs/design/phase-5-ai.md の6.3）。足すときは src/judges/<provider>.ts を足して、ここに1行足す */
export function createJudge(ai: Ai, apiKey: string, fetch: HookDeps["fetch"]): Judge {
  switch (ai.provider) {
    case "anthropic":
      return anthropicJudge(ai, apiKey, fetch)
  }
  return brokenJudge(ai.model, "config", "ai.provider がこの版で使えない")
}
