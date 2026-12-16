// GET /api/hooks: Hook の一覧と、毎分の処理と Polling の状態。POST /api/hooks: Hook を作る。使い方は README の「Hook」。
// 呼べるトークンは src/server/access.ts の一覧が決める
import { defineHandler } from "void"
import { addHook, listHooks, respond } from "../../../src/server/hook-api"

export const GET = defineHandler((c) => respond(c, ({ exec }) => listHooks(exec)))

export const POST = defineHandler((c) => respond(c, ({ exec, deps, caller, body }) => addHook(exec, deps, caller, body)))
