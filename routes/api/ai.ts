// GET /api/ai: AI の判定の設定の有無、モデル、上限、直近24時間の回数と額、止めの理由と時刻（docs/design/phase-5-ai.md の4.2）
import { defineHandler } from "void"
import { aiStatus, answer } from "../../src/server/read-api"

export const GET = defineHandler((c) => answer(c, (exec, _deps, env) => aiStatus(exec, env, Date.now())))
