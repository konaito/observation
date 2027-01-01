import { defineEnv, string } from "void/env"

export default defineEnv({
  // 見張る observation の URL。導入先の値なので、設定ファイルでなく secret で渡す
  OBSERVATION_URL: string(),
  // access.apiClientIds に入れた、読むだけのサービストークン
  CF_ACCESS_CLIENT_ID: string(),
  CF_ACCESS_CLIENT_SECRET: string(),
  DISCORD_WEBHOOK_URL: string(),
})
