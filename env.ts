import { defineEnv, string } from "void/env"

export default defineEnv({
  // GitHub App の設定画面に入れた webhook secret と同じ値
  GITHUB_WEBHOOK_SECRET: string(),
  // action（ラベルで PR を頼む先のアプリ）の /api/runs を呼ぶための値。ACTION_URL があるのにこの値が無ければ、ラベルを「未設定」と記録して呼ばない。
  // 値を入れる前のデプロイで受け口ごと落ちないよう optional にする
  ACTION_ACCESS_CLIENT_ID: string().optional(),
  ACTION_ACCESS_CLIENT_SECRET: string().optional(),
  ACTION_API_TOKEN: string().optional(),
  // run のモデル。無ければ action の既定で動く
  ACTION_MODEL: string().optional(),
  // 上の4つの前の名前。新しい名前が無いときだけ読む（src/server/action-env.ts）
  YONABE_ACCESS_CLIENT_ID: string().optional(),
  YONABE_ACCESS_CLIENT_SECRET: string().optional(),
  YONABE_API_TOKEN: string().optional(),
  YONABE_MODEL: string().optional(),
  // Hook と watch の要求の header に差し込む値。{"<targets の名前>":{"<名前>":"<値>"}} の JSON。値の無い導入先のデプロイが止まらないよう optional にする
  HOOK_SECRETS: string().optional(),
  // sources の認証の値。{"<設定の credential>":{"<鍵>":"<値>"}} の JSON で、鍵は src/sources/<種類>/ にある。
  // 1つのサービスの値を入れ直すときに、ほかの値まで入れ直さずに済むよう、サービスごとに分ける
  SOURCE_GOOGLE: string().optional(),
  SOURCE_SLACK: string().optional(),
  SOURCE_FREEE: string().optional(),
  // AI の判定の鍵。設定の ai とそろうまで判定は動かない。ai.provider を変えても名前を変えずに済むよう、会社の名前を入れない
  AI_API_KEY: string().optional(),
})
