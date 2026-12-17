// 本物の AI の API で、判定を1回だけ呼ぶ。Worker と同じ createJudge を通し、送る形と答えの分け方が本物と合うかを見る。
// 鍵は環境変数 AI_API_KEY で渡す。鍵は出さず、出力に鍵が入ったときは何も出さずに止める。
// 出すのは、答えの種類、真偽、理由、stop_reason、トークン数、単価からの額、かかった時間。
// 使い方: AI_API_KEY=<鍵> bun scripts/ai-judge-once.ts [--model <モデル>] [--input-price <ドル>] [--output-price <ドル>] [--out <file.json>]
// 単価は100万トークンあたりのドル。既定は claude-haiku-5-5 の 0.1 と 0.5（2026-12-17 に公式の料金のページで読んだ）
import { writeFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { costOf, worstCost, type JudgeInput } from "../src/core/judge"
import { createJudge } from "../src/judges"
import { AI_LIMITS, type Ai } from "../src/judges/settings"

const { values } = parseArgs({
  options: { model: { type: "string", default: "claude-haiku-5-5" }, "input-price": { type: "string", default: "0.1" }, "output-price": { type: "string", default: "0.5" }, out: { type: "string" } },
})
const key = process.env.AI_API_KEY ?? ""
if (!key) {
  console.error("AI_API_KEY が無い")
  process.exit(2)
}

const ai: Ai = { provider: "anthropic", model: values.model, price: { inputPerMTok: Number(values["input-price"]), outputPerMTok: Number(values["output-price"]) }, limits: AI_LIMITS }
const input: JudgeInput = {
  question: "顧客が追加の提案や見積もりを求めているか",
  data: { "event.payload.subject": "追加のお見積もりのお願い", "event.payload.body": "先日はありがとうございました。同じ構成でもう2台分の追加の見積もりをいただけますか。" },
  untrusted: ["event.payload.subject", "event.payload.body"],
}
const expected = true

const started = Date.now()
const answer = await createJudge(ai, key, (url, init) => fetch(url, init)).judge(input, AbortSignal.timeout(20_000))
const ms = Date.now() - started
const usage = "usage" in answer ? answer.usage : null
const nusd = usage ? costOf(usage, ai.price) : null
const result = {
  at: new Date(started).toISOString(),
  model: ai.model,
  price: ai.price,
  worstUsd: worstCost(input, ai.price) / 1e9,
  answer,
  expected,
  asExpected: answer.kind === "answer" && answer.match === expected,
  usd: nusd === null ? null : nusd / 1e9,
  ms,
}
const text = JSON.stringify(result, null, 2)
if ([key, JSON.stringify(key).slice(1, -1), encodeURIComponent(key)].some((form) => text.includes(form))) {
  console.error("出力に鍵が入ったので出さない")
  process.exit(1)
}
console.log(text)
if (values.out) writeFileSync(values.out, `${text}\n`)
process.exit(answer.kind === "answer" ? 0 : 1)
