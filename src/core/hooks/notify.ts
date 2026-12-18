// 既定の通知先（設定の notify）へ知らせる短い形を、送る要求の形に直す。Hook の定義には短い形のまま残し、組み立てるときに直す。
// Discord の webhook の決まりは https://discord.com/developers/docs/resources/webhook#execute-webhook と https://discord.com/developers/docs/reference#user-agent
import type { Action, HttpAction, Notify, NotifyAction } from "./types"

/** Discord は content が 2,000 文字を超えると 400 を返す。3回続けて断られると Hook が止まるので、送る前に切る */
export const DISCORD_CONTENT_MAX = 2000
/** HOOK_SECRETS の、既定の通知先の宛先に入れる値の名前 */
export const DISCORD_SECRETS = ["webhookId", "webhookToken"] as const
// ?wait=true が無いと、Discord は保存しなかった文でも誤りを返さない
const DISCORD_PATH = "/api/webhooks/{{secret.webhookId}}/{{secret.webhookToken}}?wait=true"
export const RESOURCE_URL = "resource.url"
const ELLIPSIS = "…"

export const NOTIFY_UNSET = "設定に notify（既定の通知先）が無いか、その target が targets に無い"

export const isNotify = (action: Action): action is NotifyAction => action.type === "notify"

/** 要求を送る宛先の名前。既定の通知先が無ければ null */
export const targetOf = (action: Action, notify: Notify | null | undefined): string | null => (isNotify(action) ? (notify?.target ?? null) : action.target)

/** content を省いたときの文。資源の無い Event（時刻、Hook の停止）では URL の行を入れない。入れると値が無くて組み立てられない */
const defaultContent = (withUrl: boolean) => `{{hook.name}}: {{event.type}}${withUrl ? `\n{{${RESOURCE_URL}}}` : ""}`

/** content を省いた形が読む値。resource.url を入れておくと、組み立てる前に資源を読み込む */
export const DEFAULT_CONTENT_PATHS = ["hook.name", "event.type", RESOURCE_URL]

/** withUrl は、出してよい範囲の値に resource.url があるか */
export function notifyHttp(action: NotifyAction, notify: Notify, withUrl: boolean): HttpAction {
  return {
    type: "http",
    target: notify.target,
    method: "POST",
    path: DISCORD_PATH,
    headers: { "user-agent": `DiscordBot (${notify.site ?? "https://observation.invalid"}, 1.0)` },
    // 差し込んだ外の文に @everyone があっても、人を呼ばない
    body: { content: action.content ?? defaultContent(withUrl), allowed_mentions: { parse: [] } },
  }
}

// UTF-16 の長さで数える。Discord がコードポイントで数えていても上限を超えない。サロゲートの組は割らない
export function clipContent(text: string): string {
  if (text.length <= DISCORD_CONTENT_MAX) return text
  let end = DISCORD_CONTENT_MAX - ELLIPSIS.length
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return `${text.slice(0, end)}${ELLIPSIS}`
}
