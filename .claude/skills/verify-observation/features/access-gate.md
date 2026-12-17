# Access の門

公開先の全体を Cloudflare Access のアプリが守り、`middleware/01.access.ts` が `Cf-Access-Jwt-Assertion` を確かめ直す。

## Sub-features

- JWT が無い、確かめられない要求は middleware が 403 を返す。`access` の設定が無いときも 403
- サービストークンは `/__void/*`（デプロイの確認）と `/api/*` だけ通り、ほかは middleware が 403
- `/api/*` のうちトークンが使える口とメソッドは、client id が設定のどこにあるかで決まる。表は `src/server/access.ts` の `TOKEN_RULES`。表に無い口は、どのトークンも 403

| 口 | `access.apiClientIds` | `access.hookClientIds` | `access.eventClients` |
| --- | --- | --- | --- |
| `/api/items`、`/api/links` | 通す | 断る | 断る |
| GET の `/api/hooks`、`/api/executions` | 通す | 通す | 断る |
| GET のほかの `/api/hooks`、`/api/executions` | 断る | 通す | 断る |
| `POST /api/events` | 断る | 断る | 通す |

- 人は全部の口を使える。`/api/` への書き込みだけは、`content-type` が `application/json` でないものと、別のサイトから送られたもの（`sec-fetch-site`）を 403 で断る。`/api/items` と `/api/links` は前と同じで見ない
- `/mcp` は、`access.mcp.aud` のアプリの JWT だけを受け、ほかの path はその JWT を断る。email があっても人にしない。`access.mcp.proposers` にある呼び手だけが、Hook を作る、直す、試す、止める道具を使える。`access.mcp` が無ければ 404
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
