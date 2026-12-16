import { exposed, withheldUntrusted } from "../rules"

export const gmailRules = [
  ...exposed(
    "event.payload.messageId",
    "event.payload.threadId",
    "event.payload.labelIds",
    "event.payload.internalDate",
    "event.payload.direction",
    "event.after.direction",
    // gmail.sync.reset の位置と件数。メールの中身を持たない
    "event.after.oldHistoryId",
    "event.after.newHistoryId",
    "event.after.added",
    "event.after.truncated",
    "resource.url",
    "resource.data.lastMessageId",
    "resource.data.labelIds",
  ),
  ...withheldUntrusted(
    "event.payload.subject",
    "event.after.subject",
    "resource.title",
    "event.payload.from",
    "event.payload.to",
    "event.payload.cc",
    "event.after.from",
    "event.actor",
    "event.payload.rfc822MessageId",
    "event.payload.inReplyTo",
    "event.payload.listId",
  ),
]
