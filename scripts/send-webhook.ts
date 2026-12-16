// 署名つきの webhook を1件送る。手元の開発サーバーと本番の受け口の確かめに使う。
// 使い方: WEBHOOK_SECRET=... bun scripts/send-webhook.ts <URL> <event> <payload.json> [delivery-id] [--unsigned|--bad-signature]
import { readFileSync } from "node:fs"
import { signBody } from "../src/server/github"

const [url, event, file, deliveryArg, mode] = process.argv.slice(2)
if (!url || !event || !file) {
  console.error("usage: bun scripts/send-webhook.ts <URL> <event> <payload.json> [delivery-id] [--unsigned|--bad-signature]")
  process.exit(2)
}
const realMode = deliveryArg?.startsWith("--") ? deliveryArg : mode
const secret = process.env.WEBHOOK_SECRET ?? ""
if (!secret && realMode !== "--unsigned") {
  console.error("WEBHOOK_SECRET が空")
  process.exit(2)
}
const body = readFileSync(file, "utf8")
const headers: Record<string, string> = {
  "content-type": "application/json",
  "x-github-event": event,
  "x-github-delivery": deliveryArg && !deliveryArg.startsWith("--") ? deliveryArg : crypto.randomUUID(),
  "user-agent": "GitHub-Hookshot/observation-test",
}
if (realMode === "--bad-signature") headers["x-hub-signature-256"] = await signBody(secret + "x", body)
else if (realMode !== "--unsigned") headers["x-hub-signature-256"] = await signBody(secret, body)
const res = await fetch(url, { method: "POST", headers, body, redirect: "manual" })
console.log(res.status, res.headers.get("location") ?? "", await res.text())
