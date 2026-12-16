# Access の門

公開先の全体を Cloudflare Access のアプリが守り、`middleware/01.access.ts` が `Cf-Access-Jwt-Assertion` を確かめ直す。

## Sub-features

- JWT が無い、確かめられない要求は middleware が 403 を返す。`access` の設定が無いときも 403
- サービストークンは `/__void/*`（デプロイの確認）と `/api/*` だけ通り、ほかは middleware が 403。`/api/` を通すのは、設定の `access.apiClientIds` にある client id だけ
- `POST /webhook/github` は Access の外に出し（bypass のアプリ）、Worker が `X-Hub-Signature-256` で確かめる。GET は middleware が 403 を返す

## How to get to it (user POV)

ブラウザで公開先を開くと、Access のログインに飛ぶ。

## Driving it with curl

手元では、`.env` に `DEV_NO_AUTH` を書かずに開発サーバーを立てる。

- `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:<port>/` が 403
- `bun scripts/send-webhook.ts http://127.0.0.1:<port>/webhook/github ping <payload.json> --unsigned` が 401（403 ではない）

Access のログインとサービストークンは手元では確かめられない。公開先で、未認証の GET が Access のログインへの 302 に、署名の無い webhook の POST が Worker の 401 になることを見る。

## Gotchas

- 独自ドメインを使うとき、workers.dev の URL は `lib/settings.ts` が切る。プレビューの URL はいつも切ってある。付け直すと Access を通らない URL ができる
- 署名の無い POST が 302 になったら、bypass の Access アプリが外れている。Worker まで届いていない
