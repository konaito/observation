import { defineEnv, string } from "void/env"

export default defineEnv({
  // GitHub App の設定画面に入れた webhook secret と同じ値
  GITHUB_WEBHOOK_SECRET: string(),
  // Yonabe の /api/runs を呼ぶための値。YONABE_URL があるのにこの値が無ければ、yonabe ラベルを「未設定」と記録して呼ばない。
  // 値を入れる前のデプロイで受け口ごと落ちないよう optional にする
  YONABE_ACCESS_CLIENT_ID: string().optional(),
  YONABE_ACCESS_CLIENT_SECRET: string().optional(),
  YONABE_API_TOKEN: string().optional(),
  // run のモデル。無ければ Yonabe の既定で動く
  YONABE_MODEL: string().optional(),
  // Hook と watch の要求の header に差し込む値。{"<targets の名前>":{"<名前>":"<値>"}} の JSON。値の無い導入先のデプロイが止まらないよう optional にする
  HOOK_SECRETS: string().optional(),
})
