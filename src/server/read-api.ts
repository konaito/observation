// 読む API（docs/design/phase-5-ai.md の8章と4.2）の中身。routes/ のファイルは、ここの関数を呼ぶだけにする（test/read.test.ts で確かめる）
import type { Context } from "hono"
import { d1Executor } from "../core/d1"
import { readUsage, type Usage } from "../core/judgment"
import { listEvents, listRelations, listResources, readEvent, readResource, type EventQuery, type Read, type ReadDeps, type RelationQuery, type ResourceQuery } from "../core/read"
import type { Executor } from "../core/types"
import { aiIn } from "../judges/settings"
import { sourceBoundaries } from "../sources/boundaries"
import { readers } from "../sources/registry"
import { invalid, iso, isoOrNull, type Reply } from "./hook-api"
import type { HookEnv } from "./hook-env"

/** REST は人にもトークンにも Phase 4 の決まりで返す。aiAccess は見ない（7.4 の最後の行） */
export const restDeps = (env: Pick<HookEnv, "SOURCES" | "ACCESS_EVENT_CLIENTS">): ReadDeps => ({ boundaries: sourceBoundaries(env), hidesUnknown: false, readers, now: () => Date.now() })

const replyOf = <T extends object>(read: Read<T>): Reply => (read.ok ? { status: 200, body: { ...read.value } as Record<string, unknown> } : invalid(read.problems))

// Number("") は 0、Number("1e3") は 1000 になるので、数字だけの id を通す
const EVENT_ID = /^[1-9]\d{0,14}$/

export const eventList = async (exec: Executor, deps: ReadDeps, query: EventQuery): Promise<Reply> => replyOf(await listEvents(exec, deps, query))

export async function eventOne(exec: Executor, deps: ReadDeps, id: string): Promise<Reply> {
  const event = EVENT_ID.test(id) ? await readEvent(exec, deps, Number(id)) : null
  return event ? { status: 200, body: { event } } : { status: 404, body: { error: "その id の Event は無い" } }
}

export const resourceList = async (exec: Executor, deps: ReadDeps, query: ResourceQuery): Promise<Reply> => replyOf(await listResources(exec, deps, query))

export async function resourceOne(exec: Executor, deps: ReadDeps, id: string): Promise<Reply> {
  const found = await readResource(exec, deps, id)
  return found ? { status: 200, body: found } : { status: 404, body: { error: "その id の Resource は無い" } }
}

export const relationList = async (exec: Executor, deps: ReadDeps, query: RelationQuery): Promise<Reply> => replyOf(await listRelations(exec, deps, query))

/** GET /api/ai と MCP の describe が返す、判定を待つ時刻と止めた時刻 */
export const usageTimes = ({ pausedUntil, stopped }: Usage) => ({ pausedUntil: isoOrNull(pausedUntil), stopped: stopped && { ...stopped, at: iso(stopped.at) } })

/** 設定の有無、モデル、上限、直近24時間の回数と額、止めの理由と時刻（4.2）。baseUrl は導入先の中の宛先なので返さない */
export async function aiStatus(exec: Executor, env: Pick<HookEnv, "AI_SETTINGS" | "AI_API_KEY">, now: number): Promise<Reply> {
  const ai = aiIn(env)
  const key = Boolean(env.AI_API_KEY)
  const usage = await readUsage(exec, now)
  return {
    status: 200,
    body: {
      configured: ai !== null && key,
      settings: ai !== null,
      key,
      provider: ai?.provider ?? null,
      model: ai?.model ?? null,
      limits: ai?.limits ?? null,
      last24h: { calls: usage.calls, testCalls: usage.testCalls, usd: usage.costNusd / 1e9 },
      ...usageTimes(usage),
    },
  }
}

export async function answer(c: Context, run: (exec: Executor, deps: ReadDeps, env: HookEnv) => Promise<Reply>): Promise<Response> {
  const env = c.env as HookEnv
  const reply = await run(d1Executor(env.DB), restDeps(env), env)
  return c.json(reply.body, reply.status)
}
