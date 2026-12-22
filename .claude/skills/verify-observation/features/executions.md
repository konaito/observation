# 頼んだ仕事の結果を読み、人の答えを待つ

Hook が要求を送った後、相手の仕事が終わるまで状態を読み、結果を Event にする。途中で人の承認、確認、答えが要るときは介入を1つ作り、答えを待つ。決まりは `docs/design/phase-3-executions.md`。処理は `src/core/hooks/track.ts` と `src/core/interventions.ts`、API は `src/server/intervention-api.ts`、表は `executions` の `run_*` と `check_at`、`interventions`。

## Sub-features

- 受け付け: `action.track` のある Hook が送ると、応答の `track.id` から仕事の id を読み、`run_state` を `queued` にする。`acceptStatus` の応答で id が無ければ `failed`、2xx で id が無ければ `unknown`
- 読み取り: 毎分の tick が、`check_at` の来た実行を `CHECKS_PER_TICK` 件まで取り、`track.path` を GET する。間隔は、受け付けられてからの時間の1割で、1分から60分。24時間でやめる
- 結果の Event: 仕事が終わると `execution.<状態>` を1行書く。`after` に `hookId`、`runId`、`artifactUrls`、`error` が入り、元の Event の Resource を引き継ぐ。深さは実行の深さに1を足す
- 何の仕事か: 一覧と1件が、きっかけの Event の Resource（`resource`）、動いた版の Hook の名前（`hookName`）、`track.errorCode` と `track.retryAt` で読んだ失敗の符号と時刻（`runErrorCode`、`retryAt`）を返す。判定は `runfail` の場面
- 仕事の失敗で止める: `policy.stopOnRunFailures` が `true` の Hook は、送った後の結果の `failed` と `unknown` で `consecutive_failures` を1つ足し、`succeeded` で0に戻す。受け付けられただけでは0に戻さない。3で止め、`stoppedReason` は `consecutive_run_failures`。数える文は `src/core/hooks/send.ts` の `COUNT_RUN`
- 期限切れ: 送れないまま期限の切れた実行は、`track` のある Hook では結果の段が `execution.failed`（`after.status` が `expired`）にする。`track` の無い Hook では、送信の段の片づけが `execution.expired` を書く。届いた時点で期限を過ぎていた Event の実行は、dispatch が最初から expired で作る。`track` の無い Hook では、件数を `jobs` の `expired:<Hook の id>` の行に溜め、古い Event を読み終えた回に、Hook ごとに1つの `execution.expired`（`after.count` は合計）を書いて行を消す。処理は `src/core/hooks/overdue.ts`
- 介入: `approval`（送る前）、`review`（`policy.review` の仕事が成功した後）、`question`（`needs_input` で止まったとき）。id は `<実行の id>:<kind>`。`intervention.requested`、`resolved`、`expired` の Event を書く。7日で期限が切れる
- 答え: `POST /api/interventions/:id/respond` は人だけ。先の1人が 200、後の人は 409 と先の答え。人の答えの Event は深さが0に戻る
- 見直し: `delayMinutes` の待ちが終わったときに `resource.` の条件を見直し、合えば承認を頼む。承認待ちの間は、後の tick が拾わない
- yonabe ラベル: `yonabe.hook` に Hook の id を書くと、受け口は Yonabe を呼ばない。詳しくは [yonabe.md](yonabe.md)

## How to get to it (user POV)

README.ja.md の「頼んだ仕事の結果を読む」「人の承認、確認、答えを待つ」「ラベルをHookに任せる」の手順で使う。状態は `GET /api/executions/:id` の `runState`、人の番は `GET /api/interventions` で読む。画面では `/executions/:id` と `/inbox` に出る（[screens.md](screens.md)）。yonabe ラベルの結果は `/item` にも出る。

## Driving it

- `scripts/executions-local.sh`。場面は `--only <場面>` で選ぶ。判定の一覧は `scripts/executions-check.ts`
- 状態をすぐ読ませるには、`UPDATE executions SET check_at = <いま> WHERE check_at IS NOT NULL AND status = 'sent'` の後に tick を呼ぶ。tick の呼び方は [hooks.md](hooks.md)
- 偽の Yonabe は、repo の名前の最後で進み方を選ぶ。`-step` は Hook が読むたびに running、done と進む。`-ask` は質問で止まる。`-done` は1回目の読み取りで終わる。`-fail` は1回目の読み取りで failed（`error.kind` は `limit`、`error.code` は `claude_limit`、`error.resetAt` は `2030-01-02T03:04:05Z` のミリ秒）になる
- 偽の宛先の path が `s429` で終わると、Retry-After の無い 429 を返し続ける
- サービストークンや別の人として呼ぶには、`scripts/fake-access.ts` を立てて `.env` の `CF_ACCESS_TEAM_DOMAIN` を向け、`Host: observation.localhost` と `cf-access-jwt-assertion` を付ける
- README の JSON の例だけを見るには、`bun scripts/readme-check.ts <作業ツリー>`

## Gotchas

- `track` の無い Hook は、相手が受け付けた所で終わる。`execution.*` の Event は、期限切れの `execution.expired` のほかはできない。`question` もできない
- 同じ宛先の同じ path と状態の結果は、Event が1つになる。2つの実行が同じ run を受け取ると、後の実行の結果は Event にならない
- 使い終わった Hook を SQL で止めるときは、`check_at` も消す。止めた Hook の実行も読み続けるので、次の tick の枠を使う
- `execution.*` を受ける Hook は、条件で `event.after.hookId` を絞る。絞らないと、`track` のある別の Hook の結果でも動く
