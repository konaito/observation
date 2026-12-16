// 1つの Hook を読む、変える、消す。PATCH は、読んだ版の番号（version）が要る
import { defineHandler } from "void"
import { changeHook, removeHook, respond, showHook } from "../../../src/server/hook-api"

export const GET = defineHandler((c) => respond(c, ({ exec, id }) => showHook(exec, id)))

export const PATCH = defineHandler((c) => respond(c, ({ exec, deps, caller, id, body }) => changeHook(exec, deps, caller, id, body)))

export const DELETE = defineHandler((c) => respond(c, ({ exec, deps, id }) => removeHook(exec, id, deps.now())))
