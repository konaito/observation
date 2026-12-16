// Slack の Events API の送り手。https://docs.slack.dev/authentication/verifying-requests-from-slack のとおり、v0:<timestamp>:<本文> の HMAC-SHA256 で署名した要求を POST /webhook/<id> に送る。
import { createHmac } from "node:crypto"

export type SlackSend = { secret: string; timestamp?: number; signature?: string }

export const nowSeconds = () => Math.floor(Date.now() / 1000)

export function slackSignature(secret: string, timestamp: number, body: string): string {
  return `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`
}

/** 本文は受け口が受けたままの文字列で署名を確かめるので、署名した文字列をそのまま送る */
export async function sendSlack(base: string, id: string, payload: unknown, { secret, timestamp = nowSeconds(), signature }: SlackSend): Promise<{ status: number; body: string }> {
  const body = JSON.stringify(payload)
  const res = await fetch(`${base}/webhook/${id}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": String(timestamp),
      "x-slack-signature": signature ?? slackSignature(secret, timestamp, body),
    },
    body,
  })
  return { status: res.status, body: await res.text() }
}
