# Phase 3の設計: 実行の双方向連携

この文書は、[要件定義](../requirements.md)のPhase 3の設計である。対象のissueは#25である。前提は[Phase 2の設計](phase-2-hooks.md)と、mainに入った実装（`src/core/hooks/`）である。[Phase 4の設計](phase-4-sources.md)と同じ時期に作るので、ぶつかる所は13章と14章に書く。実装は14章の分け方で行う。

## 1. 範囲

Phase 3で作るもの。

- 相手に頼んだ仕事の状態を、Pollingで終わりまで読む仕組み
- 終わった結果を新しいEventにし、次のHookを動かす仕組み
- 送る前の承認、終わった後の確認、途中の質問を、人が答えられる形で持つ表とAPI
- 同じResourceで続けて動かないようにするクールダウン
- `action`ラベルの経路を、設定で選んでHookへ移す仕組み

作らないもの。画面（Phase 6）、MCPのAction、金額の予算、通知専用のAction、Observationから相手の仕事を止めるAPIは作らない。

12の問いへの答えは次の章にある。

| 問い | 選んだ形 | 章 |
| --- | --- | --- |
| 実行の状態 | 送信の結果は`status`、相手の仕事は`run_state`。読み方はHookの`action.track`に書く | 3 |
| 結果の受け取り | Pollingだけで全部できる。相手の知らせは、次の読み取りを早めるだけにする | 4 |
| 結果のEvent | 状態を書く`batch`で1つだけ書く。鍵は宛先、読むpath、状態 | 5 |
| 介入 | `interventions`の表。答えられるのは人だけ。必須の承認は設定の`targets`に書く | 6 |
| `action`ラベルの移し方 | 設定の`action.hook`にHookのidを書いたときだけ移る | 7 |
| クールダウン | `policy.cooldownMinutes`。同じHookと同じResourceで比べる | 8 |
| action（PRを出す側のアプリ）の変更 | 要るものは無い。あればよいものが3つ | 9 |
| 通知 | 足りる。READMEの例にする | 10 |
| API | `/api/interventions`の3つを足し、`/api/executions`に項目を足す | 11 |
| 表 | `executions`に6列、`interventions`の表、部分索引2つ | 12 |
| 分け方 | 5つのissue。骨組みの後に3つを同時に始める | 14 |
| 決めた点と聞く点 | 仮の答えで先に進める | 16 |

## 2. 動かせない条件

#25とPhase 2から引き継ぐ条件。

- 設定を何も変えずに更新した導入先では、`action`ラベルの動き、`/item`の画面、`action_requests`の行が今までと同じである
- 移すときに、止まる時間も二重の起動も作らない
- 必須の承認は、AIにもトークンにも外せない
- 表、列、索引は足すだけにする。前の版に戻しても動く
- `src/core/`に相手の名前を書かない
- 1回のtickのD1の問い合わせと外への要求は、無料プランの50回ずつに収める

設計を決めた事実。

| 事実 | 出どころ |
| --- | --- |
| actionは、同じ`Idempotency-Key`の2回目に、本文を比べずに200で同じrunを返す | 7.2のコードの行。読んだだけで、実物では確かめていない |
| actionは、質問に1回だけ自分で答え、2回目は`failed`（`needs-input`）でrunを終える。スレッドは残り、`POST /api/runs/:id/messages`で続きを頼める | actionの`docs/04-runs-api.md`と`lib/runs.ts`の`nextStep` |
| actionは、状態が変わったことを外へ知らせない。費用も返さない | actionの`publicRun`（`lib/runs.ts`）に項目が無い |
| actionのrunは、1件30分（設定で360分まで）、同時に2件、順番待ちは20件まで | actionの`docs/04-runs-api.md` |
| D1は、`UPDATE`の`RETURNING`の中に、ほかの表を読む副問い合わせを書ける | 手元のD1（miniflare）で1回流した（付録B） |
| 人は、`cloudflared access token`で得たトークンを`cf-access-token`のheaderに付けて、端末からAccessの裏のAPIを呼べる | [Cloudflareの文書](https://developers.cloudflare.com/cloudflare-one/tutorials/cli/)（2026-12-17）。このWorkerでは試していない |

## 3. 実行の状態

### 3.1 2つに分けて持つ

`executions.status`は、要求を相手が受け付けたかである。Phase 2の8つの値と意味を変えない。相手の仕事の状態は、別の列の`run_state`に持つ。

| `run_state` | 意味 | 読み続けるか |
| --- | --- | --- |
| null | 追わない宛先か、仕事がまだ始まっていない | いいえ |
| `queued` | 受け付けられ、順番を待っている | はい |
| `running` | 動いている | はい |
| `needs_input` | 人の答えが無いと進まない | いいえ |
| `succeeded` | 終わった | いいえ |
| `failed` | 失敗した | いいえ |
| `cancelled` | 相手の側で止められた | いいえ |
| `unknown` | 結果を読めないまま終えた | いいえ |

`status`に混ぜない理由は、1つのHookの送信が詰まったかどうかの判定（連続の失敗、1時間の上限、やり直し）が、`status`だけを見ているためである。仕事が失敗しても、送信は成功している。

要件のREQ-19の項目との対応。

| 要件 | 置き場 |
| --- | --- |
| 開始、進行、完了、失敗 | `run_state` |
| 成果物のURL、セッションのURL | `result`（JSON）の`artifactUrls`と`url` |
| 質問、承認の要求 | `interventions`の表 |
| エラー情報 | `result`の`error`。相手の応答の全体は、結果のEventの`payload` |
| 再試行の可否 | 共通の項目は作らない。相手ごとに意味が違うためである。条件には`event.payload`の値を使う |
| 時間 | 受け付けた時刻が`finished_at`、終わったと分かった時刻が`run_finished_at`。相手の側の正確な時刻は`payload` |
| 費用 | 相手が返せば`payload`に入る。actionは返さない |

### 3.2 読み方の書き方

Hookの定義の`action`に`track`を足す。書かない宛先（通知、普通のHTTP）では、今までどおり`sent`が終わりで、`run_state`はnullのままである。

```json
"track": {
  "id": "run.id",
  "path": "/api/runs/{{run.id}}",
  "state": ["run.error.kind", "run.state"],
  "states": {
    "queued": ["queued"],
    "running": ["starting", "running"],
    "needs_input": ["needs-input", "needs-env"],
    "succeeded": ["done"],
    "failed": ["failed"],
    "cancelled": ["cancelled"]
  },
  "url": "run.threadUrl",
  "artifactUrls": ["run.prUrl"],
  "question": "run.error.message",
  "error": "run.error.message",
  "errorCode": "run.error.code",
  "retryAt": "run.error.resetAt"
}
```

| キー | 中身 |
| --- | --- |
| `id` | 必須。送った要求の応答の中で、仕事のidがある場所 |
| `path` | 必須。状態を読むGETのpath。差し込めるのは`{{run.id}}`だけで、必ず1つ以上書く。idは相手から来る値なので、Phase 2の6.3の`path`と同じ符号化と検査を通す |
| `state` | 必須。GETの応答の中で、状態がある場所。5つまでの配列にでき、前から順に見る |
| `states` | 必須。3.1の値ごとに、相手の値を並べる。`succeeded`と`failed`は必ず書く。`unknown`は書けない |
| `url` | 人が開くURLの場所 |
| `artifactUrls` | 成果物のURLの場所。10個まで |
| `question` | `needs_input`のときに、質問の文がある場所 |
| `error` | 失敗の文がある場所 |
| `errorCode` | 失敗の符号の場所。200文字までの文字列か数だけを読む（#157） |
| `retryAt` | やり直せるようになる時刻の場所。UTCのUnixミリ秒の整数だけを読む。文からは読まない（#157） |

- 状態は、`state`を前から見て、値が`states`のどこかにある最初のものに決める。上の例では、`failed`のrunでも`run.error.kind`が`needs-input`なら`needs_input`になる。条件の式を足さずに済む
- 相手の値は文字列にして比べる。`true`や数も書ける
- 同じ相手の値を2か所に書いた定義は断る
- GETの宛先とheaderは、送った要求（`executions.request`）と同じにする。秘密の値の書き場所が1つで済む。`idempotency-key`も付くが、GETでは使われない
- `url`と`artifactUrls`は、`http:`か`https:`で始まるものだけを残す。画面がリンクにするためである
- 読み方は、実行が作られた時の版の定義から引く。`hook_versions`の行は消さないので、Hookを変えた後や消した後でも読める

比べた案。

| 案 | 良い点 | 悪い点 |
| --- | --- | --- |
| (a) 宛先ごとのAdapterをコードで書く | 相手に細かく合わせられる | 相手を足すたびにコードとデプロイが要る。Phase 2の11章で消した、action専用の経路に戻る |
| (b) 設定の`targets`に書く | 同じ宛先のHookで1回書けば済む | 同じ宛先でも、pathごとに応答の形が違う。直すたびにデプロイが要る |
| (c) Hookの定義に書く | デプロイせずに直せる。`test`と版の仕組みがそのまま使える | 同じ宛先のHookに同じことを書く |

(c)にする。同じことを書く手間は、actionを使うHookが数個なので小さい。

### 3.3 送った直後

`attempt()`は、応答を64KBまで読んだ後に、次のように決める。`response_excerpt`は2,000文字で切れるので、idはここで取る。

| 応答 | `status` | `run_state` | 失敗に数えるか |
| --- | --- | --- | --- |
| 2xxか`acceptStatus`で、idがある | `sent` | `queued` | 数えない |
| 2xxで、idが無い | `sent` | `unknown` | 数えない |
| `acceptStatus`（2xxのほか）で、idが無い | `sent` | `failed` | 数えない |
| それ以外 | Phase 2の7.1のとおり | null | Phase 2のとおり |

- idは、空でない文字列か数で、200文字までのものだけを受ける。`.`と`..`のように読むpathが変わるidと、2の53乗を超えて丸まる数は、idが無いものとして扱う
- 3行目は「要求は正しく届いたが、この仕事は断られた」である。閉じたissueや、トークンの無いrepoが当たる。`acceptStatus`に入れておけば、Hookの3件続けての停止に数えない
- どの行でも、結果は5章のEventになる。断られたことが見えないまま終わらない
- `acceptStatus`に入れない4xxは、今までどおり失敗に数え、3件続くとHookが止まる。トークンの誤りのように、全部が失敗する原因に使う

## 4. 結果の読み取り

### 4.1 Pollingだけで全部できる形

新しい段`track`をtickに足す。順番は、Pollingの後、判定の前にする。結果のEventを、同じtickの判定が読めるためである。`src/server/tick.ts`の`needsHooks`は`false`にする。`true`だと、ほかに有効なHookの無い導入先でHookが自動で止まったときに、動いている仕事を読まなくなり、介入の期限も切れない。

段を動かすのは、読む時刻の来た実行か、期限の来た介入があるときだけである。有るかどうかは、tickの始めに動いた印を書く`batch`で、一緒に見る。毎回動かすと、`track`を使わない導入先でもD1の問い合わせが1回増えるためである。

1. 読む時刻の来た実行を、`UPDATE ... RETURNING`で10件まで取る。取った行の`check_at`は2分後に進める（付録Aの`CLAIM_CHECKS`）。同じ`batch`で、期限の切れた介入を閉じる（6.5）
2. 取った行ごとに、GETを5件まで並べて送る。時間切れは10秒で、Phase 2の`deliver()`を使う
3. 全部の結果を1つの`batch`で書く。終わった実行では、結果のEventと介入も同じ`batch`に入れる

`check_at`は次に読む時刻である。`track`のあるHookの実行は、作るときに`check_at`を入れる。索引は`status`が`sent`、`failed`、`expired`の行だけを持つので、送り終わるまでは拾わない。送れなかった実行も同じ段で拾い、結果のEventにする。このため、Phase 2の`lost`と`expired`の文は変えない。

| 読んだ結果 | `run_state` | 次に読む時刻 |
| --- | --- | --- |
| 状態が分かり、まだ終わっていない | その値 | 4.2の間隔 |
| 状態が分かり、終わっている | その値 | 無し |
| 2xxだが、状態の値が`states`に無いか、読めない | 変えない。`result.checkError`に理由 | 4.2の間隔 |
| 404か410 | `unknown` | 無し |
| 429か、`Retry-After`の付いた403 | 変えない。`checkError`に理由 | 4.2の間隔と`Retry-After`の遅いほう。範囲はPhase 2の7.2と同じ |
| ほかの応答、つながらない、宛先が設定に無い | 変えない。`checkError`に理由 | 4.2の間隔 |
| 送ってから24時間たっても終わっていない | `unknown` | 無し |
| `sent`で、仕事のidが無い | 3.3で決めた値のまま。GETは送らない | 無し |
| `status`が`failed`か`expired` | nullのまま。GETは送らない | 無し |
| idから読むpathを組み立てられない | `unknown`。GETは送らない | 無し |

- 読めないことは、Hookの失敗に数えない。仕事はもう始まっていて、Hookを止めても直らないためである
- Hookを止めても消しても、頼んだ仕事は読み続ける。設定の`targets`を空にしたときだけ、tickが何もしないので止まる
- 応答の中の秘密の値は、Phase 2の`masker`で伏せてから読み取り、保存する。`\u0041`の形で書かれた値にも当たるよう、JSONを読んだ後の1つずつの値を伏せる
- 64KBを超えた応答と、1,000段より深いJSONは、読めない応答として扱う。1,000段は、SQLiteのJSONの関数の上限である
- 応答に`url`と`artifactUrls`が無ければ、前に読んだ値を残す
- `error`は2,000文字、`question`は10,000文字で切る。`url`と`artifactUrls`は、2,000文字を超えるものを捨てる
- 1件の読み取りで例外が起きても、ほかの実行は読み終える。例外の起きた実行は、`checkError`に例外の名前を残してまた読む

### 4.2 間隔と回数

次に読むのは、受け付けられてからの経過の1割だけ後にする。下限は1分、上限は60分である。

| 受け付けられてから | 最大の間隔 | この間に読む回数 |
| --- | --- | --- |
| 10分まで | 1分 | 10 |
| 10分から30分 | 3分 | 9 |
| 30分から60分 | 6分 | 6 |
| 1時間から6時間 | 31分 | 18 |
| 6時間から24時間 | 60分 | 21 |

- 1件を24時間読み続けても64回である。64回目は、24時間ちょうどに読んで見切る1回である。回数は、受け付けとtickが分の頭にそろうときの値で、tickが0秒から10秒遅れる例では63回だった（`test/core/hooks/track.test.ts`）
- 仕事が終わってから気づくまでの時間は、かかった時間の約1割までで、60分を超えない。30分で終わる仕事なら3分以内である
- 24時間で読むのをやめる。actionの順番待ち20件が全部30分かかっても、5時間で順番が来る
- 間隔は設定にしない。急ぐときは、4.4の知らせを使う
- `check_at`は分の頭にそろえ、間隔は分に切り上げる。Cronは毎分の頭から数秒ずれて動くので、そろえないと、1分後の予定に次のtickが届かず、1分おきが2分おきになる

固定の1分おきも比べた。30分の仕事で30回、24時間動く仕事で1,440回になり、終わらない仕事が数件あるだけで1回の10件の枠を使い切る。

### 4.3 1回のtickの枠

| 段 | D1の問い合わせ | 外への要求 |
| --- | --- | --- |
| Phase 2の、送信とPollingを除いた段 | 22 | 0 |
| Phase 4のPolling | 8 | 30 |
| 送信（8件） | 16 | 8 |
| 結果の読み取り（10件） | 2 | 10 |
| 合計 | 48 | 48 |

- 22の内訳は、動いた印1、埋める2、時刻のEvent 2、判定9、`waiting` 5、送る前の片づけ2、失敗の理由1である。#56が直したPhase 2の8.2の表（合計47）から、Pollingの5と送信の20を引いた
- 送信は、Phase 4の担当（#48）が`SENDS_PER_TICK`を10から8に減らす（Phase 4の12.1）。全体の上限が1時間300件（1分に5件）なので、8件でも送れる数の上限は変わらない
- 10件を超えて期限が来たら、残りは次のtickに回る。期限の早いものから取る
- 実測は、D1が48回、外への要求の上限の和が48である（`test/tick.test.ts`）。読む時刻の来た実行も期限の来た介入も無いtickでは、結果の読み取りの2回が0回になる。増えるのは、印の`batch`の文1つと、読む行2行である
- 読み取り1回で、D1の読む行は約8、書く行は約4である（付録Bの1回の値）。30分の仕事が1日50件なら、書く行は約3,800で、無料プランの1日の量（10万）の約4%になる

### 4.4 相手から知らせる形

相手が`POST /api/events`を`causedBy`付きで呼んだら、その実行の`check_at`を今にする。Eventはいままでどおり積む。

- 状態は知らせの本文から決めない。次のtickが相手のAPIを読んで決める。知らせが重なっても、順番が入れ替わっても、読み違えない
- 気づくまでの時間は、最大で約1分になる
- 実行のidは、Phase 2の6.4の`x-observation-execution`のheaderで相手に渡っている
- 足す文は、`src/core/store.ts`の`planRecord`が作る`batch`の最後の1文である。違う`causedBy`のEventを一度に受けたら、実行ごとに1文になる。終わった実行と、仕事のidが無い実行では0行になる
- 状態を読むAPIの無い相手は`track`を書かず、Phase 2の形のまま、自分で決めた`type`のEventを送る

結果を知らせの本文から直接書く案は採らない。`eventClients`のトークンを持つ相手なら誰でも、ほかの相手の実行を終わったことにできるためである。

## 5. 結果のEventと連鎖

### 5.1 Eventの形

`source`は`execution`、`type`は次の5つである。

| `type` | いつ |
| --- | --- |
| `execution.succeeded` | `run_state`が`succeeded`になった |
| `execution.failed` | `failed`になった。送れずに終わった実行（`status`が`failed`か`expired`）も含む |
| `execution.cancelled` | 相手の側で止められた |
| `execution.needs_input` | 人の答えを待って止まった |
| `execution.unknown` | 結果を読めないまま終えた |

```json
{
  "executionId": "h_0123456789ab:123",
  "hookId": "h_0123456789ab",
  "hookName": "actionラベルでPRを頼む",
  "status": "sent",
  "runState": "succeeded",
  "runId": "run_example",
  "url": "https://action.example.com/threads/example",
  "artifactUrls": ["https://github.com/example/app/pull/7"],
  "error": null,
  "responseStatus": 202
}
```

- 上は`after`の中身である。キーはいつも全部入れ、無い値はnullにする。Phase 2の差し込みは、値の無いキーを失敗にするためである
- `payload`には、最後に読んだ応答のJSONを入れる。64KBを超えたか、JSONでなければnullにする。GETを送らずに終えた実行では、送った要求への応答（`response_excerpt`）を使う。2,000文字で切れてJSONでなくなったものはnullにする
- `resource_id`は、きっかけのEventと同じにする。次のHookが、`resource.url`や`resource.detail.labels`で元のissueを読める。きっかけのEventが保持期間を過ぎて先に消えていれば、nullにする。結果のEventそのものは書く
- `track`の無い実行では作らない。送るたびにEventが増え、使い道が無いためである。Hookが壊れたことは`hook.stopped`で分かる

### 5.2 因果と深さ

`cause_execution_id`に実行のid、`depth`に実行の深さ足す1を入れる。Phase 2の8.1の決まりと同じで、深さ5以上のEventでは送らない。

```mermaid
flowchart LR
  A[issueにラベル<br>depth 0] --> B[実行1<br>actionに頼む]
  B --> C[execution.succeeded<br>depth 1]
  C --> D[実行2<br>人へ知らせる]
  B --> E[execution.needs_input<br>depth 1]
  E --> F[人が答える<br>intervention.resolved<br>depth 0に戻る]
  F --> G[実行3<br>続きを頼む]
```

人が答えたEventの深さは0に戻す。答えられるのは人だけなので（6.2）、人を通らずに続くループはできない。戻さないと、質問の往復が5回で止まる。因果のidは残すので、さかのぼれる。1時間の上限は、深さとは別に効き続ける。

### 5.3 同じ結果で2回動かない

| 起きること | 止めるもの |
| --- | --- |
| 2つのtickが同じ実行を同時に読む | 取る文が`check_at`を進めるので、1つだけが取る |
| 取った後にtickが落ちる | 2分後に別のtickが取り直す。GETなので、相手の側は変わらない |
| 遅れて戻ったtickが、古い結果を書く | 取ったときの`check_at`と違えば0行になる |
| 状態を書いた後、Eventを書く前に落ちる | 1つの`batch`（1つのtransaction）なので起きない |
| 送れなかった実行を取った後、書く前に、人が`retry`する | `retry`が`check_at`を入れ直すので、状態は0行になる。Eventは、`check_at`がnullの行にだけ書く |
| 2つの実行が同じ仕事を指す | Eventの鍵が`<宛先>:<組み立てたGETのpath>:<状態>`なので、2つ目は入らない |

- 最後の行は、動いているrunがある間にラベルを付け直し、actionが409で同じrunを返したときに起きる。どちらの実行も`succeeded`になるが、Eventと介入は、先に書いた実行の1つだけになる
- 鍵にidでなくpathを使うのは、同じ宛先の別の口（`/jobs/7`と`/builds/7`）でidが重なったときに、片方のEventが捨てられるのを避けるためである
- 仕事のidが無いときの鍵は`<実行のid>:<finished_at>`にする。`retry`した後の2回目の失敗は、別のEventになる
- 相手の知らせのEventと結果のEventは別の`type`である。結果で動かすHookの`trigger`には、`execution.`で始まるものだけを書く。READMEに書く

`execution`と`intervention`は、外から名乗れないようにする。`RESERVED_TYPE_HEADS`（`src/sources/push/adapter.ts`）と`RESERVED_SOURCE`（`lib/settings.ts`）に足す。

## 6. 人への介入

### 6.1 3つの種類

| `kind` | いつ作るか | 答え | 答えた後 |
| --- | --- | --- | --- |
| `approval` | 送る前。`policy.approval`か、設定の`targets.<名前>.approval`が`true` | `approve`、`reject` | `approve`なら次のtickで送る。`reject`なら送らずに終える |
| `review` | `succeeded`の後。`policy.review`が`true` | `approve`、`reject` | Eventになる。次に何をするかは別のHookが決める |
| `question` | `needs_input`になったとき。いつも作る | `answer`（文が必須）、`dismiss` | 同じ |

要件の関与の方式（REQ-15）との対応。自律実行は何も書かない。最終確認は`policy.review`、共同作業は`question`の往復である。AIが途中で人に聞きたくなれば、相手の仕事が`needs_input`になり、途中で切り替わる（REQ-16）。

- `policy.review`は、`track`の無い定義では断る。終わりが分からないためである
- 人が答えたことは、`intervention.resolved`のEventになる。`review`の後にマージなどをするHookは、`execution.succeeded`でなく、こちらを`trigger`にして`event.after.decision`で絞る
- 作ったときは`intervention.requested`、答えの無いまま期限が切れたときは`intervention.expired`のEventを書く。人へ知らせるHook（10章）に使う
- `question`の`dismiss`は、スレッドを開いて直接答えたときなど、Observationから続きを頼まないときに使う

### 6.2 必須の承認を外せないこと

| 置き場 | 変えられる人 | 守れる範囲 |
| --- | --- | --- |
| 設定の`targets.<名前>.approval: true` | 設定を変えてデプロイする人だけ | その宛先へ送る全部のHook。APIからは外せない |
| Hookの`policy.approval: true` | Hookを変えられる人とトークン | そのHookだけ |

**必ず承認が要る宛先は、設定に書く。** Hookの側の`policy.approval`は、書いた人が自分の意思で足す便利な印である。Hookを書けるトークンは、別のHookを同じ宛先に作れるので、`policy.approval`だけでは守れない。READMEにもこのとおりに書く。

| 承認を飛ばす道 | 止め方 |
| --- | --- |
| トークンが介入に答える | `TOKEN_RULES`に書く権限の行を作らない。`respond`の処理も`c.get("caller").kind`が`person`のときだけ進む |
| `run`で承認なしに作る | `runHook`も、判定と同じ関数で承認が要るかを決める |
| `retry`で、承認されていない実行を`pending`に戻す | 承認が要って`approved`でなければ、`pending`でなく承認待ちに戻す。人が断った実行は409にする |
| トークンが、`PATCH`で`policy.approval`を外す | 403にする。人なら外せる。間違って外すのを防ぐためで、上の表のとおり守りの本体ではない |
| 承認の要る宛先の行が、ほかの道で`pending`になる | 送る直前の`attempt()`で、宛先の設定が承認必須なのに`approval`が`approved`でない行を送らず、`failed`（`approval_required`）にする。この失敗は連続の失敗に数えないので、設定を変えて出し直しただけでHookは止まらない。人が`retry`すれば承認待ちに戻る |
| 外から`intervention.resolved`を名乗る | 5.3の予約で断る。名乗れても、承認は`interventions`の行でだけ決まる |

最後の確認は`attempt()`に置く。承認が要るかを決める所が増えても、送る所は1つだからである。`approval`の列は、取る文の`RETURNING`に足すだけで読める。

守れないもの。人としてログインしたブラウザや、`cloudflared access token`の値をAIに渡すと、AIの答えと人の答えは区別できない。READMEに書く。

### 6.3 承認の流れ

承認待ちの実行は、`status`を`waiting`、`approval`を`pending`、`due_at`を`expires_at`と同じにする。期限は7日後である。

| 案 | 良い点 | 悪い点 |
| --- | --- | --- |
| (a) `status`に新しい値を足し、`ACTIVE`に入れる（Phase 2の12.3の案） | 名前が分かりやすい | 部分索引2つを消して作り直す。前の版はその値を知らない |
| (b) `waiting`のまま`approval`の列で分ける | 索引も`ACTIVE`も変えない。停止、削除、期限切れのPhase 2の文がそのまま効く | `waiting`が、時刻を待つ行と承認を待つ行の2つの意味になる |

(b)にする。`waiting`の行を取る文は`due_at`が来た行だけを見るので、承認待ちは拾わない。送信の段は`pending`と`sending`だけを取るので、承認待ちが送られることは無い。APIは`approval`も返すので、見分けられる。

```mermaid
stateDiagram-v2
  [*] --> waiting: 承認が要る
  waiting --> pending: 人がapprove
  waiting --> cancelled: 人がreject、Hookが止まった、消された
  waiting --> expired: 7日
  pending --> sending
  sending --> sent
  expired --> waiting: retry
```

- 承認するのは、組み立て終わった要求（`executions.request`）そのものである。作った後に要求を変える道は無いので、承認した中身と送る中身は同じになる
- `delayMinutes`のあるHookでは、待った後の判定で要求を組み立ててから、承認待ちにする。書くのは`prepareWaiting`の`settle`で、`due_at`と`expires_at`の両方を承認の期限に進める。`due_at`を進めないと、次のtickが同じ行をまた拾う
- 要求を組み立てられないときは、承認を頼まない。Phase 2と同じく`pending`にし、`template`の失敗で終える
- `approve`で、送る期限を今から24時間後に延ばす。延ばさないと、期限の直前の承認が次のtickで切れる

承認の前後に変わったもの。

| 変わったもの | 動き |
| --- | --- |
| Hookの定義 | 承認待ちを残す。送るのは承認した要求のまま。APIは作った版といまの版を返すので、人が見て断れる |
| Hookを止めた、消した | 実行を取り消す。承認しようとすると409になる |
| 元のissueの状態 | 見直さない。人が`resource.url`を開いて決める |
| 宛先の`origin`と秘密の値 | 見直さない。変えられるのは、デプロイする人だけである |

定義を変えたときに承認待ちを取り消す案は採らない。Hookの名前を直しただけで、頼んだことが黙って消えるためである。

### 6.4 2人が同時に答えたとき

`respond`は、次を1つの`batch`で書く（付録A）。

1. `interventions`の行を、`status`が`pending`で、期限の前のときだけ`resolved`にする。承認なら、実行がまだ承認待ちで、Hookが有効なことも同じ文の条件にする
2. 承認なら、実行を`pending`か`cancelled`にする
3. `intervention.resolved`のEventを書く

D1は`batch`を1つのtransactionとして順に行うので、先の1人だけが1で1行を変える。後の人は3つとも0行になり、409と、先の人の答えを受け取る。`approve`と`reject`のどちらが先でも同じである。

### 6.5 期限と、閉じ方

- 期限は、3種類とも作ってから7日である。週末をはさんでも答えられる長さにした
- 期限が切れた行は、tickの`track`の段が50件ずつ`expired`にし、`intervention.expired`のEventを書く。4.1の1つ目の`batch`に入れるので、問い合わせは増えない
- Hookが止まって実行が取り消されても、`interventions`の行はすぐには書き換えない。止める文と期限の文は3つ（`cancelActive`、`CANCEL`、`EXPIRED`）に分かれていて、後で増えたときに書き忘れるためである。読むときに、承認の行は実行の`status`から`cancelled`と出す。行そのものは、期限が来たときに`cancelled`へ書き直す
- 承認待ちの一覧は、この決め方で`pending`の行だけを返す。止めたHookの承認待ちは、次の読み取りからすぐに消える

## 7. actionラベルの移し方

### 7.1 いまの経路との違い

| | いまの経路 | Hookの経路 |
| --- | --- | --- |
| 送るまで | webhookの応答の直後。数秒 | 次のtick。最大で約1分 |
| やり直し | 1秒後と3秒後 | 1分後と5分後 |
| 429 | 1回で終わる。頼み直すにはラベルを付け直す | Hookの全部の送信を止め、1時間後（`Retry-After`があればその時刻）に送る |
| 4xxで断られた | 1件ずつ独立 | `acceptStatus`に入れた値なら独立。入れない値は、3件続くとHookが止まる |
| 途中で落ちた | `pending`のまま残り、送られない | 次のtickが送り直す |
| 回数の上限 | 無し | `policy.maxPerHour` |
| runの状態 | `/item`を開いたときに読む | 4章のPollingで読む。`/item`を開いたときも読む |

#25の「二重起動も、止まる時間も作らない」のため、`acceptStatus`には403、404、409、422を入れる。1つのrepoの設定漏れで、全部のrepoのラベルが止まるのを避けるためである。401とAccessへの302は入れない。どのrepoでも失敗するので、3件で止めて知らせるほうがよい。Accessの設定の誤りが403で返ったときは、Hookは止まらず、1件ずつ`execution.failed`になる。

Hookの定義は、Phase 2の11.1の例に`acceptStatus`の値と`track`（3.2の例）を足したものにする。`ACTION_MODEL`を使う導入先は、`body`に`model`を足す。

### 7.2 二重に起動しない根拠

actionの`origin/main`（67d5cdd）で確かめた。コードを読んだだけで、実物では確かめていない。

| 場所 | 中身 |
| --- | --- |
| `lib/runs.ts` 156〜159行 | `Idempotency-Key`は、表示できるASCIIの200文字まで。`X-GitHub-Delivery`はこの形に当たる |
| `durable-objects/workspace.ts` 1100行 | 鍵のハッシュだけで引く。呼んだトークンも本文も入らない |
| 同 1101〜1109行 | 同じ鍵のrunがあれば、200で返す。利用上限などを断る確認（1110行）より前にある |
| 同 1133〜1134行 | GitHubを読んでいる間に届いた同じ要求を、保存の直前にもう一度見る |
| 同 1161〜1182行 | runと鍵を一緒に保存して、202を返す |

- 同じ鍵なら、本文が違っても先のrunが返る。Phase 2の11.3は「本文が違うと別の扱いになりうる」としていたが、このコードでは起きない
- 断られた要求（4xx、429）の鍵は残らない。後から来た同じ鍵の要求は、新しい要求として扱われる。例外は、runを保存した後にコンテナを起こせず、429を返したときである（1174〜1179行）。鍵が残るので、送り直すと200で`failed`のrunが返り、`execution.failed`になる
- 鍵は、新しいrunが500件積まれると消える（181行と1268〜1272行）。重ねて動かす期間は数日なので届かない

### 7.3 設定で選ぶ形

`action`の設定に、省ける`hook`を足す。

```json
"action": { "url": "https://action.example.com", "senders": ["example"], "hook": "h_0123456789ab" }
```

| `action.hook` | 受け口（`routes/webhook/github.ts`）の動き |
| --- | --- |
| 無い（既定） | いまのまま |
| ある | `action_requests`の行は今までどおり書く。頼まない理由（他人が付けた、閉じたissue）も残す。`ACTION_*`のsecretの有無は見ない。actionは呼ばず、`pending`のまま終える |

比べた案。

| 案 | 良い点 | 悪い点 |
| --- | --- | --- |
| (a) 設定から`action`を外す（Phase 2の11.3） | 足すコードが無い | `/item`の表に、新しい行が出なくなる |
| (b) `"via": "hook"`と書く | Hookのidを書かなくてよい | 実行を主キーで引けない。止まっているのか、条件に合わないのかを画面で言い分けられない |
| (c) `"hook": "<id>"`と書く | 実行のidが`<hook>:<EventのID>`なので主キーで引ける | Hookを作り直したら、設定も直す |

(c)にする。Hookは`PATCH`で直せ、idは変わらないので、作り直すことは少ない。Hookが止まっているときに受け口が代わりに呼ぶ案も考えたが、採らない。人が止めたつもりでも動くためである。

`/item`を開いたとき、`pending`の行を実行から写す。1回の問い合わせで、`delivery_id`から`observation_events`の行を一意索引で引き、実行、Hook、`jobs`の`dispatch`の位置を主キーで引く。写す文は`outcome`が`pending`の行だけを書き換える。受け口の経路が先に書き終えた行は上書きしない。

| 実行 | `outcome` | `reason` |
| --- | --- | --- |
| `sent`で、仕事のidがある | 応答が409なら`active`、ほかは`accepted` | 無し |
| `sent`で、仕事のidが無く、`run_state`がある | `rejected` | `result.error`。nullなら応答の先頭 |
| `sent`で、仕事のidも`run_state`も無い | 写さない | 画面にだけ「Hookに`track`が無いので、runを読めない」と出す |
| `failed`（`rejected`） | `rejected` | 応答の先頭 |
| ほかの`failed`、`expired`、`cancelled`、`skipped` | `failed` | `error_code`。`error`があれば「`error_code`: `error`」にする。`error_code`が無ければ`status` |
| `waiting`、`pending`、`sending` | 写さない | 画面にだけ「承認待ち」「429で15:00に送り直す」のように出す |
| 無い | 写さない | 画面にだけ、下の表の文言を出す |

- 応答の先頭は、いまの経路の`classify`と同じ形にする。JSONに`error`があれば「`error`（`code`）」、無ければ本文を500文字で切る。Hookの経路が伏せた後の`response_excerpt`から作る
- `sent`で仕事のidも`run_state`も無いのは、`track`の無いHookと、Bが入る前に送った実行である。表のとおりに写すと、受け付けられた要求が「断られた」で残るので写さない
- 写した行の`attempts`は、実行の`attempts`にする
- 文言を出す行は、結果の欄を「Hookに任せた」にし、`data-hook`の属性に状態の名前を入れる。D1には書かない
- 429で止め置いた`pending`（`due_at`が`expires_at`と同じ。[Phase 2の7.2](phase-2-hooks.md)）は、`held`にし、「429 で止め置いている。429 を受けた1件が送れたら、順に戻して送る」と出す。止めた時刻の前も後も、`error_code`が`limited`や`transient`でも、この文にする。止め置いた行の`due_at`は期限の時刻で、止めた時刻を過ぎても、戻されるまで送らない。送る時刻や「次の tick で送る」と出すと、その時刻に送ると読めるためである。見分けには、`/executions`と同じ`isHeld`を使う（[Phase 6の3.3](phase-6-dashboard.md)）
- 止め置いた間に組み立てられなかった行（`error_code`が`template`）も`held`にし、「429 で止め置いている。429 を受けた1件が送れたら、戻して失敗にする」と出す。この行は戻された後の処理で、送らずに`template`の失敗で終わるためである
- 止め置いていない、組み立てられなかった`pending`（`error_code`が`template`）は、`unbuilt`にし、「要求を組み立てられなかった（template）。次の tick で失敗にする」と出す。送信の段が送らずに`template`の失敗で終えるためである。見る順は、止め置き、429で止めている時刻（`paused`）の後にする。止めている間は送信の段がそのHookの行を取り出さず、次のtickでは失敗にならないためである。`/executions`の見出しと件数は「次の処理で失敗にする」と出す（[Phase 6の3.3](phase-6-dashboard.md)）
- AIの判定待ちの`waiting`（`approval`がNULLで、`due_at`が`expires_at`と同じ。[Phase 5の3.3](phase-5-ai.md)）は、`judging`にし、「AI の判定待ち。当てはまると答えるまで送らない」と出す。判定待ちの`due_at`は期限の時刻なので、「<時刻> に送る」と出すと、期限に送ると読めるためである。見分けには、`/executions`と同じ`isJudging`を使う

実行が無いときの文言。上の行から順に当てる。

| 場合 | 状態の名前 | 文言 |
| --- | --- | --- |
| `observation_events`に行が無い | `no-event` | CoreにEventが無い（`scripts/backfill-core.ts`で埋まる） |
| Hookの行が無い | `no-hook` | Hook `<id>`が無い |
| Hookが止まっている | `stopped` | Hookが止まっている（3件続けて失敗）。1時間の上限なら（1時間の上限）。人が止めたら括弧を付けない |
| Eventのidが`after_event_id`以下か、受けた時刻が`active_since`より前 | `before-hook` | Hookを有効にする前のラベル |
| Eventのidが`dispatch`の位置より後か、位置が無い | `undecided` | Hookの判定を待っている |
| ほか | `unmatched` | Hookの条件に合わなかった |

`undecided`を分けるのは、ラベルを付けてから次のtickが判定するまでの約1分に「条件に合わなかった」と出し、その後に「受け付けた」へ変わるのを避けるためである。

- 写す処理は、`actionRowsFor`が`ACTION_*`のsecretの有無を見る所より前に置く。secretが無くても、`outcome`と`run_id`は出る
- 写した行には`run_id`と`http_status`が入る。この後は、いまの`actionRowsFor`の読み直しが、`run_state`、PR、スレッドのURLを埋める。読み直しの`set`に`branch`を足す
- PRのwebhookが、`/item`を開くより先に届くと、`linkActionPr`は`branch`の無い行を見つけられない。画面のPRは、読み直しの`prUrl`で埋まる。PRのリンクが出るのは、runが終わった後になる
- `senders`は設定とHookの条件の2か所に書く。ずれると、上の表の最後の行として見える

### 7.4 移す手順

1. `targets.action`と`HOOK_SECRETS`を入れて出す。いまの経路はそのまま動く。`ACTION_*`のsecretは、移した後も消さない。`/item`を開いたときのrunとPRの読み直しと、戻すときに使う
2. Hookを止めたまま作る。`test`で、過去のラベルのEventに当て、`action_requests`の行と比べる
3. 知らせるHook（10章）を、`hook.stopped`と`execution.failed`に向けて作り、有効にする。いまは`/item`に出る失敗に、画面を開かずに気づけるようにするためである
4. `action`のHookを有効にする。ここから、1つのラベルに2つの要求が届く。同じ`Idempotency-Key`なので、runは1つになる。本物のラベルで1回試す
5. 設定に`action.hook`を足して出す。受け口は呼ぶのをやめ、Hookだけになる
6. 戻すときは、`action.hook`を外して出す。その後、毎分の処理が動き、Hookの`pending`と`waiting`の実行が空になったのを確かめてから、Hookを止める。この順番なら、どの時点でも、どちらか1つは動いている。確かめずに止めると、`action.hook`を外す前に届いてまだ送っていないラベルは、どちらからも頼まれない

4の試しで見るもの。

| 見る所 | 期待する値 |
| --- | --- |
| `GET /api/executions?hook=<id>` | `status`が`sent`、`responseStatus`が200、`runId`がある |
| `/item`の表 | `accepted`。runのidが、上の`runId`と同じ |
| actionの`GET /api/runs?repo=<repo>` | そのissueのrunが1つ |
| GitHub | PRが1つ |

### 7.5 実物のactionで、同じ鍵を確かめる手順

7.4の1より前に、親が1回行う。捨ててよいrepoと、`README.mdに1行足す`のような小さいissueを2つ用意する。鍵は`p3-<UNIX秒>-1`と`-2`にする。住所とheaderは、`src/server/action.ts`の`callAction`が使うものと同じにする。

| | 送るもの | 期待する応答 |
| --- | --- | --- |
| 1 | issue 1に、鍵1と`{"repo":"example/sandbox","issue":1,"source":"observation","model":"claude-haiku-5-5"}`。いまの経路の形 | 202。`run.id`を控える（R1） |
| 2 | すぐに、鍵1と、`model`を省いた本文。Hookの形 | 200。`run.id`がR1。`run.model`は1のまま |
| 3 | 動いている間に、違う鍵で1の本文 | 409。`code`が`run_exists`、`run.id`がR1 |
| 4 | issue 2に、鍵2の2つの要求を、`&`で同時に送る。本文は`model`だけを変える | 片方が202、もう片方が200。`run.id`は同じ（R2） |
| 5 | `POST /api/runs/<R1>/cancel`の後に、鍵1で1の本文 | 200。`run.id`がR1、`state`が`cancelled` |

- 見る所は、応答のstatusと`run.id`、`GET /api/runs?repo=example/sandbox`の件数（issueごとに1つ）、GitHubのPRの数である
- 4で両方が202になったら、重ねて動かす期間を作れない。7.4の4と5を入れ替え、止まる時間が1分ほどできる形に直す
- 後片付けは、R1とR2の`cancel`、できたPRとissueを閉じる、`action/issue-`で始まるブランチを消す、の3つである
- 1と4でClaudeを2件起こす。すぐ止めれば、使う量は小さい

## 8. クールダウン

`policy.cooldownMinutes`（1から1,440の整数）を足す。同じHookと同じResourceの実行が、この時間の中にもう1つあれば、後の実行を`skipped`（`cooldown`）にする。

- 数えるのは、`waiting`、`pending`、`sending`、`sent`の実行だけである。`skipped`、`failed`、`expired`、`cancelled`は数えない。失敗した後に付け直したラベルは動く
- Resourceの無いEventは、Resourceの無いEventどうしで比べる
- 時間は、実行を作った時刻から測る。`delayMinutes`で待っている間も数える
- 人とトークンの`run`には効かない。明示した1回だからである。1時間の上限は効く
- 判定は、実行を作る`batch`に1文を足して行う（付録Aの`COOLDOWN`）。問い合わせは増えず、同じtickの中の2つのEventも比べられる

先の1回を動かし、後を捨てる形である。最後の1回を動かしたいときは、Phase 2の`delayMinutes`と`resource.`の条件を使う。

金額の予算は作らない。actionは費用を返さず、月の時間の上限を自分で持っている。費用を返す相手が出たときに決める。

## 9. actionの側の変更

要るものは無い。3章から7章は、いまのactionのAPIだけで動く。

あればよいもの。効きめの大きい順に並べる。

| 変更 | 理由 | 大きさ |
| --- | --- | --- |
| `needs-input`で終わったrunの`error`に、質問の文を入れる | いまの`error.message`は「人の答えを待つ状態が続いたので止めました」である。質問の中身を知るには、スレッドを開く必要がある | 小。`nextStep`が質問を見た所で残し、`publicRun`に項目を1つ足す。issueのコメントには書かない |
| 429に`Retry-After`を付ける | 無いと、Observationは一律1時間止まる。利用上限の時刻は、actionが`claudeHold`に持っている | 小。`routes/api/runs.ts`の1か所 |
| runが終わったら、指定された先へ知らせる | 4.4の形で、気づくまでの時間が約1分になる。Pollingでも30分の仕事で3分以内なので、急がない | 中。住所とトークンの設定が要る |

## 10. 通知

作らない。Phase 2の`http`のActionと宛先で足りる。READMEに次の例を載せる。

```json
{
  "name": "人の番が来たら知らせる",
  "trigger": { "event": ["intervention.requested", "intervention.expired", "execution.failed", "execution.unknown", "hook.stopped"] },
  "conditions": [],
  "action": {
    "type": "http",
    "target": "notify",
    "method": "POST",
    "path": "/send",
    "headers": { "authorization": "Bearer {{secret.token}}" },
    "body": { "text": "{{event.type}}: {{event.after}}" }
  }
}
```

READMEに書く注意。

- 鍵がURLに入る相手（Discordのwebhookなど）には、鍵を`path`の`{{secret.<名前>}}`に書く（Phase 2の6.2）。鍵をそのまま`path`に書くと、D1と`GET /api/hooks`に出る。READMEには、Discordへ送る例を載せる。`origin`は`https://discord.com`、`path`は`/api/webhooks/{{secret.discord_id}}/{{secret.discord_token}}?wait=true`である。`?wait=true`を付けるのは、届かなかったことを応答で知るためである。付けないと、Discordは保存しなかった文でも誤りを返さない
- Discordの`content`は2,000文字までである。`{{event.after}}`の全体を入れると超えることがあり、3回続けて断られると知らせのHookが止まる。短い値だけを入れる。外の人の文を含むので、`allowed_mentions`を`{"parse": []}`にし、`@everyone`などで人を呼ばない
- 通知の宛先には`approval`を付けない。付けると、承認を頼む知らせに、また承認が要る。深さ5で止まるが、知らせは届かない
- 通知のHookには`track`を書かない。結果のEventが生まれないので、自分の失敗で自分が動くことが無い
- 最初は`execution.failed`を外して、数を見てから足してもよい

質問に答えて続きを頼む例も、READMEに載せる。`trigger`は`intervention.resolved`、条件は`event.after.kind`が`question`で`event.after.decision`が`answer`、送るのは`POST /api/runs/{{event.after.runId}}/messages`と`{"text": "{{event.after.text}}"}`である。`track`は3.2の例と同じにする。

- 続きは新しい実行になり、また`needs_input`になれば、また質問が1つできる
- actionの側で「文を受ける」を選んだAPIトークンが要る。別の宛先の名前（`action-answer`など）に分け、ラベルのHookのトークンには許さない。Hookを書けるトークンは、この宛先へ好きな文を送れるようになるためである

## 11. API

### 11.1 一覧

| API | 人 | 読むトークン（`apiClientIds`） | Hookのトークン（`hookClientIds`） |
| --- | --- | --- | --- |
| `GET /api/interventions?status=&limit=` | できる | できる | できる |
| `GET /api/interventions/:id` | できる | できる | できる |
| `POST /api/interventions/:id/respond` | できる | 403 | 403 |
| `GET /api/executions?runState=` | できる | できる | できる |

`TOKEN_RULES`（`src/server/access.ts`）に足すのは、次の1行だけである。`write`を書かないので、どのトークンも`respond`を呼べない。

```ts
{ path: "/api/interventions/*", read: ["api", "hook"] },
```

読むトークンには、承認待ちの要求の中身が見える。いまの`GET /api/executions/:id`と同じ範囲である。秘密の値は`{{secret.<名前>}}`のまま出る。

### 11.2 介入

`status`の既定は`pending`で、期限の近い順に返す。ほかの値（`resolved`、`expired`、`cancelled`、`all`）では、新しい1,000件の中から絞り、新しい順に返す。`limit`は既定50、最大200である。

```json
{
  "interventions": [
    {
      "id": "h_0123456789ab:123:approval",
      "kind": "approval",
      "status": "pending",
      "title": "actionラベルでPRを頼む: ログインできない",
      "question": null,
      "executionId": "h_0123456789ab:123",
      "hook": { "id": "h_0123456789ab", "name": "actionラベルでPRを頼む", "version": 2, "currentVersion": 3 },
      "resource": { "id": "github:example/app#12", "title": "ログインできない", "url": "https://github.com/example/app/issues/12" },
      "request": { "target": "action", "method": "POST", "path": "/api/runs", "headers": {}, "body": {}, "acceptStatus": [] },
      "runId": null,
      "sessionUrl": null,
      "artifactUrls": [],
      "createdAt": "2026-12-17T00:00:00.000Z",
      "expiresAt": "2026-12-24T00:00:00.000Z",
      "decision": null,
      "text": null,
      "respondedBy": null,
      "respondedAt": null
    }
  ]
}
```

- 要件のREQ-17の`context`は、`resource`と`request`に当たる。`title`は、Hookの名前とResourceの題をつないで、読むときに作る
- `request`は承認のときだけ入れる。ほかはnullにする
- `id`は`<実行のid>:<kind>`である。1つの実行に、同じ種類は1つしか作らない

`respond`の本文は`{ "decision": "approve", "text": "任意" }`である。`text`は10,000文字まで。

| 応答 | とき |
| --- | --- |
| 200 | 受け付けた。書いた後の介入を返す |
| 400 | `decision`が種類に合わない、`answer`に`text`が無い、知らないキーがある |
| 403 | 人でない |
| 404 | その`id`が無い |
| 409 | もう答えがある、期限が切れた、実行が取り消された、Hookが止まっている。いまの介入も返す |

### 11.3 実行とHook

`GET /api/executions`と`GET /api/executions/:id`の1件に、次の項目を足す。いまある項目は変えない。

| 項目 | 中身 |
| --- | --- |
| `approval` | null、`pending`、`approved`、`rejected` |
| `runId`、`runState` | 3.1 |
| `runUrl`、`artifactUrls`、`runError` | `result`から |
| `checkError`、`nextCheckAt` | 直前に読めなかった理由と、次に読む時刻。終わっていればnull |
| `runFinishedAt` | 終わったと分かった時刻 |
| `runErrorCode`、`retryAt` | `result`から。`track`に場所を書いたHookの結果にだけある（#157） |
| `resource`、`hookName` | きっかけのEventのResourceと、動いた版のHookの名前。読むときに結ぶ（#157） |

- `resource`は、一覧で返す行を決めた後に主キーで結ぶ。D1の呼び出しは1回のままで、読む行は返す1件につき3行増える。手元のD1（miniflare。Hook30個、版300行、実行2万行、Event5万行、Resource1万行）で1回ずつ数えると、絞らない200件で201行が801行、`runState=failed`の200件で798行が1,398行になった
- `resource`の題、URL、repoは、介入の`resource`と同じ関数で、Sourceの決まりを通してから返す
- `POST /api/hooks/:id/test`の`results`に`needsApproval`を足す。宛先の設定による承認は、Hookの定義を見ても分からないためである
- `PATCH /api/hooks/:id`は、トークンが`policy.approval`を外す変更に403を返す

## 12. 表

マイグレーションは1本にする。ADD COLUMN、CREATE TABLE、CREATE INDEXだけで、いまの表と索引は変えない。

`executions`に足す列。全部nullを許す。

| 列 | 中身 |
| --- | --- |
| `approval` text | 承認。要らなければnull |
| `check_at` integer | 次に読む時刻。追わないか、終わればnull |
| `run_id` text | 相手の仕事のid |
| `run_state` text | 3.1の値 |
| `run_finished_at` integer | 終わったと分かった時刻 |
| `result` text | JSON。`url`、`artifactUrls`、`error`、`checkError`。`track`に書いたときだけ`errorCode`、`retryAt` |

`interventions`の表。

| 列 | 中身 |
| --- | --- |
| `id` text 主キー | `<実行のid>:<kind>` |
| `execution_id` text | 実行 |
| `kind` text | `approval`、`review`、`question` |
| `status` text | `pending`、`resolved`、`expired`、`cancelled` |
| `question` text | 質問の文。無ければnull |
| `decision` text、`text` text | 答え |
| `responded_by` text、`responded_at` integer | 答えた人（Accessのメール）と時刻 |
| `created_at` integer、`expires_at` integer | 作った時刻と期限 |

索引。

| 索引 | 列 | WHERE |
| --- | --- | --- |
| `executions_check_idx` | `check_at` | `check_at IS NOT NULL AND status IN ('sent', 'failed', 'expired')` |
| `interventions_pending_idx` | `expires_at` | `status = 'pending'` |

- 終わった実行と答えの出た介入は索引から外れるので、積み上がっても読む行は増えない。`WHERE`の式は、Phase 2の`ACTIVE`と同じく定数にし、書く所で式を変えない
- 前の版に戻しても、前の版はこの列と表を読まずに動く。承認待ちの行は`waiting`のまま、7日後に`expired`になる。前の版のtickが承認待ちを送ることは無い
- 前の版は承認そのものを知らない。戻している間に届いたEventは承認なしで送り、`retry`は、人が断った実行も期限の切れた実行も`pending`に戻す。どちらも有効なHookでだけ起きるので、承認の要るHookは戻す前に止める。READMEの「前の版に戻す」に書く
- 保持期間は決めない。`executions`と同じく、自動では消さない

## 13. Phase 4との合わせ方

| 所 | ぶつかること | 合わせ方 |
| --- | --- | --- |
| `db/migrations/` | Phase 4の骨組み（#47）の1本は、もうmainにある | その後に、Phase 3の1本を足す。先にほかのマイグレーションがmainに入ったら、自分のファイルを消し、mainを取り込み、`bunx void db generate`を流し直す。触る表は`executions`と新しい表だけで、重ならない |
| `src/core/hooks/types.ts` | #48が`boundaries`を必須に変える | 触る行が違うので、両方を残す |
| `src/core/hooks/send.ts`、`dispatch.ts` | #48が、`prepare`の前の境界、`x-observation-untrusted`、`SENDS_PER_TICK`を変える | 触る関数が違う。#48は`assemble`と`deliver`を変え、`fate`と`insertExecution`には引数の`deps`だけを足した。Phase 3は`fate`、`settle`、`attempt`、`WRITE_RESULT`である |
| `src/server/tick.ts`、`src/server/access.ts` | #53が、段の条件と`/webhook/`の道を変える | どちらも1行足すだけ。後に入るほうが直す |
| データ境界（Phase 4の8.3） | `execution`と`intervention`の決まりが無いと、`{{event.after.runId}}`が「値が無い」になり、次のHookが失敗する | 次の表の行を、`src/sources/boundaries.ts`の`sourceBoundaries`に足す |

8.3に足す行。

| source | 出す | 未信頼 |
| --- | --- | --- |
| `execution` | `**` | `event.payload`、`event.after.error`、`event.after.url`、`event.after.artifactUrls.**` |
| `intervention` | `**` | `event.after.question`、`event.after.url`、`event.after.artifactUrls.**` |

人の答え（`event.after.text`）は未信頼にしない。答えられるのは人だけである。`event.payload`は、最後に`.**`を付けずに書く。`.**`はその値の下にだけ当たるので、応答がJSONの文字列1つのときに印が付かない。

**`resource.`の値は、Resource自身のsourceの決まりで判定する。** 結果のEventの`resource_id`は、GitHubやGmailのResourceを指す。`event.`と同じ決まりを使うと、`execution`の`**`がGmailのResourceの出さない項目まで出してしまう。`exposeScope`（#48）は、`event.`にはEventのsource、`resource.`にはResourceのsourceの決まりを使う。いまのEventでは2つのsourceが同じなので、Phase 2とPhase 4の動きは変わらない。

## 14. 実装の分け方

Aの後に、B、C、Dを同時に始める。Eは台本を先に書き始める。

| | 仕事 | 触るファイル | 依存 |
| --- | --- | --- | --- |
| A | 骨組み | `db/schema.ts`、`db/migrations/`、`src/core/hooks/types.ts`、`src/core/hooks/definition.ts`、`src/core/hooks/track.ts`と`src/core/interventions.ts`（介入を作る文と、期限で閉じる文の`closeDue`は中身まで。ほかは形だけ）、`src/core/hooks/dispatch.ts`と`store.ts`（作る行と`retry`の`check_at`、`run_*`だけ）、`src/server/hook-env.ts`、`src/sources/push/adapter.ts`（予約）、`src/sources/boundaries.ts`（13章の2行）、`lib/settings.ts`、`observation.config.example.json`、`README.md`と`README.ja.md`（設定のキーの行だけ）、`test/settings.test.ts`、`test/core/schema.test.ts`、`test/core/hooks/definition.test.ts`、`test/sources/boundaries.test.ts` | なし（#47と#56はmainにある） |
| B | 結果の読み取り | `src/core/hooks/track.ts`、`src/core/hooks/send.ts`、`src/core/store.ts`、`src/server/tick.ts`と、そのテスト | A |
| C | 介入とクールダウン | `src/core/interventions.ts`、`src/core/hooks/dispatch.ts`、`src/core/hooks/store.ts`、`src/core/hooks/try.ts`、`src/server/hook-api.ts`、`src/server/intervention-api.ts`、`routes/api/interventions/`、`src/server/access.ts`と、そのテスト | A |
| D | actionの移し方 | `src/server/action-db.ts`、`src/server/action.ts`、`routes/item.tsx`、`.claude/skills/verify-observation/`の`features/action.md`と、そのテスト | A |
| E | 台本と文書 | `.claude/skills/verify-observation/`（`executions-local.sh`、偽の相手、`SKILL.md`、`features/executions.md`）、`README.md`、`README.ja.md`、`AGENTS.md` | 書くのはなし。通すにはB、C、D |

型と関数の形。Aが置く。

```ts
export type RunState = "queued" | "running" | "needs_input" | "succeeded" | "failed" | "cancelled" | "unknown"
export type Track = {
  id: string
  path: string
  state: string | string[]
  states: Partial<Record<Exclude<RunState, "unknown">, string[]>> & { succeeded: string[]; failed: string[] }
  url?: string
  artifactUrls?: string[]
  question?: string
  error?: string
}
export type RunResult = { url: string | null; artifactUrls: string[]; error: string | null; checkError: string | null }
export type Targets = Record<string, { origin: string; approval?: boolean }>
// HttpAction に track?: Track、policy に approval?: boolean、review?: boolean、cooldownMinutes?: number
// ErrorCode に rejected_by_person、approval_required、cooldown
```

| 関数 | 置き場 | 役割 |
| --- | --- | --- |
| `readRun(track, body)` | `track.ts` | 応答の本文から、状態、URL、質問、エラーを取り出す。D1に触らない |
| `acceptedRun(track, status, text, mask)` | `track.ts` | 3.3の表。送信の段が、`attempt()`の後に呼ぶ |
| `nextCheckAt(acceptedAt, now)` | `track.ts` | 4.2の間隔。24時間を過ぎていればnull |
| `trackingDue(now)` | `track.ts` | 読むものがあるかを見る文。`tick`が、動いた印の`batch`に入れる |
| `trackRuns(exec, deps)` | `track.ts` | 4.1の段。`tick`が呼ぶ |
| `needsApproval(definition, targets)` | `interventions.ts` | `fate`、`settle`、`runHook`、`retryExecution`、`tryHook`が呼ぶ |
| `openApproval(executionId, now)`、`openAfterResult(...)` | `interventions.ts` | 付録Aの文を返す |
| `respond(exec, id, answer, now)`、`readInterventions(exec, filter, now)`、`readIntervention(exec, id, now)` | `interventions.ts` | 6.4、11.2 |
| `closeDue(now)` | `interventions.ts` | 6.5の文を返す。`trackRuns`が使う。BがCを待たずに済むよう、Aが中身まで書く |

完了条件。

| | 完了条件 |
| --- | --- |
| A | マイグレーションが12章のとおりで、`void db generate`を流し直しても差分が出ない。`track`の検査（必須、`states`の重なり、`{{run.id}}`の無い`path`、`review`だけの定義）をテストで見る。`action.hook`と`targets.<名前>.approval`を書かない設定から、いまと同じvarsができる（足した`ACTION_HOOK`は空）。`execution.`と`intervention.`で始まるEventを外から送ると断られる。介入を作る文と`closeDue`を、重ねて流す、期限の1ミリ秒前、取り消された実行で見る。`replay-compare.sh`と`core-compare.sh`がPASS |
| B | 3.3と4.1の表の全部の行、4.2の間隔をテストで見る。5.3の表の全部の行を、`batch`の間で止めて流し直す形で見る。承認必須の宛先へ、`approval`がnullの`pending`を直接入れても送らない。`track`の無いHookでは、書く文と送る要求が、変える前と同じである。有効なHookが1つも無くなった後も、`tick()`を通して結果を読み、介入の期限が切れる。付録Aの文が、10万行で`executions`を`SCAN`しない。上限いっぱいのtickで`batch`が50回以内、外への要求が50回以内である |
| C | 6.2の表の全部の行を、トークンと人の両方でテストで見る。DELETEして作り直す、2つ目のHookを作る、を含む。宛先の設定が承認必須なら、どの道でも承認待ちになる。6.3の「変わったもの」の表、2人が同時に答える2つの順番、期限の1ミリ秒前、`delayMinutes`のあるHook、8章の数え方を見る。11章の応答の形と、トークンの`respond`が403になることを見る |
| D | `action.hook`が無ければ、応答、`action_requests`、`/item`、actionへの要求がいまと同じである（`replay-compare.sh`と`action-local.sh`がPASS）。あれば、受け口がactionを1回も呼ばず、7.3の表の全部の行が`/item`に出る。PRのwebhookが`/item`を開くより先に届いても、PRが出る |
| E | 下の4つの受け入れ条件を判定する。判定を1か所変えた版でFAILになる。READMEの英日に、`track`、承認と必須の承認の違い、端末から答える方法、質問の往復、通知の例、クールダウン、`action`を移す手順（7.4）、前の版に戻すときの注意を書く |

#25の受け入れ条件と、`executions-local.sh`の判定。偽のaction（`fake-action.ts`）に、読まれるたびに状態を進める動きを足して使う。

| 受け入れ条件 | 判定 |
| --- | --- |
| `action`ラベルによる起動が、汎用のHookとして動く | `action.hook`ありで、署名つきの`issues.labeled`を送る。偽のactionが受けたPOSTが1つで、path、本文、`Idempotency-Key`が`action-local.sh`のときと同じ。重ねて動かす設定では、POSTが2つで`run.id`が1つ |
| 実行結果を新しいEventとして受けられる | 偽のrunを`done`にした後のtickで、`execution.succeeded`が1行できる。`after.artifactUrls`にPRのURLがある。tickをもう1回動かしても1行のまま |
| 複数のHookを連鎖させられる | `execution.succeeded`で動く2つ目のHookが、偽の宛先へ1回だけ送る。実行の`depth`が1。`needs_input`から、人の答え、`/messages`、`succeeded`まで進む |
| 人間の介入要求と実行状態をAPIから取れる | `GET /api/interventions`に承認待ちが出る。トークンの`respond`は403。人の`approve`と`reject`を同時に送ると、200が1つと409が1つで、送った要求は`approve`のとき1つ、`reject`のとき0。`GET /api/executions/:id`の`runState`が`queued`から`succeeded`へ進む |

マージの順。

1. A。列と表ができ、定義に`track`などを書けるようになる。まだ誰も読まない
2. B、C、D。互いに同じファイルを触らないので、順番は問わない
3. E
4. 7.5の実物の確認（親）と、自分の導入先の移行（7.4）

- Aを入れてからCを入れるまでの間は、`policy.approval`を書いても止まらない。黙って通るのを避けるため、Aは`approval`、`review`、`cooldownMinutes`、`targets.<名前>.approval`を「まだ使えない」として断り、Cがその断りを外す。`track`はBが、`action.hook`はDが外す。このため、B、C、Dは`definition.ts`か`lib/settings.ts`の断りの行だけを1か所消す
- #48が先に入っていなければ、Bの枠のテストは`SENDS_PER_TICK`の値から合計を計算して書く
- `db/migrations/`はAだけが作る。列を足す必要が出たら、Aの担当が別のPRで足す
- どのissueもD1を読み書きするので、PR本文のcloudflare-do-safetyの欄に、Phase 2の8.3の表と照らした結果を書く

## 15. 要件との対応

| 要件 | Phase 3での扱い | 章 |
| --- | --- | --- |
| REQ-13 | actionは汎用の`http`と`track`で表す。Notificationは`http`の例にする。MCPとCreateWorkItemは作らない | 3、10 |
| REQ-15、REQ-16 | 作る。人の答えの後は、相手の同じスレッドに続きを頼む | 5、6、10 |
| REQ-17 | 作る。`context`は`resource`と`request`で返す | 6、11 |
| REQ-18、REQ-19 | 作る。費用と再試行の可否は、相手の応答をそのまま残す | 3、4 |
| REQ-20、REQ-21 | 作る | 5 |
| REQ-22 | クールダウンを作る。金額の予算は作らない | 8 |
| REQ-23 | `/api/interventions`を作る | 11 |
| 12章の権限 | 読む、実行する、承認するを分ける。承認は人だけ | 6、11 |

## 16. 決めた点と、聞く点

### 16.1 仮に決めた点

| 点 | 仮の答え | 逆にしたとき |
| --- | --- | --- |
| 読むのをやめる時間 | 24時間 | 伸ばすと、終わらない仕事が枠を使い続ける |
| 介入の期限 | 7日。設定にしない | 短くすると、週末に頼んだ承認が切れる |
| 人の答えで深さを0に戻す | 戻す | 戻さないと、質問の往復が5回で止まる |
| 定義を変えたときの承認待ち | 残す | 取り消すと、名前を直しただけで頼んだことが消える |
| 失敗した仕事の頼み直し | 作らない。ラベルを付け直す | `run`では、同じ`Idempotency-Key`になり、actionが前のrunを返す |
| 2つのHookが同じ仕事を指したとき | 結果のEventは1つ | Hookごとに作ると、ラベルの付け直しで次のHookが2回動く |
| クールダウンの形 | 先の1回を動かし、後を捨てる | 後を動かす形は`delayMinutes`でできる |

### 16.2 親に聞く点

| 点 | 仮の答え |
| --- | --- |
| 人が答える画面を、Phase 6の前に1枚だけ作るか | 作らない。それまでは、`cloudflared access token`を使って端末から答える。スマホからは答えられないので、承認をふだん使いにするのはPhase 6の後になる |
| 13章の「`resource.`はResourceのsourceで判定する」を、#48で入れるか | #48で入れる。#48が終わっていれば、Phase 3のBが直す |
| 9章の「あればよいもの」の上の2つを、actionのissueにするか | する。Phase 3の完了の条件にはしない |

### 16.3 本人に聞く点

無い。お金と規約に当たる決めごとは増えない。7.5の確認で、Claudeを2件起こす。

### 16.4 確かめていないこと

- 7.2の同じ鍵の動き。コードを読んだだけである。7.5で確かめる
- 無料プランのCPU時間（1回10ミリ秒）に、10件のJSONの読み取りが収まるか。Phase 2とPhase 4でも未確認である
- 本番のD1での、付録Aの文。bun:sqliteと手元のD1で流した
- `cloudflared`のトークンで、このWorkerの`respond`を人として呼べるか。Cの担当が、手元でなく親の導入先で1回見る
- 4.3の48は、表の足し算である。Phase 4の12.1にあるとおり、Pollerが結果を書けなかったときの1回をPollingの8に含めるかは、#48が決める。含めなければ、その分だけ増える。Bのテストで数える
- 3.3の応答の分け方と、6.2の送る直前の確認は、試作にも入れていない。Bのテストで見る
- 10章の例で、実際の通知のサービスへ送ること

## 付録A.SQL

`?1`からの番号は、文ごとに付け直す。`now`はミリ秒である。

読む行を取る。`?1`はnow、`?2`はnowと2分の和。

```sql
UPDATE executions SET check_at = ?2
WHERE id IN (SELECT id FROM executions
  WHERE check_at IS NOT NULL AND status IN ('sent', 'failed', 'expired') AND check_at <= ?1
  ORDER BY check_at LIMIT 10)
RETURNING status, id, request, response_excerpt, run_id, run_state, result, finished_at, check_at,
  (SELECT json_extract(v.definition, '$.action.track') FROM hook_versions v
    WHERE v.hook_id = executions.hook_id AND v.version = executions.hook_version) AS track,
  (SELECT json_extract(v.definition, '$.policy.review') FROM hook_versions v
    WHERE v.hook_id = executions.hook_id AND v.version = executions.hook_version) AS review
```

読むものがあるかを見る。動いた印を書く`batch`に入れる。`?1`はnow。

```sql
SELECT EXISTS (SELECT 1 FROM executions
    WHERE check_at IS NOT NULL AND status IN ('sent', 'failed', 'expired') AND check_at <= ?1)
  OR EXISTS (SELECT 1 FROM interventions WHERE status = 'pending' AND expires_at <= ?1) AS due
```

結果を書く。`?7`は、取ったときの`check_at`。

```sql
UPDATE executions SET run_state = ?1, result = ?2, check_at = ?3, run_finished_at = ?4, updated_at = ?5
WHERE id = ?6 AND check_at = ?7 AND check_at IS NOT NULL AND status IN ('sent', 'failed', 'expired')
```

結果のEvent。上と同じ`batch`に入れる。`?1`はtype、`?2`は鍵、`?3`はnow、`?4`はpayload、`?5`は実行のid、`?6`は書いた`run_state`。

```sql
INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth)
SELECT 'execution', ?1, ?2, o.resource_id, NULL, ?3, ?3, NULL,
  json_object('executionId', e.id, 'hookId', e.hook_id, 'hookName', json_extract(v.definition, '$.name'),
    'status', e.status, 'runState', e.run_state, 'runId', e.run_id, 'url', json_extract(e.result, '$.url'),
    'artifactUrls', json(coalesce(json_extract(e.result, '$.artifactUrls'), '[]')),
    'error', coalesce(json_extract(e.result, '$.error'), e.error), 'responseStatus', e.response_status),
  ?4, e.id, e.depth + 1
FROM executions e
LEFT JOIN observation_events o ON o.id = e.event_id
JOIN hook_versions v ON v.hook_id = e.hook_id AND v.version = e.hook_version
WHERE e.id = ?5 AND e.check_at IS NULL AND e.run_state IS ?6 AND e.updated_at = ?3
ON CONFLICT(source, dedup_key) DO NOTHING
```

質問と確認を作る。`?1`はkind、`?2`は質問、`?3`はnow、`?4`は期限、`?5`は実行のid、`?6`は結果のEventの鍵。この実行が結果のEventを書いたときだけ作る。`sent`の実行は`retry`できないので、同じ実行に2つ目の質問は起きない。

```sql
INSERT INTO interventions (id, execution_id, kind, status, question, created_at, expires_at)
SELECT ?5 || ':' || ?1, ?5, ?1, 'pending', ?2, ?3, ?4 FROM observation_events
WHERE source = 'execution' AND dedup_key = ?6 AND cause_execution_id = ?5
ON CONFLICT(id) DO NOTHING
```

承認を作る。実行を作る文、`COOLDOWN`の後に置く。`retry`で承認待ちに戻したときは、同じ行を頼み直しにする。`?1`は実行のid、`?2`はnow。

```sql
INSERT INTO interventions (id, execution_id, kind, status, created_at, expires_at)
SELECT id || ':approval', id, 'approval', 'pending', ?2, expires_at FROM executions
WHERE id = ?1 AND status = 'waiting' AND approval = 'pending'
ON CONFLICT(id) DO UPDATE SET status = 'pending', created_at = excluded.created_at, expires_at = excluded.expires_at,
  decision = NULL, text = NULL, responded_by = NULL, responded_at = NULL
WHERE interventions.expires_at <> excluded.expires_at
```

`delayMinutes`の後に、承認待ちへ進める。`settle`が書く。`?1`はnow、`?2`は承認の期限、`?3`は要求、`?4`は実行のid。この後に、上の承認を作る文を続ける。

```sql
UPDATE executions SET approval = 'pending', due_at = ?2, expires_at = ?2, request = ?3, updated_at = ?1
WHERE id = ?4 AND status = 'waiting' AND approval IS NULL
```

介入のEvent。3つとも、介入、実行、きっかけのEvent、版を主キーでつなぎ、5.1と同じ形で書く。きっかけのEventが保持期間を過ぎて先に消えていても、`resource_id`をnullにして書く。介入を読む文も同じつなぎ方なので、`GET /api/interventions`には`resource`がnullで出る。鍵には種類を入れる。入れないと、頼んだ時刻と答えた時刻が同じミリ秒のときに、答えのEventが捨てられる。試作で1回起きた。

| `type` | 鍵 | `depth` | `after`に入れるもの |
| --- | --- | --- | --- |
| `intervention.requested` | `<介入のid>:requested:<created_at>` | 実行の深さ足す1 | `interventionId`、`kind`、`question`、`expiresAt`、`executionId`、`hookId`、`hookName`、`runId`、`url`、`artifactUrls` |
| `intervention.resolved` | `<介入のid>:resolved:<responded_at>` | 0。`actor`は答えた人 | 上から`expiresAt`を除き、`decision`、`text`を足す |
| `intervention.expired` | `<介入のid>:expired:<expires_at>` | 実行の深さ足す1 | `requested`と同じ |

答える。3つの文を1つの`batch`にする。3つ目は`intervention.resolved`のEventで、`responded_at`と`responded_by`が自分の値の行だけから書く。`?1`はdecision、`?2`はtext、`?3`は人、`?4`はnow、`?5`は介入のid。

```sql
UPDATE interventions SET status = 'resolved', decision = ?1, text = ?2, responded_by = ?3, responded_at = ?4
WHERE id = ?5 AND status = 'pending' AND expires_at > ?4
  AND (kind <> 'approval' OR EXISTS (SELECT 1 FROM executions e JOIN hooks h ON h.id = e.hook_id
    WHERE e.id = interventions.execution_id AND e.status = 'waiting' AND e.approval = 'pending' AND h.enabled = 1))
```

`?1`はdecision、`?2`はnow、`?3`は送る期限（nowと24時間の和）、`?4`は介入のid。

```sql
UPDATE executions SET
  status = CASE WHEN ?1 = 'approve' THEN 'pending' ELSE 'cancelled' END,
  approval = CASE WHEN ?1 = 'approve' THEN 'approved' ELSE 'rejected' END,
  due_at = CASE WHEN ?1 = 'approve' THEN max(?2, coalesce((SELECT paused_until FROM hooks WHERE id = executions.hook_id), 0)) ELSE due_at END,
  expires_at = CASE WHEN ?1 = 'approve' THEN ?3 ELSE expires_at END,
  error_code = CASE WHEN ?1 = 'approve' THEN NULL ELSE 'rejected_by_person' END,
  finished_at = CASE WHEN ?1 = 'approve' THEN NULL ELSE ?2 END,
  updated_at = ?2
WHERE id = (SELECT execution_id FROM interventions
    WHERE id = ?4 AND kind = 'approval' AND status = 'resolved' AND decision = ?1 AND responded_at = ?2)
  AND status = 'waiting' AND approval = 'pending'
```

読むときの介入の状態。`i`は介入、`e`は実行。

```sql
CASE WHEN i.status <> 'pending' THEN i.status
  WHEN i.kind = 'approval' AND e.status = 'expired' THEN 'expired'
  WHEN i.kind = 'approval' AND e.status <> 'waiting' THEN 'cancelled'
  WHEN i.expires_at <= ?1 THEN 'expired'
  ELSE 'pending' END
```

期限で閉じる。先に`intervention.expired`のEventを書く。Eventは、承認のうち実行が`waiting`か`expired`のものと、ほかの種類だけに書く。

```sql
UPDATE interventions SET status = CASE
  WHEN kind = 'approval' AND (SELECT status FROM executions WHERE id = interventions.execution_id) NOT IN ('waiting', 'expired')
  THEN 'cancelled' ELSE 'expired' END
WHERE id IN (SELECT id FROM interventions WHERE status = 'pending' AND expires_at <= ?1 ORDER BY expires_at LIMIT 50)
```

クールダウン。`?1`はnow、`?2`は実行のid、`?3`はHookのid、`?4`は窓の始まり、`?5`はResourceのid。

```sql
UPDATE executions SET status = 'skipped', error_code = 'cooldown', approval = NULL, request = NULL, finished_at = ?1, updated_at = ?1
WHERE id = ?2 AND created_at = ?1 AND status IN ('waiting', 'pending') AND EXISTS (
  SELECT 1 FROM executions x JOIN observation_events o ON o.id = x.event_id
  WHERE x.hook_id = ?3 AND x.created_at > ?4 AND x.rowid < executions.rowid
    AND x.status IN ('waiting', 'pending', 'sending', 'sent') AND o.resource_id IS ?5)
```

送り直す。Phase 2の`retryExecution`の文を次の形に変える。`?5`は、Hookの定義か宛先の設定で承認が要れば1。承認待ちに戻したら、承認を作る文を続ける。

```sql
UPDATE executions SET
  status = CASE WHEN ?5 = 1 AND approval IS NOT 'approved' THEN 'waiting' ELSE 'pending' END,
  approval = CASE WHEN ?5 = 1 AND approval IS NOT 'approved' THEN 'pending' ELSE approval END,
  due_at = CASE WHEN ?5 = 1 AND approval IS NOT 'approved' THEN ?3
    ELSE max(?1, coalesce((SELECT paused_until FROM hooks WHERE id = executions.hook_id), 0)) END,
  expires_at = CASE WHEN ?5 = 1 AND approval IS NOT 'approved' THEN ?3 ELSE ?2 END,
  attempts = 0, lease_until = NULL, response_status = NULL, response_excerpt = NULL, error_code = NULL, error = NULL,
  started_at = NULL, finished_at = NULL, run_id = NULL, run_state = NULL, run_finished_at = NULL, result = NULL,
  check_at = (SELECT CASE WHEN json_extract(v.definition, '$.action.track') IS NULL THEN NULL ELSE ?1 END
    FROM hook_versions v WHERE v.hook_id = executions.hook_id AND v.version = executions.hook_version),
  updated_at = ?1
WHERE id = ?4 AND status IN ('failed', 'cancelled', 'expired') AND approval IS NOT 'rejected'
  AND request IS NOT NULL AND (SELECT enabled FROM hooks WHERE id = executions.hook_id) = 1
```

知らせが来たら、読み取りを早める。

```sql
UPDATE executions SET check_at = ?1
WHERE id = ?2 AND check_at IS NOT NULL AND status IN ('sent', 'failed', 'expired') AND run_id IS NOT NULL AND check_at > ?1
```

## 付録B.手元で確かめた結果

2026-12-17に、main（609fa4f）のマイグレーションに12章の変更を足し、mainの`dispatch`、`prepareWaiting`、`sendDue`、`updateHook`、`deleteHook`と、付録Aの文を組み合わせて流した。新しい文を呼ぶコードは、試作のものである。承認待ちの行と、送った後の`run_id`と`check_at`は、試作が直接UPDATEで作った。`fate`、`settle`、`attempt`、`WRITE_RESULT`を直した形では流していない。

| 確かめたこと | 方法 | 結果 |
| --- | --- | --- |
| 5.3の表の、Eventに関わる行 | bun:sqlite。取る、書くの間で順番を入れ替え、途中で止めて2分後に取り直す | Eventは1つ。遅れた結果は0行 |
| 2人が同時に答える | 同じ。`approve`が先と、`reject`が先 | 先の1人だけが通り、送る数は1と0 |
| 承認と、停止、定義の変更、期限 | 同じ。期限ちょうど、1ミリ秒前、送信の段との前後も見た | 6.3と6.5のとおり |
| `retry` | 同じ。期限切れ、断った、承認の後の失敗、承認なしで作った実行 | 承認を飛ばせない |
| `delayMinutes`の後の承認 | 同じ。待った後に承認待ちへ進め、1時間後のtickを流してから承認した | 拾い直さず、承認の後に1回だけ送る |
| 同じidで、読むpathが違う | 同じ | Eventは2つ |
| クールダウン | 同じ。窓の中、外、別のResource、Resourceなし | 8章のとおり |
| 守りの条件を1つずつ外す | 10通り | 全部で、どれかの判定が落ちた。2つは最初は落ちず、場面を足した |
| 読む行 | `executions`と`observation_events`が10万行、承認待ちが2万5千行で、`EXPLAIN QUERY PLAN`を見た | `SCAN`は無い。14の文すべて |
| D1で動くか | 手元のD1（miniflare）で、取る、書く、2人が同時に答える、を1回流した | 同じ結果。取る文は1件で、読む行7、書く行2 |

bun:sqliteは1つの接続で順に流すので、「同時」は`batch`の順番を入れ替えて作った。
