import type { Rejection, SourceAdapter } from "../../core/types"
import { verifySignature } from "../../server/github"
import { linkRules } from "../../server/links"
import { toObservation } from "./map"

// GitHub の webhook 本文の上限は 25MB。それより手前で断る
const BODY_MAX_BYTES = 5 * 1024 * 1024

export type GithubEnv = Parameters<typeof linkRules>[0] & { GITHUB_WEBHOOK_SECRET?: string }

export type GithubAccepted = {
  deliveryId: string
  event: string
  raw: string
  bytes: number
  payload: Record<string, any>
}

const reject = (status: number, error: string): { ok: false; rejection: Rejection } => ({ ok: false, rejection: { status, body: { error } } })

// 受け口は Access の外にある。大きい本文を Worker のメモリに載せないよう、route も本文を読む前にこれを呼ぶ
export function acceptBeforeBody(headers: Headers, env: GithubEnv): { ok: true; secret: string } | { ok: false; rejection: Rejection } {
  const secret = env.GITHUB_WEBHOOK_SECRET
  if (!secret) return reject(503, "GITHUB_WEBHOOK_SECRET is not set")
  if (Number(headers.get("content-length") ?? 0) > BODY_MAX_BYTES) return reject(413, "too large")
  return { ok: true, secret }
}

export const github: SourceAdapter<GithubEnv, GithubAccepted> = {
  id: "github",
  // 移した issue の行が、同じ updated_at の別の delivery で open に戻らないようにする。items と同じ決まり
  statesKeptOnTie: ["transferred"],
  async accept(request, env) {
    const before = acceptBeforeBody(request.headers, env)
    if (!before.ok) return before
    const raw = request.body
    const bytes = new TextEncoder().encode(raw).length
    if (bytes > BODY_MAX_BYTES) return reject(413, "too large")
    if (!(await verifySignature(before.secret, raw, request.headers.get("x-hub-signature-256")))) return reject(401, "bad signature")
    const deliveryId = request.headers.get("x-github-delivery")
    const event = request.headers.get("x-github-event")
    if (!deliveryId || !event) return reject(400, "missing delivery or event header")
    let payload: Record<string, any>
    try {
      payload = JSON.parse(raw)
    } catch {
      return reject(400, "bad json")
    }
    return { ok: true, value: { deliveryId, event, raw, bytes, payload } }
  },
  normalize(accepted, env, receivedAt) {
    return toObservation(accepted.deliveryId, accepted.event, accepted.payload, linkRules(env), receivedAt)
  },
}
