// action（ラベルで PR を頼む先のアプリ）につなぐ変数と secret は、ここからだけ読む。
// 前の名前（YONABE_…）は、名前を変える前に入れた導入先の secret と設定のために残してある。新しい名前が空のときだけ読む
const NAMES = {
  url: ["ACTION_URL", "YONABE_URL"],
  senders: ["ACTION_SENDERS", "YONABE_SENDERS"],
  label: ["ACTION_LABEL", "YONABE_LABEL"],
  hook: ["ACTION_HOOK", "YONABE_HOOK"],
  clientId: ["ACTION_ACCESS_CLIENT_ID", "YONABE_ACCESS_CLIENT_ID"],
  clientSecret: ["ACTION_ACCESS_CLIENT_SECRET", "YONABE_ACCESS_CLIENT_SECRET"],
  token: ["ACTION_API_TOKEN", "YONABE_API_TOKEN"],
  model: ["ACTION_MODEL", "YONABE_MODEL"],
} as const

export type ActionField = keyof typeof NAMES
export type ActionVars = Record<ActionField, string>

const FIELDS = Object.keys(NAMES) as ActionField[]

function textIn(env: object, name: string): string {
  const value = (env as Record<string, unknown>)[name]
  return typeof value === "string" ? value : ""
}

export const actionEnvName = (field: ActionField): string => NAMES[field][0]

export const LEGACY_ENV_NAMES: readonly string[] = FIELDS.map((field) => NAMES[field][1])

export function legacyNameUsed(env: object, field: ActionField): string | null {
  const [name, legacy] = NAMES[field]
  return !textIn(env, name) && textIn(env, legacy) ? legacy : null
}

export function actionVars(env: object): ActionVars {
  return Object.fromEntries(FIELDS.map((field) => [field, textIn(env, NAMES[field][0]) || textIn(env, NAMES[field][1])])) as ActionVars
}
