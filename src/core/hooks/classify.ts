export type Classification = { kind: "sent" } | { kind: "limited"; until: number } | { kind: "transient"; notBefore: number | null } | { kind: "rejected" }

export function classify(status: number | null, headers: Headers | null, acceptStatus: number[], now: number): Classification {
  throw new Error("まだ無い: #32")
}
