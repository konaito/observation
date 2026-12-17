import type { FC } from "hono/jsx"
import type { AiState, AiView } from "./ai"
import { Time } from "./parts"

const STATES: Record<AiState, { word: string; tone: "good" | "bad" }> = {
  ready: { word: "動いている", tone: "good" },
  "no-key": { word: "AI_API_KEYが無いか、形が違うので動かない", tone: "bad" },
  stopped: { word: "止まった", tone: "bad" },
  paused: { word: "相手が混んでいるので待っている", tone: "bad" },
  limited: { word: "1日の上限に達した", tone: "bad" },
}

const STOPS: Record<string, string> = { auth: "認証が通らない", config: "設定が違う" }
/** 設定か認証の誤りで止まった理由。Source と AI の判定で同じ語を使う */
export const stopWord = (reason: string | null | undefined): string => (reason == null ? "" : Object.hasOwn(STOPS, reason) ? `${STOPS[reason]}（${reason}）` : reason)

export const AiStatus: FC<{ ai: Pick<AiView, "state" | "usage"> }> = ({ ai: { state, usage } }) => (
  <>
    <span class="status" data-tone={STATES[state].tone}>
      {STATES[state].word}
    </span>
    {state === "stopped" && usage.stopped !== null && (
      <>
        {" "}
        {stopWord(usage.stopped.reason)} <Time at={usage.stopped.at} />
      </>
    )}
    {state === "paused" && (
      <>
        （<Time at={usage.pausedUntil} />まで）
      </>
    )}
  </>
)
