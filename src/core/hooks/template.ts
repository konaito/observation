import type { HttpAction, PreparedRequest, Scope } from "./types"

export function prepare(action: HttpAction, scope: Scope): { ok: true; request: PreparedRequest } | { ok: false; error: string } {
  throw new Error("まだ無い: #31")
}

export function fillSecrets(headers: Record<string, string>, secrets: Record<string, string>): { ok: true; headers: Record<string, string> } | { ok: false; missing: string[] } {
  throw new Error("まだ無い: #31")
}
