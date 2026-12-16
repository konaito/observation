import type { PollContext } from "../../core/poll"
import type { Credential } from "../credentials"

export const GOOGLE_KEYS = ["clientId", "clientSecret", "refreshToken"] as const
export const GOOGLE_SECRET = { name: "SOURCE_GOOGLE", keys: GOOGLE_KEYS }

/** 外への要求を1回使う。認証の値が無ければ PollError の config、失効していれば auth、429 なら limited を投げる */
export type AccessToken = (ctx: Pick<PollContext, "fetch">) => Promise<string>

export function googleAccessToken(credential: Credential<(typeof GOOGLE_KEYS)[number]>): AccessToken {
  throw new Error("まだ無い: #49")
}
