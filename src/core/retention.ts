import type { Executor } from "./types"

export type RetentionRule = { source: string; retentionDays: number }

/** rules にある source の、期間を過ぎた行だけを消す。1回の batch で流し、1つの source で消す数に上限を置く。上限に届いたら more が true */
export async function purgeExpired(exec: Executor, rules: RetentionRule[], now: number): Promise<{ more: boolean }> {
  throw new Error("まだ無い: #48")
}
