import { exposed, withheldUntrusted } from "../rules"

export const slackRules = [
  ...exposed(
    "event.payload.channel",
    "event.payload.ts",
    "event.payload.threadTs",
    "event.payload.subtype",
    "event.payload.eventId",
    "event.payload.eventTime",
    "event.payload.user",
    "event.payload.botId",
    "event.actor",
    "event.after.state",
    "resource.url",
  ),
  ...withheldUntrusted("event.payload.text", "resource.data.text"),
]
