# observation の機能の地図

| 機能 | ファイル | 台本 |
| --- | --- | --- |
| webhook の受け口（署名、追記、重複、対象外のアカウント） | [webhook-intake.md](webhook-intake.md) | local.sh、minimal-local.sh（対象外のアカウント）、replay-compare.sh（前の版との比べ） |
| 一覧（open とすべて） | [item-list.md](item-list.md) | local.sh |
| 1件の履歴 | [item-history.md](item-history.md) | local.sh |
| 統計（日ごと、close までの時間、open の残り、repo と actor の内訳） | [stats.md](stats.md) | local.sh |
| Access の門 | [access-gate.md](access-gate.md) | 手で。画面とトークンの権限は screens-local.sh の `token` と `forge` |
| issue と PR の繋がり（links、/api/links、埋め戻し） | [links-api.md](links-api.md) | local.sh、minimal-local.sh（埋め戻しは手で） |
| 全 repo の issue（/api/items、item_meta、transferred、埋め戻し） | [items-api.md](items-api.md) | local.sh（埋め戻しは手で） |
| ラベル（既定は yonabe、設定の `yonabe.label`）で Yonabe に PR を頼む（条件、やり直し、yonabe_requests、/item の表、PR を結ぶ） | [yonabe.md](yonabe.md) | yonabe-local.sh（`--label` で設定したラベル名）、minimal-local.sh（設定が無いとき）、executions-local.sh（Hook に移すとき） |
| Event をきっかけに要求を送る（Hook、承認、クールダウン、`/api/hooks`、`/api/executions`、`/api/interventions`、`POST /api/events`、watch） | [hooks.md](hooks.md) | hooks-local.sh、executions-local.sh（サービストークンの権限） |
| 頼んだ仕事の結果を読み、人の答えを待つ（`track`、`execution.*`、介入、`yonabe.hook`） | [executions.md](executions.md) | executions-local.sh |
| 画面で答え、Hook を動かす（`/inbox`、`/overview`、`/hooks`、`/executions`、`/events`、`/resources`、`/settings`、POST の守り、敵対的な値、390 の幅） | [screens.md](screens.md) | screens-local.sh |
| 前の版と新しい版の比べ（webhook の応答、画面、API、既存の6表） | [SKILL.md の replay-compare.sh](../SKILL.md#replay-comparesh) | replay-compare.sh |
| GitHub 以外の外部サービスの観測（Gmail、Calendar、議事録、freee、Slack、`/webhook/<id>`、`/api/sources`） | [sources.md](sources.md) | sources-local.sh（本物のサービスと Access の Bypass は手で） |
| AI の判定（意味の条件、`judgments`、`ai_calls`、上限、`/api/ai`、`/test` と MCP の `test_hook` の `judge`） | [ai.md](ai.md) | ai-local.sh（偽の AI）、`ai-local.sh --real`（本物の AI、鍵は環境変数） |
