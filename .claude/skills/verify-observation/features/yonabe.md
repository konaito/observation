# yonabe ラベルで Yonabe に PR を頼む

issue に `yonabe` ラベルを付けると、受け口（`routes/webhook/github.ts`）が保存の後に Yonabe の `POST /api/runs` を呼ぶ。決まりは `src/server/yonabe.ts`、D1 の読み書きは `src/server/yonabe-db.ts`、表は `yonabe_requests`。

## Sub-features

- 条件: `issues.labeled`、いま付いたラベルが `yonabe`、issue が open、sender が `yonabe.senders`、アカウントが `allowedAccounts` にいる。他人のラベル、閉じた issue、PR は `skipped` として理由を残す。別のラベルと許可していないアカウントは行を作らない
- 呼ぶのは応答の後（waitUntil）。webhook の応答は呼び出しを待たない
- Idempotency-Key は `X-GitHub-Delivery`。同じ delivery の再送は受け口が duplicate で返すので、呼ばない。付け直しは新しい delivery なので新しい Key で呼ぶ。動いている間は Yonabe が 409 と今の run を返し、`active` として同じ run を結ぶ
- やり直すのは 5xx、つながらない、時間切れ（7秒）だけで3回まで。待ちは1秒、3秒。401・403・404・409・422 は `rejected`、429 は `limited`、Access の 302 は `failed` で、どれも1回で止める
- `yonabe` の設定が無ければ、行も残さず何もしない。設定があって秘密の値が無いと `unconfigured` を残して呼ばない
- PR: `pull_request` の `head.ref` が run の `branch`（`yonabe/issue-N-xxxxxx`）なら、その行に PR を結ぶ。`/item` を開いたとき、終わっていない run と PR の無い done を `GET /api/runs/:id` で1回読み直す（5件まで、4秒）
- 画面: `/item` の `[data-testid=yonabe]` の行。`data-delivery`、`data-outcome`、`data-run-state`、`[data-testid=yonabe-run]`、`[data-testid=yonabe-pr]`

## How to get to it (user POV)

GitHub（スマホでも）で、yonabe ラベルを作った repo の open な issue に `yonabe` を付ける。数分で PR が出る。結果は公開先の `/item?repo=<owner/name>&number=<N>` の「Yonabe」の表で見る。

## Driving it

- `scripts/yonabe-local.sh`。偽の Yonabe（`scripts/fake-yonabe.ts`）を立て、`.env` の `YONABE_URL` をそこへ向ける。repo の名前の最後（`-s429`、`-hang` など）で偽の Yonabe の応え方を選ぶ。判定は `scripts/yonabe-check.ts`
- ラベル: `bun scripts/yonabe-label.ts --list` で候補、`bun scripts/yonabe-label.ts <owner/repo>` で作る

## Gotchas

- `.env` があると yonabe-local.sh は止まる（YONABE_URL を偽物に向けられないため）
- Yonabe に Claude の鍵か、その owner の GitHub のトークンが無いと、POST は 422 で `rejected` になる。issue にはコメントが付かないので、理由は `/item` で見る
- waitUntil が切れると行が `pending` のまま残る。そのときは同じ delivery を GitHub の App の設定（Advanced）から送り直しても、受け口が duplicate で返すので呼ばない。ラベルを付け直す
