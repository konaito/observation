# observation

自分の GitHub App が受けた issue と PR の webhook を、自分の Cloudflare の D1 に積んで見る、セルフホストの道具。仕組み、入れ方、設定のキーは README.md（日本語は README.ja.md）にある。

いま動くのは、GitHub の観測、URL の定期の読み取り、`POST /api/events` の受け口、設定の `sources` に書いた外部サービス（Gmail、Google Calendar、議事録、Slack、freee）の観測と、Event をきっかけに HTTP の要求を送る Hook と、Hook が頼んだ仕事の結果を読み、人の承認と答えを待つ処理である。Hook の判定と送信、頼んだ仕事の結果の読み取り、Source の読み取りは、毎分の Cron（`crons/tick.ts`）が行う。状態の変化から仕事を始める基盤にするための要件は docs/requirements.md にあり、まだ作っていない分を含む。

## 正本と、書かないもの

- この repo が開発の正本である。issue、PR、コードの変更はここで行う。それぞれの導入先の設定とデプロイは、この repo に置かない
- issue、PR、コミット、コード、テスト、文書に、特定の人の値を書かない。人と org の名前、private の repo の名前と issue の番号、ドメイン、メール、アカウントの ID、手元のパス、鍵の置き場が当たる。例には `example`、`acme`、`example.com` を使う
- 導入ごとに違う値は `observation.config.json`（gitignore 済み）に置き、`lib/settings.ts` で検査して Worker の vars に渡す。キーを足したら、`lib/settings.ts`、`observation.config.example.json`、`test/settings.test.ts`、README の2つをそろえる
- 秘密の値は設定ファイルにも書かない。Worker には `void secret put` で渡し、名前は `env.ts` に足す
- `bun scripts/private-values.ts .` が、値の形と、gitignore した `.private-values`（1行1つ）の値を調べる。`bun test` も同じ検査をする

## 変えるとき

- Source を問わない処理（Core）は `src/core/` に、Source ごとの処理は `src/sources/<id>/` に置く。`src/core/` には Source の名前を書かず、`src/sources/` と `src/server/` を import しない。設計は docs/design/phase-1-core.md、docs/design/phase-2-hooks.md、docs/design/phase-3-executions.md、docs/design/phase-4-sources.md にある
- Source を足すときは docs/adding-a-source.ja.md に従う。登録は `src/sources/registry.ts` の `POLLING` か `WEBHOOKS` の表に1行足す
- 表を変えたら `bunx void db generate` で作ったマイグレーションを同じ PR でコミットする。`db/migrations/` の既存のファイルは、導入先の D1 に適用済みなので、名前も中身も変えない
- Worker の vars と secret の名前は、導入先が使っている。変えるときは、新しい名前を先に読み、無ければ前の名前を読む版を先に出す。前の名前を外すのは、別の PR にする
- D1 の binding（`DB`）の名前は変えない
- 画面の色は `src/server/layout.tsx` の `:root` のトークンだけを使う
- コメントには、外の仕様や過去の事故など、コードから読めない理由だけを書く

## PR を出す前

- `bun run typecheck`、`bun test`、`bun run build` を通す。設定ファイルは無くてよい
- 受け口、画面、API、設定の読み方を変えたら、`.claude/skills/verify-observation` の台本を流す
- D1 を読み書きするコードを変えたら、全件の読み取り、上限の無いループとやり直しを足していないかを見て、PR 本文の「cloudflare-do-safety」に書く。同じ名前のスキルがあれば使う
