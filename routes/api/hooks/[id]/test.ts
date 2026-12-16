// POST /api/hooks/:id/test: 過去の Event に当てて、条件ごとの結果と、組み立てた要求を返す。送らず、何も書かない
import { defineHandler } from "void"
import { respond, testHook } from "../../../../src/server/hook-api"

export const POST = defineHandler((c) => respond(c, ({ exec, deps, id, body }) => testHook(exec, deps, id, body)))
