# webhook の受け口

`POST /webhook/github`（`routes/webhook/github.ts`）。GitHub App が送る issue と PR のイベントを `events` に1件1行で追記し、`items` を上書きする。

## Sub-features

- 署名の確認: `X-Hub-Signature-256` が合わなければ 401、何も保存しない。secret が未設定なら 503
- 再送: `X-GitHub-Delivery` が同じなら `{"stored":false,"reason":"duplicate delivery"}`
- 順番の前後: GitHub の `updated_at` が `items` より古い delivery は `events` には積むが `items` は上書きしない
- 対象外のアカウント: `ALLOWED_ACCOUNTS` に無いアカウントは 202 で積まない。installation と installation_repositories だけ `foreign_installations` に login と installation id を残す
- 本文の上限: 5MB を超えたら 413。900KB を超えた本文は `payload` を null にして `payload_bytes` だけ残す

## How to get to it (user POV)

App を入れたアカウントの repo で issue か PR を作る、閉じる、コメントする。

## Driving it with send-webhook.ts と gh

- `WEBHOOK_SECRET=<.env の値> bun scripts/send-webhook.ts http://127.0.0.1:<port>/webhook/github issues test/fixtures/issues-opened.json <delivery>`。`--unsigned` と `--bad-signature` で断られる側を送る
- 対象外のアカウント: `test/fixtures/foreign-installation.json` を `installation` で送り、`bunx void db execute "SELECT * FROM foreign_installations"` に `stranger-org` が出る

## Gotchas

- 公開先に届いていないときは、まず GitHub App の設定の Advanced にある配送の記録を見る
- App を作ったときの ping は、Worker を出す前に送られていれば失敗のまま残る
