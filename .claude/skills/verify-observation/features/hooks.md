# Event をきっかけに要求を送る（Hook）

Event を積んだ後、毎分の Cron（`crons/tick.ts`）が Hook の条件と突き合わせ、合えば設定の `targets` にある宛先へ HTTP の要求を1回送る。決まりは `docs/design/phase-2-hooks.md`、承認とクールダウンは `docs/design/phase-3-executions.md` の6章と8章。処理は `src/core/hooks/`、`src/core/interventions.ts`、`src/server/tick.ts`、表は `hooks`、`hook_versions`、`executions`、`interventions`、`jobs`。

## Sub-features

- 発火: `observation_events` の行を `jobs` の `dispatch` の位置から順に読み、実行を `executions` に1行作る。id は `<Hook>:<Event>` なので、同じ組の行は2つできない。有効にする前の Event では動かない
- きっかけ: Event の type、Event の後の待ち（`delayMinutes`）、時刻（`schedule`）。待つ Hook は、時刻が来たときの Resource で `resource.` の条件を見る
- 送信: 秘密の値は送る直前に header と path へ差し込む。`executions` の要求には `{{secret.<名前>}}` のまま残り、応答の先頭に出た値は `***` にする。path に入れた値だけは `{{secret.<名前>}}` に戻す。path に入れる値は英数字と `. _ ~ : -` だけで、ほかの文字があれば送らずに `config` で失敗にする。転送は追わない
- やり直し: 5xx、つながらない、10秒の時間切れは1分と5分を空けて3回まで。429 は `Retry-After` まで Hook を止め、回数に数えない。時刻が来たら断られた1件を先に送り、通ったら止め置いた行を戻す。そのほかの 4xx は1回で `failed`
- 停止: 3件続けて失敗するか、1時間の上限（`maxPerHour`）に達すると Hook を止め、残りを `cancelled` にし、`hook.stopped` の Event を1行書く。人が止めたときは Event を書かない
- 承認: 設定の `targets.<名前>.approval` か Hook の `policy.approval` が `true` なら、組み立てた要求を `waiting`（`approval` は `pending`）で止め、`interventions` に1行作る。人が approve した後の tick で、その要求をそのまま送る。reject なら `cancelled`（`rejected_by_person`）。2回目の答えは 409 と先の答えを返す。答えの無いまま止めた実行を `retry` すると、承認待ちに戻る
- クールダウン: `policy.cooldownMinutes` の間に、同じ Hook と同じ Resource の実行（`waiting`、`pending`、`sending`、`sent`）が先にあれば、後の実行を `skipped`（`cooldown`）にする
- 途中で落ちたとき: 送る前に30秒の持ち時間を取る。持ち時間を過ぎた行は、同じ `Idempotency-Key` で送り直す。`maxAttempts` に達していれば `failed`（`lost`）にする
- 欠けた Event: `events` にあって Core に無い行を、5分おきに写す。受けてから2分は待つ
- 外からの Event: `POST /api/events`。`causedBy` に実行の id を書くと、深さを1つ足す。深さ5以上の Event では送らない
- Polling: 設定の `watches` の URL を読み、`select` の値が前と違えば `watch.changed` の Event を作る。初めて読んだときは作らない
- API: `/api/hooks`（作る、読む、変える、止める、消す、`test`、`run`）と `/api/executions`（読む、`retry`）。形は設計の4.6。`/api/interventions`（読む、`respond`）の形は `docs/design/phase-3-executions.md` の11.2

## How to get to it (user POV)

`POST /api/hooks` に定義を渡して作る。`POST /api/hooks/:id/test` で過去の Event に当てた結果と要求を見てから、`PATCH` で有効にする。送った結果は `GET /api/executions?hook=<id>` で読む。承認が要る Hook では、`GET /api/interventions` で待っている要求を読み、`POST /api/interventions/:id/respond` に `{"decision": "approve"}` か `{"decision": "reject"}` を渡す。同じことは `/hooks` と `/inbox` の画面でもできる（[screens.md](screens.md)）。

## Driving it

- `scripts/hooks-local.sh`。場面は `--only <場面>` で選ぶ。判定の一覧は `scripts/hooks-check.ts`
- tick を手で動かすには、開発サーバーの `/__void/scheduled` に POST する

```sh
curl -s -X POST "http://127.0.0.1:<port>/__void/scheduled" \
  -H 'content-type: application/json' -H "x-void-dev-trigger: $(cat .void/dev-trigger-token)" \
  -d "{\"cron\":\"* * * * *\",\"scheduledTime\":$(date +%s)000}"
```

- 手元では `.env` の `HOOK_TARGETS`、`HOOK_SECRETS`、`WATCHES` が設定ファイルより優先される。値は JSON なので単引用符で囲む。http の宛先は `DEV_NO_AUTH=1` のときだけ使える
- 時刻を待つものは、`executions.due_at`、`hooks.paused_until`、`hooks.next_run_at`、`jobs.next_at` を SQL で過去にしてから tick を呼ぶ

## 本番に出した後

手元の台本は、Cloudflare の Cron、本物の D1、Access のサービストークン、外の宛先を通らない。出した後に1回、README.ja.md の「最初のHookを動かす」の手順で確かめる。`api` は手順7で作る関数である。

1. 手順5で出し直した後、`api hooks` の `tick.lastRunAt` を読み、2分置いてもう一度読む。時刻が進み、`tick.lastError` が `null` なら、毎分の処理が動いている。`tick` が `null` のままなら、15分までは待つ
2. `watches` を設定していれば、同じ応答の `polls` で `failures` が0、`lastError` が `null` なのを見る
3. 手順6〜10で Hook を1つ作り、ラベルを付け直す。issue のコメントが1件だけ増え、3分後も増えないのを見る
4. `api "executions?hook=$HOOK"` が1行で、`status` が `sent`、`attempts` が1なのを見る
5. README の最後の手順で、Hook を消す

`targets` が空の間、tick は何も書かない。`tick.lastRunAt` も進まない。

## Gotchas

- tick の1つの段が失敗しても、`/__void/scheduled` は 200 を返す。失敗は開発サーバーのログの `tick <段>: <理由>` の行で見る
- 人の書き込みは、本文が無くても `content-type: application/json` が要る。無ければ middleware が 403 を返す
- 429 で止まった Hook を進めるときは、`hooks.paused_until` と、429 を受けた実行（`due_at` が `paused_until` と同じ行）の `due_at` を過去にする。ほかの `pending` は `due_at` が `expires_at` と同じ止め置いた行で、その1件が送れた後の tick で、Hook ごとに6件ずつ戻る。`settle` は送る時刻の来た行が無いと tick を足さないので、1件目の tick を流してから呼ぶ
- Polling の初めての tick は、いまの値を覚えるだけで Event を作らない。次の tick の前に `jobs` の `poll:watch:<id>` の `next_at` を過去にしないと、読みにも行かない
- 介入の id は `<実行の id>:approval` で、`:` を含む。path に入れるときは URL エンコードする
- `DEV_NO_AUTH=1` で通すと、答えた人（`respondedBy`）がいつも null になる。メールを残すには、executions-local.sh のように JWT を付けて呼ぶ
- 手元の開発サーバーには1分おきの Cron が無い。tick は呼んだときだけ動く
