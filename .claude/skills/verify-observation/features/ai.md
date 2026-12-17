# AI の判定（意味の条件）

Hook の条件の1つを AI に真偽で答えさせる。決まった条件が全部当たった組だけを、tick の判定の段が AI に送る。決まりは `docs/design/phase-5-ai.md`。処理は `src/core/judgment.ts`、送る文と額の計算は `src/core/judge.ts`、AI の相手は `src/judges/`、鍵と設定の読み方は `src/server/judge-env.ts`、表は `judgments` と `ai_calls`。

## Sub-features

- 判定待ち: dispatch と `prepareWaiting` が、決まった条件の当たった組の実行を `waiting`（`due_at = expires_at`）で作り、`judgments` に `queued` の行を書く。次の tick で判定し、true ならその次の tick で送る
- 予約と精算: 呼ぶ前に、上限を見る文と台帳 `ai_calls` に最悪の額を書く文を1つにして流す。答えの後に実額へ直す
- 答えの扱い: true は送るか承認を待つ。false、断り、形の違う答えは `skipped`。時間切れ、408、409、5xx（501、505、529 を除く）は2回までやり直す。429 と 529 は段ごと `retry-after` まで止め、台帳の行を消す。続けて止めるときは、止める時間の下限を5分、10分、20分、30分と延ばす。ほかの 4xx と 501、505 は鍵か設定が変わるまで止める。429 と 529 のほかの答えの無い1回は、予約した最悪の額のまま台帳に残す
- 上限: 1回の額、1つの Hook の1日の回数、全体の1日の回数と額、`/test` の1日の回数。達したら呼ばずに `judge_limited` にし、`judgment.stopped` の Event を1日1回出す
- 読み方: `GET /api/executions/:id` の `judgment` と `untrusted`、`GET /api/ai`（止めと待ちの時刻は ISO の文字列）、MCP の `get_execution`
- 試し: `POST /api/hooks/:id/test` は既定で AI を呼ばない。`{"judge": true}` と MCP の `test_hook` の `judge` は1回呼び、台帳に書く

## How to get to it (user POV)

README.ja.md の「AIの判定」の手順で、設定の `ai` と secret の `AI_API_KEY` を入れ、判定の条件を持つ Hook を作る。結果は `GET /api/executions?hook=<id>&status=skipped` の `errorCode` と、1件の `judgment` で読む。

## Driving it

- `scripts/ai-local.sh`。場面は `--only <場面>` で選ぶ。判定の一覧は `scripts/ai-check.ts`
- 偽の AI は `scripts/fake-ai.ts`（repo の `scripts/`）。答え方は、Hook の問いの頭に書いた `[fake:yes]`、`[fake:if=<語>]`、`[fake:status=503]` などの印で選ぶ。印の一覧はファイルの頭にある
- 手で試すときは、設定の `ai.baseUrl` を `http://127.0.0.1:<偽の AI のポート>` にし、`.env` に `DEV_NO_AUTH=1` と `AI_API_KEY` を書く。`http://` の接続先は DEV_NO_AUTH の手元でだけ通る
- やり直しの時刻は `UPDATE judgments SET due_at = <いま> WHERE finished_at IS NULL`、429 の止めは `UPDATE jobs SET next_at = <いま> WHERE name = 'judge'` で進めてから tick を呼ぶ
- 上限は、`ai_calls` に行を足して近づける。`judgment_id` を NULL にした行は `/test` の回数にも数える

## Gotchas

- 判定待ちの実行は `due_at = expires_at` なので、drive-lib の `settle` は1回目の tick で止まる。`ai-drive.ts` の `drain` は、開いた判定の行が無くなるまで tick を呼ぶ
- 429 の止めと、鍵の誤りの止めは、`jobs` の `judge` の行1つで、全部の Hook に効く。場面をまたいで残すと、後の場面の判定が呼ばれない
- 続けて止めた回数は同じ行の `failures` に残り、`next_at` を進めても、時間がたっても戻らない。残っている間は、1回の tick で1件しか呼ばず、次の 429 で止める時間も長い。tick の判定で 429 と 529 のほかの答えが来ると0に戻る。`ai-drive.ts` の `paused` は、場面の終わりに SQL で0に戻す
- 鍵の誤りの止めは、設定の `ai` と鍵から作る指紋が変わるまで外れない。同じ鍵のまま立て直しても外れない
- 開発サーバーの `.env` の値より、開発サーバーを立てたときの環境変数が勝つ（`@cloudflare/vite-plugin` の `loadEnv`）。ai-local.sh は `.env` に偽の値を置き、鍵は環境変数で渡す。偽の値が AI に届かなかったことを判定で見る。名前が `.env` に無いときに環境変数だけで渡るかは試していない
