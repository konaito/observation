import { defineEnv, string } from "void/env"

export default defineEnv({
  // 必須にすると、secret を入れる前の void deploy が失敗する。4つそろうまで見張りは何もしない
  // 見張る observation の URL。導入先の値なので、設定ファイルでなく secret で渡す
  OBSERVATION_URL: string().optional(),
  // access.apiClientIds に入れた、読むだけのサービストークン
  CF_ACCESS_CLIENT_ID: string().optional(),
  CF_ACCESS_CLIENT_SECRET: string().optional(),
  DISCORD_WEBHOOK_URL: string().optional(),
})
