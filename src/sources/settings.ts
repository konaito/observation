import type { JsonObject } from "../../lib/checks"
import type { FieldRule } from "../core/boundary"

/** aiAccess は省くと種類の既定になる（kinds.ts の aiAccessOf）。既定を埋めないのは、書かない導入先の SOURCES の値を変えないため */
type SourceBase<Kind extends string> = { id: string; kind: Kind; credential: string; retentionDays: number; expose: string[]; aiAccess?: boolean }

/** 既定を埋めた後の形。vars の SOURCES に JSON で入り、Worker が読む */
export type WebhookSource<Kind extends string> = SourceBase<Kind>
export type PollingSource<Kind extends string> = SourceBase<Kind> & { everyMinutes: number }

/** 設定ファイルに書く形。既定のあるキーを省ける */
export type Written<Source, Defaulted extends keyof Source> = Omit<Source, Defaulted> & Partial<Pick<Source, Defaulted>>

export type KindSettings = {
  /** webhook で受ける種類は null */
  poll: { everyMinutes: number; min: number } | null
  /** 認証の値を入れる secret の名前と、その中の1件が持つ値の名前 */
  secret: { name: string; keys: readonly string[] }
  /** 観測する範囲を決めるキー */
  scope: readonly string[]
  /** 範囲のほかの、この種類だけのキー */
  keys: readonly string[]
  defaults: JsonObject
  rules: readonly FieldRule[]
  /** この種類だけのキーを見る。sources は設定にある全部の Source で、id と kind は検査を通っている */
  check(source: JsonObject, at: string, sources: readonly JsonObject[]): void
}
