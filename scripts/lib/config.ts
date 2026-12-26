// 台本が使う設定の値。Worker と同じく、observation.config.json から作った vars で受け取る
import { LOCAL_SETTINGS, readSettings, voidConfig } from "../../lib/settings"
import { parseAllowed } from "../../src/server/github"
import { labelOf } from "../../src/server/yonabe"

/** 本番の D1 や GitHub App に触る台本は required にする。設定ファイルが無いまま既定の値で動くと、違う名前の行を書く */
export function workerVars(required: boolean): Record<string, string> {
  const settings = readSettings()
  if (!settings && required) throw new Error("observation.config.json が無い。observation.config.example.json を写して、自分の値を書く")
  return voidConfig(settings ?? LOCAL_SETTINGS).worker?.vars as Record<string, string>
}

export const allowedAccounts = () => parseAllowed(workerVars(true).ALLOWED_ACCOUNTS)

export const yonabeLabel = () => labelOf(workerVars(true))
