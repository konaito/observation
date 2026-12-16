import { exposed, withheldUntrusted } from "../rules"

export const meetingRules = [
  ...exposed(
    "event.payload.messageId",
    "event.payload.threadId",
    "event.payload.receivedAt",
    "event.payload.documentId",
    "event.payload.documentUrl",
    "event.payload.truncated",
    "resource.url",
  ),
  ...withheldUntrusted("event.payload.subject", "event.after.title", "resource.title", "event.payload.from", "event.actor", "event.payload.text"),
]
