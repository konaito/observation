import { exposed, withheld, withheldUntrusted } from "../rules"

export const freeeRules = [
  ...exposed(
    "event.payload.dealId",
    "event.payload.companyId",
    "event.payload.status",
    "event.payload.amount",
    "event.payload.dueAmount",
    "event.payload.issueDate",
    "event.payload.dueDate",
    "event.payload.paymentDate",
    "event.payload.txnId",
    "event.payload.date",
    "event.payload.walletableType",
    "event.payload.walletableId",
    "event.before.status",
    "event.before.amount",
    "event.before.dueAmount",
    "event.before.dueDate",
    "event.after.status",
    "event.after.amount",
    "event.after.dueAmount",
    "event.after.dueDate",
    "event.after.paymentDate",
  ),
  ...withheld("event.payload.partnerId", "event.payload.refNumber"),
  ...withheldUntrusted("event.payload.description"),
]
