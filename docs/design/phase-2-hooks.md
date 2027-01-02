# Phase 2の設計: Hook

この文書は、[要件定義](../requirements.md)のPhase 2（Hook Engine）の設計である。対象のissueは#18である。前提は[Phase 1の設計](phase-1-core.md)と、そのコード（`src/core/`、`src/sources/github/`）である。実装はこの文書の分け方（16章）で行う。

## 1. 範囲

Phase 2で作るもの。

- Hookの表とAPI。再デプロイせずに、足す、変える、止める、試すができる
- 決まった規則の条件の判定と、時間を置いた判定
- 登録した宛先へのHTTPの呼び出しと、実行の記録
- 毎分のCron。Eventの判定、送信、やり直し、時刻のEvent、Pollingをここで行う
- `POST /api/events`
- 重複、ループ、呼びすぎ、権限の無い書き込みを止める仕組み
- Hookが自動で止まったことを、Eventとして書く仕組み。知らせるのは、そのEventに当たる別のHookである（7.4）

Phase 2で作らないもの。AIの判定、管理画面、action（PRを出す側のアプリ）の状態の取得と結果の通知、人への介入の要求、外部サービスごとのAdapter、読み取りのAPI（`GET /api/events`など）、MCPサーバーは作らない。

完了条件は次のとおりである。

- 再デプロイせずにHookを足し、変え、止められる
- actionのほかの任意のHTTP APIを呼べる
- 途中でWorkerが落ちても発火を失わず、同じEventで2つの実行を作らない
- Webhookのほかに、Cron、Polling、`POST /api/events`からEventが入る
- Hookが1つも無い導入先では、`replay-compare.sh`がPASSのままである

10の問いへの答えは次の章にある。

| 問い | 選んだ形 | 章 |
| --- | --- | --- |
| Hookの置き場 | D1の`hooks`と`hook_versions`。定義はJSON | 4 |
| 発火 | 毎分のCronが`observation_events`をidの順に読み進める。webhookのrouteは変えない | 5 |
| Action | 設定ファイルの`targets`にある宛先だけ。秘密の値はWorkerのsecret1つに置く | 6 |
| 失敗 | 429は時刻まで止める。直らないエラーは1回、一時的なエラーは3回まで。3件続けて失敗したらHookを止め、止まったことをEventにする | 7 |
| ループと費用 | 連鎖の深さは5まで。1つのHookは1時間20件、全体は300件まで | 8 |
| CronとPolling | Cron Triggerは毎分の1つだけ。位置は`jobs`の表に持つ | 9 |
| `POST /api/events` | Accessの裏に置き、サービストークンごとに`source`を決める | 10 |
| actionラベル | 汎用のHookで表せる。いまのコードは残し、Phase 3で移す | 11 |
| 実行の表 | `executions`。送信の状態と、相手の仕事の状態を分ける | 12 |
| 分け方 | 8つのissue。骨組みの後に4つを同時に始める | 16 |

## 2. 動かせない条件

Phase 1の2章の条件は、そのまま当てはまる。加えて次を前提にする。

- 既存の表と列、vars、secret、binding（`DB`）の名前、いまの応答は変えない。足すだけにする
- 前の版に戻しても、前の版がそのまま動く。`void project rollback`はD1を戻さない
- `src/core/`にSourceの名前を書かない。`src/core/`は`src/sources/`と`src/server/`をimportしない

VoidとCloudflareの文書から確かめたこと。URLの後の日付は、そのページの更新日である。

| 事実 | 出典 |
| --- | --- |
| `waitUntil`は応答の後、30秒までしか延びない。同じ要求の中の全部の`waitUntil`で共有する | [Context](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil)（2026-12-14） |
| Cronの1回は15分まで動く。時刻はUTC。足した後、届くまで最大15分かかり、その間の分は抜けうる | [Limits](https://developers.cloudflare.com/workers/platform/limits/)（2026-12-15）、[Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)（2026-11-18） |
| Cron Triggerの数は、1つのアカウントで無料プランが5、Workers Paidが1,000 | 同じLimits |
| D1の問い合わせは、Workerの1回の起動で無料プランが50回、Workers Paidが1,000回。`batch`は文の数にかかわらず1回と数える | [D1のLimits](https://developers.cloudflare.com/d1/platform/limits/)（2026-11-30） |
| 1回の起動で出せるsubrequestは、無料プランが50、Workers Paidが10,000。Cloudflareのサービスへの要求は、無料プランで1,000まで | 同じLimits |
| `batch`は1つのtransactionで流れ、途中で失敗すれば全部が取り消される | [D1 Database](https://developers.cloudflare.com/d1/worker-api/d1-database/)（2026-12-08） |
| Queueは「少なくとも1回」届ける。無料プランは1日10,000操作で、1件に書き、読み、消すの3操作がかかる | [Delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/)（2026-04-21）、[Queuesの料金](https://developers.cloudflare.com/queues/platform/pricing/)（2026-10-30） |
| `global_fetch_strictly_public`が無いWorkerから同じゾーンのホスト名へ送ると、Cloudflareの安全の設定を通らずにoriginへ届く | [Compatibility flags](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public)（2026-09-18） |
| varsとsecretは1つ5KBまで | 同じLimits |
| `export const cron`は文字列のリテラルでなければならない。導入先ごとに間隔を変えられない | Void 1.14.0の`dist/application-analysis-*.mjs` |
| Voidのqueueには、やり直しを使い切った分の行き先（dead-letter queue）が無い | Voidの同梱文書`docs/guide/queues.md` |
| `void secret put`は、`env.ts`に無い名前を断る | `dist/env-validation-*.mjs`、`docs/reference/cli/secrets.md` |
| `void project rollback`は、戻す先と今の版の両方にtriggerの記録があれば、Cronの予定も戻す。記録が無ければ、今の予定を残す | `dist/cloudflare-operations-*.mjs`の`activateCloudflareExistingVersion` |

最後の行から、前の版に戻した後もCronの呼び出しが続くことがある。前の版には`scheduled`の処理が無いので、その呼び出しは失敗としてログに残るだけで、D1には触らない。

## 3. 全体の流れ

```mermaid
flowchart TB
  W["webhook（いまのまま）"] --> E["observation_events"]
  P["POST /api/events"] --> E
  subgraph T["毎分のCron（tick）"]
    direction TB
    T1["埋める: eventsにあってCoreに無い行"] --> T2["時刻のEventを書く"] --> T3["Polling"] --> T4["判定: idの順に読み、executionsを書く"] --> T5["送る"]
  end
  E --> T4
  T1 --> E
  T2 --> E
  T3 --> E
  T5 -->|"自動で止めたらhook.stopped"| E
  T5 --> X["登録した宛先"]
  X -.->|"causedByを付けて"| P
```

- webhookはEventを書くだけで、Hookを知らない
- 判定と送信は、毎分のCronだけが行う。送る経路が1つなので、上限と停止の確認も1か所になる
- Eventが届いてから送るまでは、最大で約1分かかる

## 4. Hook

### 4.1 置き場の比較

| 軸 | D1の表とAPI | 設定ファイル（vars） | KV |
| --- | --- | --- | --- |
| 再デプロイ | 要らない | 要る。REQ-12を満たさない | 要らない |
| Eventとの一貫性 | 判定と同じ`batch`で読める | 同じWorkerの中では一定 | 書いた後、しばらく古い値を返しうる |
| 足すもの | 表3つ（実行の表を含む） | vars1つ | 新しいbinding |
| 版の履歴 | 表に残る | gitの外なので残らない | 自分で作る |

D1の表を採る。判定の1回の`batch`で、Hook、Event、読み進めた位置を同じ時点の値で読めるためである。

### 4.2 定義の形

定義は1つのJSONで、次の形にする。REQ-09の4つの要素（Trigger、Condition、Action、Policy）に当たる。

```json
{
  "name": "bugラベルを知らせる",
  "trigger": { "event": "github.issue.labeled" },
  "conditions": [
    { "path": "event.payload.label.name", "op": "eq", "value": "bug", "ignoreCase": true },
    { "any": [
      { "path": "event.payload.repository.full_name", "op": "eq", "value": "example/app" },
      { "path": "event.payload.repository.full_name", "op": "eq", "value": "example/site" }
    ] }
  ],
  "action": {
    "type": "http",
    "target": "notify",
    "method": "POST",
    "path": "/messages",
    "headers": { "authorization": "Bearer {{secret.token}}" },
    "body": { "text": "{{event.after.title}}", "number": "{{event.payload.issue.number}}" }
  },
  "policy": { "maxPerHour": 20, "maxAttempts": 3 }
}
```

- `trigger.event`はEventのtypeと完全に一致したときに当たる。文字列か、10個までの配列にする
- `trigger.delayMinutes`を付けると、Eventから決めた分だけ待ってから判定する（4.4）
- `trigger.schedule`は時刻で動かす形で、`{ "cron": "0 9 * * 1-5", "timezone": "Asia/Tokyo" }`と書く（9.2）。`event`とは同時に書けない
- `policy`は省ける。既定は`maxPerHour`が20、`maxAttempts`が3である
- 定義の大きさは16KBまで、条件は20個まで、有効なHookは50個までにする。判定のたびに全部を読むためである

知らないキーは断る。書き間違いを黙って無視すると、条件の無いHookとして動くことがあるためである。

### 4.3 条件

`conditions`は、全部が成り立ったときに真になる。要素を`{ "any": [...] }`にすると、その中の1つが成り立てばよい。入れ子は1段までにする。

| op | 意味 |
| --- | --- |
| `eq` | 同じ値 |
| `in` | `value`の配列に含まれる |
| `contains` | 配列が`value`を含む。文字列なら部分文字列 |
| `gt`、`gte`、`lt`、`lte` | 数どうし、または文字列どうしの大小 |
| `exists` | 値があり、nullでない |
| `empty` | 値が無い、null、空の文字列、空の配列のどれか |

- どの条件にも`"not": true`を付けられる。`"ignoreCase": true`は文字列の大文字と小文字を区別しない
- `path`は`event.`か`resource.`で始まる。配列は番号で引く（`event.payload.labels.0.name`）。自分のプロパティだけを読み、継承した名前は「無い」とする
- 型の違う値の大小は偽にする。値が無いときの`eq`も偽にする

読める値。

| path | 中身 |
| --- | --- |
| `event.id`、`type`、`source`、`deduplicationKey`、`resourceId`、`actor`、`occurredAt`、`receivedAt` | `observation_events`の列。時刻はISO 8601の文字列（UTC、`2026-12-16T00:00:00.000Z`の形）で読む |
| `event.before`、`event.after` | 同じ |
| `event.payload` | 受けた本文。表のpayloadがnullなら、Sourceの読み取りの関数で読む（13.2） |
| `resource.id`、`type`、`externalId`、`title`、`url`、`state`、`data`、`createdAt`、`updatedAt` | `resources`のいまの行。時刻は`event.occurredAt`と同じ形で読む |
| `resource.detail` | Sourceが持つ、ほかの値。GitHubは`item_meta`の`labels`と`assignees` |

ラベルの名前、ラベルを付けた人、届いたままのrepoの名前は、Coreの表に無い。GitHubのpayloadにだけある。`after`に足すと、写す台本が作る行と合わなくなり、`core-compare.sh`が落ちる。そのため、条件が`event.payload`を使うときだけ、既存の`events.payload`をdedup_keyで引く。typeとほかの条件を先に見て、残ったEventの分だけを引く。

条件の判定は自分で書く。候補は次のとおりである（npmの値、2026-12-16）。

| 名前 | 版、ライセンス、更新日 | 合わない点 |
| --- | --- | --- |
| json-logic-js | 2.0.5、MIT、2024-07-09 | 全体の真偽だけを返す。試す（4.6）ときに、どの条件で外れたかを出せない |
| @marcbachmann/cel-js | 8.0.0、MIT、2026-07-07 | 式の文字列を書く言語で、JSONのまま検査できない |
| jsonata | 2.3.3、MIT、2026-12-10 | 値の変換まで行う言語で、範囲が広すぎる |

要る演算は9つである。読むpathを先に調べてpayloadを引くかを決めることと、条件ごとの結果を返すことの2つが要件になる。この2つは、上の3つでは外側に別のコードが要る。

### 4.4 時間を置いた判定

「issueが作られて3日たっても担当者がいない」（REQ-10）は、次の形で表す。

```json
{
  "trigger": { "event": "github.issue.created", "delayMinutes": 4320 },
  "conditions": [
    { "path": "resource.state", "op": "eq", "value": "open" },
    { "path": "resource.detail.assignees", "op": "empty" }
  ]
}
```

- `event.`の条件は、Eventを読んだときに判定する。合えば`executions`に`waiting`の行を作り、`due_at`を待つ時刻にする
- `resource.`の条件と、送る要求の組み立ては、`due_at`が来たときに、そのときの値で行う。合わなければ`skipped`にする。組み立てられなければ、5.3と同じく`request`がnullの`pending`にする
- `delayMinutes`は43,200（30日）までにする
- `delayMinutes`が無いHookは、全部の条件をEventを読んだときに判定する

Resourceの表を定期に全部調べる案は採らない。Event1件に1行を作って待つ形なら、待っている行だけを索引で引ける。

### 4.5 版

`hook_versions`に定義を追記し、`hooks.version`がいまの版を指す。`executions`は発火したときの版の番号を持つので、なぜ動いたかを後から読める。

定義を`hooks`の行に持って上書きする案は、過去の実行の条件が分からなくなるので採らない。実行ごとに定義を写す案は、同じ文を何度も書くので採らない。

定義を変えても、待っている実行は、発火したときの版の定義で判定し、そのとき組み立てた要求を送る。

変えるときは、読んだ版の番号を一緒に送る。番号が違えば409で断る。2つの画面や台本が同時に変えたとき、片方の変更が消えないようにするためである。

版が上がるのは、定義を変えたときだけである。`enabled`だけを変えても上がらない。読んでから書くまでの間に、別の要求かtickが`enabled`を変えていたときも409で断る。

### 4.6 API

| API | 中身 |
| --- | --- |
| `GET /api/hooks` | 一覧。定義、版、状態、止まった理由。`jobs`の`tick`の時刻と直前の失敗、Pollingの状態も返す |
| `POST /api/hooks` | 作る。本文は`{ "definition": ..., "enabled": false }`。`enabled`を省くと止まったままにする |
| `GET /api/hooks/:id` | 1件と、全部の版 |
| `PATCH /api/hooks/:id` | `{ "version": 3, "definition"?: ..., "enabled"?: ... }`。`version`は必ず要る |
| `DELETE /api/hooks/:id` | `hooks`の行を消し、待っている実行を取り消す。`hook_versions`と`executions`は残す |
| `POST /api/hooks/:id/test` | 過去のEventに当てて、条件ごとの結果と、組み立てた要求を返す。送らず、何も書かない |
| `POST /api/hooks/:id/run` | `{ "eventId": 12 }`のEventで、明示して1回動かす |
| `GET /api/executions` | `?hook=`、`?status=`、`?limit=`（50、最大200） |
| `GET /api/executions/:id` | 1件。送った要求と応答の先頭を含む |
| `POST /api/executions/:id/retry` | `failed`、`cancelled`、`expired`の行を、同じ鍵でもう一度送る |

- 作ったHookは、既定では止まっている。試してから有効にする
- `test`の本文が空なら、直近の1,000件のEventからtypeの合うものを新しい順に20件まで調べる。`{ "eventId": 12 }`なら1件だけ調べる。時刻のHookは、いまの時刻で作った仮のEventに当てる
- `test`は、REQ-08の「過去のイベントを新しいHookに対して再評価できること」に当たる。書き込みも送信もしないので、副作用は無い。`run`が「再実行は明示的に指定する」に当たる
- `run`と`retry`は`executions`の行を作るか戻すだけで、送るのは次のtickである。止まっているHookには409を返し、有効にしてから動かすよう伝える。429で止めている間は、`due_at`を`paused_until`にする。どちらも1時間の上限に数える
- `run`は条件を見ず、`delayMinutes`も待たない。いまの版の定義で要求を組み立て、期限は動かした時刻から24時間にする。idは`<hook_id>:m<乱数>`で、同じEventで何度でも動かせる。triggerに当たらないEvent、深さが5以上のEvent、要求を組み立てられないEventは409で断り、行を作らない
- `retry`は、行のidと要求を変えない。回数、エラー、応答、`started_at`を消し、期限を戻した時刻から24時間にする。`started_at`を残すと、1時間の上限に数えずに送ってしまう。`request`がnullの行は409で断る
- 有効なHookは50個までにする。超える`POST`と`PATCH`は409で断る
- 応答の時刻はISO 8601の文字列にする。1つのHookは`{ "hook": ... }`、1つの実行は`{ "execution": ... }`に入れて返す。一覧の実行には、送った要求と応答の先頭を入れない
- 断るときの本文は`{ "error": ..., "details": [...] }`にし、定義の誤りは全部を一度に返す。本文の知らないキーも400にする。`enabled`を書き間違えた要求が200になると、止めたつもりのHookが動き続けるためである
- APIは`HOOK_SECRETS`を読まない。応答に秘密の値が混ざらず、`HOOK_SECRETS`の形が違っていてもHookを止められる
- 宛先が`targets`に無い定義は、登録の時点で400にする
- `test`と`GET /api/executions/:id`が返す要求には、秘密の値を差し込まない。`{{secret.token}}`の文字のまま返す。差し込むと、Hookを書ける人が`test`で秘密の値を読めるためである
- `GET /api/executions`は新しい順に返す。`hook`があれば`executions_hook_idx`で引く。`status`は、`hook`の有無を問わず、直近の1,000件の中から絞る。`hook`が無いときの直近は、rowidの逆順で決める。終わった実行を全部読まないためである

### 4.7 停止

- `PATCH`で`enabled`をfalseにすると、次の送信から止まる。待っている実行（`waiting`と`pending`）は、同じ`batch`で`cancelled`にする
- 待っている分を残さないのは、直してから有効に戻したときに、直す前の要求が送られないようにするためである。要る分は`retry`で送る
- 有効に戻すと、その時点より後のEventだけが対象になる。止めていた間のEventでは動かない。連続の失敗の数、止まった理由、`paused_until`は消す。`paused_until`を残すと、相手が長い`Retry-After`を返した後に、人が原因を直しても最大7日は動かせない。同じ`batch`で、そのHookの`waiting`と`pending`と、持ち時間の切れた`sending`の行を`cancelled`にする。止めた瞬間に判定や送信の途中だった行が残っていても、戻した後に送られない
- 全部を止めるときは、設定ファイルの`targets`と`watches`を空にして出し直す。`targets`だけを空にすると、`watches`の宛先が無くなるので、設定の検査が断る。tickは何もせずに終わる

## 5. 発火

### 5.1 比べた案

満たす条件は3つである。webhookの応答を遅らせない。Actionの失敗でwebhookを失敗にしない。Workerが途中で落ちても発火を失わない。

- 案(a): `record`が新しいと返したEventを、`waitUntil`の中で判定して送る
- 案(b): `record`の後にQueueへ入れ、consumerが判定して送る
- 案(c): `record`の前にHookを読んで判定し、Eventと`executions`を同じ`batch`で書く
- 案(d): webhookはEventを書くだけにする。毎分のCronが、前に読んだidより後のEventを読み、`executions`と読み進めた位置を同じ`batch`で書く

| 軸 | (a) waitUntil | (b) Queue | (c) 同じbatch | (d) idを読み進める |
| --- | --- | --- | --- | --- |
| webhookの応答 | 遅れない | Queueへ送る1往復 | Hookを読む1往復 | 変わらない |
| webhookのrouteの変更 | 要る | 要る | 要る | 要らない |
| Eventを書いた直後に落ちる | 失う | Queueへ入れる前なら失う | 失わない | 失わない |
| `events`とCoreの間で落ちる | 失う | 失う | 失う | 5.4の処理で埋めて動かす |
| 写す台本が先にEventを書く | 動かない | 動かない | 動かない | 動く |
| 前の版に戻している間 | 動かない | 残った分は、保持の期限かやり直しの上限で消えうる | 動かない | 行が残り、戻した後に読む |
| Hookが0件のときの費用 | ほぼ0 | Eventごとに3操作 | Eventごとに1回の問い合わせ | webhookは0。tickごとに1回の問い合わせ |
| 送るまでの時間 | 数秒 | 数秒 | 次のtickまで | 次のtickまで |
| 足すもの | なし | Queueのbinding | Cron（送信とやり直し） | Cron |

案(d)を採る。3つの条件を満たし、動いている受け口を1行も変えずに済む。送るまで最大で約1分かかることが、引き換えになる。

案(a)と案(d)を組み合わせ、応答の後すぐに1回判定する形も作れる。Phase 2では採らない。いまのactionの呼び出しが同じ要求の`waitUntil`の30秒のうち25秒までを使うため、両方が同時に動くと途中で切れうる。早く送る必要が出たら、routeに1行足せば同じ関数を呼べる。

### 5.2 idを読み進めてよい理由

D1は書き込みを1つずつ順に流すので、`observation_events`のidは書き終えた順に大きくなる。小さいidの行が後から現れることは無く、「前に読んだidより大きい行」を読めば抜けない。idはAUTOINCREMENTなので、消した行の番号を使い直すことも無い。

2つのtickが重なって同じEventを読んでも、`executions`の主キーが同じになるので、2行目は入らない。主キーは`<hook_id>:<event_id>`である。読み進めた位置は、大きくなるときだけ書き換える。

### 5.3 判定の手順

1回の判定は、読む`batch`と書く`batch`の2つである。

1. 読む。有効なHookといまの版の定義、`observation_events`の最大のid、前の位置より後のEvent（50件まで）を1つの`batch`で読む
2. 合うHookごとに、`executions`の行を作る文を用意する。`INSERT ... ON CONFLICT(id) DO NOTHING`にする
3. 書く。2の文と、読み進めた位置の更新を1つの`batch`で流す

- 読み始める位置は、前に読んだidと、有効なHookの`after_event_id`の最小の、大きいほうである。Hookが無い間に積まれたEventは読み飛ばす
- 読み終える位置は、50件に達したら最後に読んだid、達しなければ1で読んだ最大のidである
- 3の前に落ちれば、何も書かれず、位置も進まない。次のtickが同じEventから読み直す
- 要求を組み立てられない（差し込む値が無い）ときは、`request`をnullにし、理由を`error`に書いた`pending`の行を作る。送信の段は、この行を送らずに`failed`（`template`）で終える。連続の失敗を数えてHookを止める処理と、止まったことのEventを書く処理を、送信の結果を書く1か所にまとめるためである（7.3）
- 1回に書く文字の合計が8MBを超えたら、そのEventまでで止め、読み終える位置をそのEventのidにする。残りは次のtickが読み直す。大きすぎる`batch`が断られると、位置が進まず、判定が止まったままになるためである。1件のEventは最大で約3.2MB（Hook 50個、要求64KB）なので、`batch`は約11MBに収まり、必ず1件は進む
- 1回のtickで、この手順を1回だけ行う。1分に50件、1日に7万2千件まで追いつける。それより多く届いた分は、次のtickに回る
- `track`の無いHookで、届いた時点で期限を過ぎていた実行は、件数、最後の実行のid、いちばん深い深さを`jobs`の`expired:<HookのID>`の行に足す。古いEventを読み終えた回（50件に達しないか、最後のEventが受けてから24時間以内）に、Hookごとに1つの`execution.expired`を書き、行を消す。有効なHookが無いときも、残った行はEventにして消す。1回の判定ごとに書くと、古いEventが1,050件で21個になり、知らせるHookが1時間20件の上限で止まる。文は`src/core/hooks/overdue.ts`にある
- 件数を足す文は、`dispatch`の位置より後のEventだけを数え、位置を進める文と同じ`batch`で先に流す。2つのtickが重なっても、二重に足さない

### 5.4 eventsとCoreの間で落ちたとき

webhookの受け口は、`events`に書いてから、Coreに書く。この間で落ちるか、Coreの書き込みが失敗すると、Coreの表にEventが無い。GitHubは失敗した配送を自動で送り直さず、手で送り直しても`events`の重複で終わる。

tickは5分ごとに、`events`の前に見たidより後の行のうち、Coreに無いものを写す。文は、Phase 1の写す台本の`eventsStep(lo, hi)`をそのまま使う。処理の途中のwebhookと重ならないよう、受けてから2分たった行までを見る。重なっても、`(source, dedup_key)`の一意の索引で1行になる。

- 写した行の`before`はnullになる。`event.before`を使う条件は合わない
- 初めて動くときは、そのときの`events`の位置を覚えるだけで、写さない。それより前の欠けは`scripts/backfill-core.ts`で埋める。`events`を1回で全部読まないためである
- 埋めたEventは新しいidを持つので、後から届いたEventより後に判定され、送られる。送る順は、受けた順と同じとは限らない（15.7）
- Resourceと関連は埋めない。これまでどおり`scripts/backfill-core.ts`で埋める
- この処理はGitHubだけのもので、`src/sources/github/`に置く。`POST /api/events`は、書けなければ500を返し、送り手が同じ鍵で送り直す
- `events`への書き込みの前に落ちた分は、どこにも記録が無い。これはいまと同じで、GitHubの画面から送り直す

### 5.5 写す台本が先に書いたEvent

#2の申し送りの件は、案(d)で解ける。`record`の戻り値を使わず、表にある行をidで読むので、どちらが先に書いても1回だけ動く。

逆に、過去の行を写すと、新しい行より大きいidを持つ古いEventができる。数万件が発火の候補になるのを、次の2つで防ぐ。

- `received_at`が、Hookを有効にした時刻（`active_since`）より前のEventでは動かない。既存の行を写したときの`received_at`は、元の`events`の値のままである
- 受けてから24時間を過ぎたEventでは送らない。合った分は`expired`の行を残す。要るものは`retry`で送る。`track`の無いHookでは、続いた古いEventの全体で、Hookごとに1つの`execution.expired`を書く（5.3）

24時間の決まりは、前の版に戻していた間のEventを後から写したときにも当てはまる。戻していた間の分は、24時間以内なら送り、過ぎた分は記録だけを残す。

### 5.6 届け方の保証

送信は「少なくとも1回」である。相手が受け取った後、結果を書く前に落ちると、同じ要求をもう一度送る。どの送信にも、実行のidを`Idempotency-Key`として付け、やり直しでも同じ値にする。相手がこの鍵を見れば、2回目は重複と分かる。

鍵を見ない相手に2回届いては困るHookは、`maxAttempts`を1にする。途中で落ちた実行は、送り直さずに`failed`（`lost`）になる。

送っている途中で落ちると、そのHookのほかの実行も、持ち時間（30秒）が切れるまで送られない。同じHookの実行は1件ずつ送るためである（9.1）。tickの40秒目近くに取った実行が落ちると、次のtickでも持ち時間が残り、さらに1分遅れうる。

## 6. Action

### 6.1 呼んでよい宛先

Hookを書ける人が宛先も自由に書けると、次のことが起きうる。

- 書き込みのトークンが漏れると、issueの本文や秘密の値を、知らない相手へ送れる
- 同じゾーンのホスト名へ送ると、その宛先のAccessやWAFを通らずに届く（2章）。Workersでは、これが「内部の宛先」に当たる
- 差し込んだ値が宛先のホスト名を変える

| 案 | 中身 | 評価 |
| --- | --- | --- |
| (a) 何でもよく、内部の宛先だけを断る | HookにURLを書く | 同じゾーンのホスト名の一覧をWorkerは知らないので、断りきれない |
| (b) 設定ファイルの一覧だけ | `targets`に名前とoriginを書き、Hookは名前で指す | 宛先を足すときだけ、設定の変更とデプロイが要る |
| (c) D1の一覧だけ | APIで宛先を足す | デプロイは要らない。書き込みのトークンが漏れると、宛先も足される |

案(b)を採る。送ってよい相手を決める権限を、Hookを書く権限から分けられる。認証の要る宛先では、どのみち端末で秘密の値を入れるので、手間もほとんど増えない。Hookを足す、変える、止めるには、再デプロイは要らない。

```json
{
  "targets": {
    "notify": { "origin": "https://notify.example.com" }
  }
}
```

- `origin`は`https://`とホスト名だけにする。パス、ポート、IPアドレス、`localhost`、自分の`domain`は、`lib/settings.ts`で断る
- 既定は空である。`targets`が空なら、Hookを登録できず、tickはD1を読まずに終わる。既定で外へ送るものは無い
- 組み立てたURLの`origin`が`targets`の値と同じことを、送る直前にもう一度確かめる
- `redirect`は`manual`にし、3xxは失敗にする。転送先へ秘密の値を送らないためである
- `global_fetch_strictly_public`は、既定では足さない。全部の`fetch`にかかるので、いまのactionへの呼び出しの経路が変わりうるためである。同じゾーンの宛先を`targets`に書くとAccessを通らずに届くことは、READMEに書く
- 設定の`globalFetchStrictlyPublic`を`true`にした導入先にだけ足す。フラグが無いと、同じアカウントの`workers.dev`のWorkerへの`fetch`が404（`error code: 1042`）になり、Hookの宛先にできないためである。`fetch`ごとには選べないので、宛先ごとのキーにはしない

### 6.2 秘密の値

| 案 | 中身 | 評価 |
| --- | --- | --- |
| (a) 値ごとにWorkerのsecret | `NOTIFY_TOKEN`などを`void secret put`で入れる | `env.ts`に無い名前は断られる。公開のrepoの`env.ts`に、導入先ごとの名前は書けない |
| (b) 1つのsecretにJSON | `HOOK_SECRETS`に全部の値を入れる | 名前は1つで済む。足すときは全体を入れ直す。5KBまで |
| (c) D1に暗号文、鍵をsecretに置く | APIで値を足せる | 暗号化のコードと、秘密の値を受けるAPIが要る |

案(b)を採る。Hookの定義と`executions`には、秘密の値の名前だけが残る。

```json
{ "notify": { "token": "..." } }
```

- 外側のキーは`targets`の名前にする。`notify`へ送る要求には、`notify`の値しか差し込めない。別の宛先の値を書いた定義は、送る先が許した相手でも届かない
- `{{secret.<名前>}}`は`path`と`headers`の値にだけ書ける。`body`に書いた定義は登録で断る。`body`は送る直前に差し込む段を持たないためである。`track.path`にも書けない
- 値は送る直前に差し込む。`executions.request`には`{{secret.token}}`の文字のまま残す
- 応答の先頭を残すとき、秘密の値と同じ文字列があれば`***`に置き換える。watchがEventのpayloadに残す本文（9.3）も同じにする。watchの本文はHookで別の宛先へ送れるので、置き換えないと、ある宛先の値が別の宛先へ届く
- `path`の秘密の値は、DiscordのwebhookやSlackのIncoming Webhookのように、鍵がURLに入る相手のためにある。決まりは次のとおりである（#117）
  - 差し込む値は、英数字と`.`、`_`、`~`、`:`、`-`だけにする。`..`を含む値と、差し込んだ後に`.`か`..`の区切りができる値も断る。断ったときは送らず、`failed`（`config`）にする。文には名前だけを書き、値は書かない
  - 文字を絞るのは2つのためである。1つは、`/`、`?`、`#`、`%`、`\`を入れさせず、`path`の区切りと`origin`を変えさせないことである。もう1つは、URLの解析（WHATWG URL）が書き換える文字を入れさせないことである。書き換える文字があると、値の一部だけが`%`の形になったURLができ、伏せる処理が見つけられない
  - SlackのIncoming Webhookの住所は`/services/`の後に3つの区切りがある。1つの値に`/`を入れられないので、3つの名前に分けて書く
  - `?`の後のqueryにも書ける。同じ文字の決まりなので、`&`、`=`、`#`を入れて別のqueryを足すことはできない
  - 送る先の`origin`は、今までどおり`targets`で決まる。差し込んだ後のURLの`origin`が宛先と同じかを、送る直前にもう一度確かめる
  - `error`と応答の先頭では、その要求の`path`に差し込んだ値を`{{secret.<名前>}}`の目印に戻す。fetchの例外の文と、相手の応答には、送ったURLが入ることがあるためである。ほかの秘密の値は今までどおり`***`にする。頼んだ仕事の結果（Phase 3の`result`）は`***`のままにする
  - 目印の入った値は、Phase 3の結果のEvent（`after.error`、`payload`）にも入る。別のHookがその値を`body`に差し込んでも、秘密の値には変わらない。`path`では`encodeURIComponent`で`{`が変わる。`headers`は`{{`を含む値を断るので、その実行は`template`で失敗する。結果の値を`***`のままにしたのは、`result`の`url`のように、`headers`に差し込まれうる値で失敗を増やさないためである
  - Workersのトレースは設定で切る（`observability.traces.enabled`を`false`）。トレースは外への`fetch`のURL（`url.full`）を残すので、`path`の秘密の値が残る。トレースを有効にするなら、`path`に秘密の値を書くHookを使わない
  - 相手のホストのログには、URLが残りうる。鍵がURLに入る相手を選んだ時点で、相手の側では避けられない
- Workerのログには、要求のheaderを出さない
- `HOOK_SECRETS`は`env.ts`で`string().optional()`にする。必須にすると、値の無い導入先のデプロイが止まる

### 6.3 差し込み

- 書き方は`{{event.after.title}}`の形だけにする。計算、繰り返し、条件は無い。使える名前は条件の`path`と、`hook.id`、`hook.name`、`execution.id`である
- `body`は、JSONの値の木の文字列を1つずつ置き換える。文字列の全体が1つの差し込みなら、数や配列の型を保つ。JSONの文として連結しないので、題に引用符があっても形は変わらない
- `path`に差し込む値は`encodeURIComponent`を通す。`path`は`/`で始まり、組み立てた後に`..`の区切りがあれば断る。`{{secret.<名前>}}`は組み立てたときには目印のまま残し、送る直前に値を入れる（6.2）
- `headers`に差し込む値に改行か制御文字があれば断る。`host`、`content-length`、`cookie`は書けない
- `headers`に差し込む値に`{{`があれば、送らずに`failed`（`template`）にする。秘密の値は送る直前に`{{secret.<名前>}}`の文字を置き換えるので、issueの題などに`{{secret.token}}`と書かれると、その値が秘密の値に変わり、Hookの書き手が選んでいないheaderで届くためである
- 値が無い差し込みが1つでもあれば、送らずに`failed`（`template`）にする。欠けた要求を送らないためである
- pathがあって値がnullのときは、「値が無い」と分ける。`body`の文字列の全体が1つの差し込みならnullのまま入れ、一部なら空の文字列にする。`path`と`headers`に差し込むときは`failed`（`template`）にする。GitHubは本文が空のissueの`body`をnullで送るので、失敗に数えると、空の本文が3件続いただけでHookが止まるためである
- 組み立てた要求は64KBまでにする
- 組み立てた要求の入れ子は1,000段までにする。要求の全体を1段目と数える。保存した要求には`json_extract`をかけるので、SQLiteのJSONの関数の上限（1,000段）にそろえる。1,001段から約3.2万段の要求は、以前は組み立てていたが、この上限で断るようになった
  - 2026-12-17に、手元のD1（workerd 1.20261207.1、Miniflare 5.20261207.1）で、2,100段までを1段ずつ1回測った。`json_valid`と`json_extract`は、配列でもオブジェクトでも1,000段まで通り、1,001段を断る。Cloudflareの上のD1では測っていない。台本と出力は、本体のcheckoutの`artifacts/132/`に置き、repoには入れていない
  - `bun test`が使うbun:sqliteは、D1より浅い所で断ることがある。macOSのSQLite 3.54.0は、800段まで通り、801段を断る。801段から1,000段の要求を保存して読む動きは、手元のD1で確かめる
- 文字にして差し込む値（`body`の文字列の一部、`headers`、`path`）も、値の入れ子を1,000段までにする。値の全体を1段目と数える。要求は深くならないが、`JSON.stringify`で文字にするときに、要求と同じだけ時間がかかるためである。値に当てる1,000段は、要求の上限と同じ値を仮に置いたもので、SQLiteの上限から決めたものではない
- 入れ子の段は、再帰せずに数える。`JSON.stringify`は、深い値ではstackがあふれるまで進み、あふれるまでに秒の単位でかかるためである

テンプレートのライブラリ（mustache 4.2.0、MIT、2024-10-22）は、結果が文字列だけで、数の型を保てないので使わない。

差し込む値は、外の人が書いた文章を含む。相手がAIのときに指示として読まれないよう、`body`の中で指示とは別のキーに入れることをREADMEに書く。

### 6.4 送る要求

- 付けるheaderは、`content-type: application/json`、`user-agent: observation`、`idempotency-key: <実行のid>`、`x-observation-execution: <実行のid>`である。Hookの`headers`に同じ名前があれば、Hookの値を使う
- 1回の時間の上限は、応答の本文を読み終えるまでで10秒にする
- 応答の本文は64KBまで読み、先頭の2,000文字を`executions`に残す
- 要求は発火のときに組み立てて`executions.request`に残し、やり直しでも同じものを送る。途中でResourceやHookが変わっても、同じ鍵で違う中身を送らないためである

### 6.5 既定の通知先

設定の`notify`に既定の通知先を書くと、Hookは`action`を`{ "type": "notify", "content": "..." }`の短い形で書くか、省ける（#150）。いま使える`kind`は`discord`だけである。

- 定義には短い形のまま残す。`GET /api/hooks`と画面には、書いた人が書いた形が出る。省いた`action`は、保存の前に`{ "type": "notify" }`を足す。省いたまま残すと、`action`を読む所が全部、無い値を扱うことになる
- 要求は、組み立てるとき（`prepareWithin`）に`type: "http"`の形に直す。直した後は6.4のとおりで、`executions.request`、承認、やり直し、秘密の値を伏せる処理は、今の形の要求をそのまま扱う
- `kind`が`discord`の要求は、`path`を`/api/webhooks/{{secret.webhookId}}/{{secret.webhookToken}}?wait=true`、`user-agent`を`DiscordBot (<自分のURL>, 1.0)`、本文を`{ "content": ..., "allowed_mentions": { "parse": [] } }`にする。秘密の値の名前は、すでに出している導入先に合わせて決めた
- `content`を省いた文は、Hookの名前、Eventの種類、資源のURLである。URLは、Sourceの決まりで出してよい値にあるときだけ足す。テンプレートに`{{resource.url}}`を書くと、資源の無いEvent（時刻、Hookの停止）で値が無いために送れず、3回で止まる
- `content`は、組み立てた後に2,000文字（UTF-16の長さ）で切り、`…`で終える。Discordは2,000文字を超えると400を返し、3回続くとHookが止まるからである。切るのは64KBの検査の前にする
- 既定の通知先が無いか、その`target`が`targets`に無いときは、`notify`の形のHookを作る段で断る。前に作ったHookは、組み立てで`template`の失敗になる。`targets`を空にして全部を止めたときに、tickとAPIが落ちないよう、宛先の無い既定の通知先は例外にせず、無いものとして読む

## 7. 失敗

### 7.1 分け方

| 結果 | 扱い | `error_code` |
| --- | --- | --- |
| 2xx、`acceptStatus`にある値 | `sent` | なし |
| 429、`Retry-After`の付いた403 | 時刻までHookごと止め、その後に送る。失敗に数えない | `limited` |
| つながらない、時間切れ、408、5xx | 1分後、その5分後に送る。合わせて`maxAttempts`回まで。`Retry-After`のほうが遅ければそれに従う。7日より先は7日にする | `transient` |
| 3xx、その他の4xx | 1回で`failed` | `rejected` |
| 差し込む値が無い。headerに差し込む値に`{{`がある | 送信の段が、送らずに`failed`にする | `template` |
| 宛先か秘密の値が無い。`path`に入れる秘密の値に使えない文字がある。組み立てたURLの`origin`が宛先と違う | 送らずに`failed` | `config` |
| 送っている途中で落ち、回数が残っていない | `failed` | `lost` |

- `acceptStatus`は、Hookの`action`に書く値の一覧である。「もう動いている」を409で返す相手のためにある
- 存在しないホスト名への`fetch`が、例外になるか5xxになるかは確かめていない。どちらでも3回で止まる

### 7.2 429と利用上限

- `Retry-After`は、秒の数と日付の両方を読む。無ければ1時間、短くても5分、長くても7日にする
- `hooks.paused_until`に時刻を書き、それまではそのHookを1件も送らない。止めるきっかけになった実行は`pending`に戻し、回数を減らし、`due_at`を`paused_until`にする
- 同じ`batch`で、そのHookのほかの`pending`の`due_at`を`expires_at`にする。この文書では、これを止め置くと呼ぶ。止めている間に判定で作る`pending`も、`due_at`を`expires_at`にして作る。送る時刻が来たのに送れない行が溜まると、片づけと取る文が、tickのたびにそれを全部読むためである（8.3）
- 止め置いた行の印は、`status`が`pending`で、`due_at`が`expires_at`と同じことである。判定待ちの行（Phase 5）も`due_at`が`expires_at`と同じだが、`status`が`waiting`なので分かれる
- 時刻が過ぎたら、429を受けた1件だけを先に送る。また429なら、その1件で再び止まる。止め置いた行は書き換えない
- その1件が送れたら、送信の前の片づけで、止め置いた行を`expires_at`の順に6件ずつ`paused_until`の時刻へ戻す。戻すのは、そのHookの`due_at`が`paused_until`までの`pending`と`sending`が6件より少ないときだけである。戻した行のうち送っていない行は、Hookごとに11件までになる
- 6は、1回のtickで送る数の上限（`SENDS_PER_TICK`）と同じである。戻す速さが送る速さの上限と同じなので、戻す側が送るのを遅らせない。数はHookごとに数えるので、溜まったHookが2つあっても、どちらも同じtickに戻して送る
- 戻した行は`due_at`が`paused_until`なので、時刻が明けた後に判定で作った行より先に送る。戻した行がまた429を受けたら、まだ送っていない戻した行をまた止め置く。戻した行のうち止め置き直すのは11件までである。時刻が明けた後に判定で作った行も、このときに1回だけ止め置く
- 溜まった数が`maxPerHour`より多いと、戻した行を送る間に1時間の上限に達し、今までどおりHookを止めて残りを取り消す（8.1）
- 待っている間に24時間を過ぎた実行は送らない。長い停止の後に古い要求がまとめて送られないようにするためである。取る文が`expires_at`を見るので、送る時刻の前でも送られない。`expired`に書き換えるのは、送る時刻が来た後である（付録A）。期限の判定を、送る時刻の来た行だけの索引の範囲で行うためである（8.3）
- 止め置いた行は、`due_at`が`expires_at`なので、期限の時刻に送る時刻を迎えて`expired`になる。溜まった数が多く、期限までに送り切れない分も、今までと同じく`expired`になる
- 同じ宛先のほかのHookは止めない。それぞれが1回ずつ429を受けて止まる
- APIの`run`と`retry`（4.6）、人の承認（Phase 3）、AIの判定（Phase 5）が`pending`にする行は、今までどおり`due_at`を`paused_until`にする。時刻が来ると、429を受けた1件と一緒に先に送る。そこでまた429なら、そのときに止め置く

止めたHookの行を止め置く形は、#55で決めた。前の形は、止めたHookの`pending`の`due_at`を`paused_until`へ送っていた。止めた時刻が来ると、そのHookの行が全部送る時刻を迎える。1件目がまた429なら、全部の`due_at`を次の`paused_until`へ書き換える。止まっている間に1万件のEventが来ると、手元のD1で、1回のtickに30,010行を書いた（15.8）。止める時間が1時間なら、これが1日に24回起きうる。D1の無料プランで書ける行は、1日10万行である。

選べる形は3つあった。宛先が直ったら溜まった分を今までどおり送ることと、宛先が直らない間も書く行が上限で止まることの2つで比べた。

| 形 | 宛先が直った後 | 宛先が直らない間の書く行 |
| --- | --- | --- |
| Hookごとの`pending`の数に上限を置き、超えたらHookを止める | Hookを止めると待っている行を取り消すので、溜まった分を送らない | 上限の数までになる |
| 1回に書き換える数を区切り、残りは次のtickで書き換える | 今までどおり送る | 1回のtickの量は区切れる。429のたびに全部を書き換えるので、1日の量は減らない。書き換えを待つ行は、送る時刻が来たのに送れない行になり、取る文がtickのたびに読む（8.3） |
| 戻ったときに1件だけを先に送る | 今までどおり送る | 429が続く間は、1件の実行とHookの1行だけを書く |

3つ目を採り、2つ目の区切りを、止め置いた行を戻すほうに使う。1つ目は溜まったEventを失う。2つ目だけでは1日の量が減らない。3つ目だけでは、宛先が直ったときに、溜まった全部を1回のtickで戻すことになる。

宛先ごとに止める案もある。状態の表がもう1つ要り、減る呼び出しはHookの数だけなので、採らない。

### 7.3 Hookの自動停止

- 実行が`failed`で終わるたびに、`hooks.consecutive_failures`に1を足す。`sent`で0に戻す。`template`の失敗も、送信の段で`failed`にするので数える（5.3）
- 3になったら`enabled`を0にし、`stopped_reason`に`consecutive_failures`、`stopped_at`に時刻を書く。同じ`batch`で、待っている実行を`cancelled`にし、止まったことのEventを書く（7.4）
- 止めるのは、`enabled`が1の行だけである。人が止めた後に、送っている途中だった実行が失敗で終わっても、`stopped_reason`を書き換えず、Eventも書かない
- 結果を書く`batch`の1つ目の文が0行のとき（持ち時間が切れ、別のtickが取り直した実行）は、数えず、止めない
- 状態は`GET /api/hooks`の`enabled`、`stoppedReason`、`stoppedAt`、`pausedUntil`、`consecutiveFailures`で読む。最後の失敗の中身は`GET /api/executions?hook=<id>&status=failed`で読む

### 7.4 止まったことの知らせ

Hookが自動で止まったら（`consecutive_failures`、`hourly_limit`）、止めるのと同じ`batch`で、止まったことをEventとして書く。知らせるのは、このEventに当たる別のHookである。人が`PATCH`で止めたときは書かない。気づかないまま仕事が始まらなくなるのを避けるためである。

| 列 | 値 |
| --- | --- |
| source | `hook` |
| type | `hook.stopped` |
| dedup_key | `<hook_id>:<stopped_at>` |
| resource_id | `hook:<hook_id>`。Phase 2では`resources`の行を書かない。`resource.`の条件は値が無いとして判定する |
| actor | null |
| occurred_at、received_at | `stopped_at` |
| before、payload | null |
| after | `{"hookId", "name", "version", "reason", "consecutiveFailures", "executionId", "errorCode"}` |
| cause_execution_id、depth | null |

- dedup_keyは、9.2の時刻のEvent（`<hook_id>:<予定の時刻>`）と同じ形にする。sourceが違うので、一意の索引で重ならない。2つのtickが同じ停止を書いても、`stopped_at`が同じなので1行になる
- `reason`は`consecutive_failures`か`hourly_limit`である。`executionId`と`errorCode`は、止めるきっかけになった実行の値である。`hourly_limit`ではnullになる
- きっかけの実行は、因果の列ではなく`after.executionId`に書く。因果の列に入れると、深さ4の連鎖で止まったHookの知らせが深さ5になり、8.1の決まりで送られない。知らせが要るのは、ループで止まったときである
- 書く文は、`hooks`の行を読むINSERT ... SELECTである。その`batch`がHookを止めたときだけ、1行が入る（付録A）。書く`batch`は、送信の結果、`lost`の後、1時間の上限の3つである
- 10.4で、`hook`をsourceとtypeの頭に予約する。`POST /api/events`から`hook.stopped`を送って、知らせのHookを動かせないようにするためである

知らせが続かない理由。

- Hookが止まるのは、有効から無効に変わる1回だけである。止める文は有効な行だけを止め、Eventは同じ`batch`で書く
- 止まったHookは判定の対象から外れる（5.3）。知らせのHookが、自分の停止のEventで動くことは無い。有効に戻せるのは人だけで、戻した後は、その時点より後のEventだけが対象になる
- 知らせのHookが止まると、その停止のEventは、ほかに知らせのHookがあれば、それが送る。どの段でもHookが1つずつ無効になるので、続く数は有効なHookの数（50まで）を超えない
- 知らせのHookが止まっている間に止まった別のHookは、知らせない。`GET /api/hooks`で読む。止めたときにWorkerのログにも1行出す

知らせのHookの例。

```json
{
  "name": "Hookが止まったら知らせる",
  "trigger": { "event": "hook.stopped" },
  "conditions": [],
  "action": {
    "type": "http",
    "target": "notify",
    "method": "POST",
    "path": "/messages",
    "headers": { "authorization": "Bearer {{secret.token}}" },
    "body": { "text": "Hookが止まった: {{event.after.name}}（{{event.after.reason}}）", "hookId": "{{event.after.hookId}}" }
  },
  "policy": { "maxPerHour": 50 }
}
```

`maxPerHour`を50にするのは、有効なHookが一度に全部止まっても、知らせのHookが1時間の上限で止まらないようにするためである。`executionId`と`errorCode`は`hourly_limit`でnullになり、文に差し込むと空の文字列になるので、例では使わない。

## 8. ループと費用

### 8.1 止め方

| ループの形 | 止めるもの |
| --- | --- |
| 呼んだ相手が`causedBy`を付けて`POST /api/events`を呼び、そのEventで別のHookが動く | 連鎖の深さ |
| 呼んだ相手がGitHubのissueを書き換え、そのwebhookで同じHookが動く | 1時間の上限。GitHubは因果のidを返さない |
| 相手が`causedBy`を付けない | 1時間の上限 |

因果のidと深さ。

- `observation_events`に`cause_execution_id`と`depth`を足す。どちらもnullを許す列で、いまの行と前の版が書く行はnullになる。nullの深さは0と読む
- `executions.depth`は、きっかけのEventの深さである。`causedBy`の付いたEventの深さは、その実行の深さに1を足した値にする
- 深さが5以上のEventでは送らない。合ったHookがあれば、`skipped`（`depth_limit`）の行を1つ残す。その先のEventが生まれないので、行は増え続けない
- さかのぼるときは、Eventの`cause_execution_id`、その実行の`event_id`の順にたどる。5段までなので、根のidを別の列に持たない
- Hookが止まったことのEvent（7.4）は、深さを引き継がない。ループで止まったときこそ知らせが要るためである。このEventが続く数は、どの段でもHookが1つずつ無効になるので、有効なHookの数を超えない

回数の上限。

- 1つのHookが1時間に始められる実行は、`policy.maxPerHour`までである。既定は20、最大は300にする
- 上限に達したHookに、送る時刻の来た、まだ始めていない実行（`started_at`がnull）が残っていれば、Hookを止める（`hourly_limit`）。始めた実行のやり直しは、上限に達したHookでも送る。残りは`cancelled`にし、止まったことのEventを書く（7.4）。待たせる形にしないのは、ループになったHookが上限の速さで動き続けるのを避けるためである
- 上限に達した後もEventごとに行を書くと、費用が止まらない。止めたHookは判定の対象から外れるので、行も増えない
- 全体では1時間に300件までにする。達したら、1時間の窓が空くまでどのHookも送らない。どのHookのせいかを決められないので、Hookは止めない
- 数えるのは`executions.started_at`で、やり直しは1件に数える。呼び出しの回数は、この3倍までになる。1回のtickの中でも、新しく始めた分を足して数え、上限に達したHookの新しい実行はそのtickでは取らない
- 2つのtickが重なったときは、1回のtickで送る数（10件）だけ上限を超えうる

REQ-22のクールダウンと、金額の予算は作らない。前者は1時間の上限で足り、後者は相手の費用が分かるPhase 3で決める。定義はJSONなので、`policy`にキーを足すだけで済む。

### 8.2 費用の見積もり

1日5,000件のEvent、有効なHook3つ、1日50件の実行を仮に置く。1回あたりの行数は、手元のD1の`meta`で1回測った値（15.3）である。

| 1日あたり | 読む行 | 書く行 |
| --- | --- | --- |
| tickの固定分（1,440回） | 約24,500。1回17行（Hookと定義、位置、最近1時間の実行） | 2,880（動いた印と、最後まで通った時刻） |
| Eventを読み進める | 約10,000。1件に2行 | 1,440まで（位置） |
| 5分ごとに埋める | 約15,600。1件に3行（見積もり）と、1回2行 | 288まで（位置） |
| payloadを引く（1割と仮定） | 約1,000 | 0 |
| 実行50件 | 約1,500 | 500。1件に10行 |
| 合計 | 約5万3千 | 約5,100 |

- 1か月では、読む行が約160万、書く行が約15万になる。Workers Paidの月の込みの量（読む行250億、書く行5,000万）の1%に届かない
- 無料プランの1日の量（読む行500万、書く行10万）に対しては、約1%と約5%である
- Cronの起動は1か月に43,200回で、Workerの要求に数える。Workers Paidの込みの量は1,000万回である
- `targets`が空の導入先では、Cronが起動してすぐ終わる。D1は読まない
- `(type, id)`の索引は足さない。Eventは1回だけidの順に読むので使わず、足すとEventごとに書く行が1つ増える

1回のtickのD1の問い合わせは、無料プランの上限の50回に収める。`batch`を1回と数えて、最も多いときの内訳は次のとおりである。実装でこの数を超えないことを、Eのテストで見る。

| 段 | 1回のtickで行う量 | 問い合わせ |
| --- | --- | --- |
| 動いた印を書き、有効なHookを読む | 1回 | 1 |
| 埋める | idの範囲1つ | 2 |
| 時刻のEvent | 来ている予定を読む1、全部を1つの`batch`で書く1 | 2 |
| Polling | 2つまで。取り合いの1、結果の書き込みが1つに1。書けなかったときは、理由を書く1を足す | 5 |
| 判定 | Event50件まで。読む1、payloadを10件ずつ5、Resourceの1、detailの1、書く1 | 9 |
| `waiting`の判定 | 10件まで。読む1、payloadの1、Resourceの1、detailの1、書く1 | 5 |
| 送る前の片づけと、件数の読み取り | 片づけと件数の1、`lost`で終えた実行のHookを止め、429が明けたHookの止め置いた行を戻し、上限に達したHookを止める1（Hookが複数でも1つの`batch`にする） | 2 |
| 送信 | 10件まで。取る1、結果の1 | 20 |
| 失敗の理由と、最後まで通った時刻を書く | 理由は前のtickと変わったとき、時刻は失敗した段が無いとき。1つの`batch`にする | 1 |
| 合計 | | 47 |

Resourceとdetailを別に数えるのは、detailを`SourceReader.details`が読むためである（13.1）。止まったことのEventは、止める`batch`の中の文なので、問い合わせを増やさない。

外への要求は、送信の10とPollingの2で、1回のtickで12までになる。無料プランのsubrequestの50に収まる。`redirect`は`manual`なので、1回の送信は1つのsubrequestである。

無料プランのCPU時間（1回10ミリ秒）に収まるかは確かめていない。

### 8.3 読む行を増やす書き方

試作の最初の文は、どれも正しく動いたが、表を全部読んでいた。行が増えるまで気づけないので、実装では次の形を守る。

| 避ける文 | 起きること | 使う文 |
| --- | --- | --- |
| `SELECT max(id) FROM observation_events WHERE EXISTS (...)` | WHEREがあると、最大値を索引の端から取れず、全部の行を読む | WHEREの無い`SELECT max(id)` |
| `SELECT max(id) FROM events WHERE received_at < ?` | 同じ | `ORDER BY received_at DESC LIMIT 1` |
| `SELECT hook_id, count(*) ... WHERE started_at > ? GROUP BY hook_id` | GROUP BYに合う別の索引を選び、過去の実行を全部読む | `SELECT hook_id ... LIMIT 301`で読み、コードで数える |
| `NOT EXISTS (... WHERE b.hook_id = e.hook_id AND b.status = 'sending')` | `executions_hook_idx`を選び、そのHookの過去の実行を全部読む | `executions_hook_active_idx`で引き、`b.due_at <= ?`を足す |
| 前の版の`+b.hook_id = e.hook_id` | 動いている行の索引の全部を読む。`delayMinutes`の`waiting`が溜まると、取るたびにその数だけ読む | 同じ |
| `WHERE <ACTIVE> AND status = 'sending' AND lease_until < ?`のように、`due_at`の範囲が無い文 | 動いている行の索引の全部か、表の全部を読む。`waiting`の数だけ毎回読む | `due_at <= ?`を足す。送信中の行は、取った時点で`due_at`を過ぎている |
| 取り消しの文を、結果を書くたびに流す | Hookが有効でも、そのHookの動いている行を全部たどる | 結果が`failed`のときだけ`batch`に入れる |
| `hook_id IN (SELECT id FROM hooks WHERE id = ? AND enabled = 0)` | ANALYZEの統計があると、表を全部読む計画に変わった | 使わない |
| 429で止めたHookの`pending`を、`due_at`のまま残す | 送る時刻が来たのに送れない行を、片づけと取る文がtickのたびに読む。`(hook_id, due_at)`の索引では、取る文の読む量が行の数の2乗になった | 止めるときに`due_at`を`expires_at`にして止め置く（7.2）。索引は`(hook_id, status, due_at)`にする |
| 429で止めたHookの`pending`の`due_at`を、`paused_until`へ送る | 止めた時刻が来ると全部が送る時刻を迎え、次の429で全部を書き換える。1万行で、1回のtickに30,010行を書いた（15.8） | 止め置き、時刻が来たら429を受けた1件だけを先に送る。止め置いた行は、Hookごとに6件ずつ戻す（7.2） |

数は15.6にある。どれも、`waiting`の無いデータでは差が出ない。テストは`waiting`を10万行入れたデータで見る（14.1）。

## 9. CronとPolling

### 9.1 Cronは1つ

`crons/tick.ts`に`export const cron = "* * * * *"`の1つだけを置く。Sourceや仕事ごとに`crons/`のファイルを分ける案は採らない。無料プランではアカウント全体で5つまでで、ファイルの`cron`はリテラルなので導入先ごとに変えられないためである。何をいつ動かすかは、D1の時刻で決める。

tickの中の順番は3章の図のとおりである。1つの段が失敗しても、ログに残して次の段へ進む。

- tickが1回抜けても、次のtickが続きから行う。どの段も、いまの時刻の分ではなく、D1の`due_at`、`next_run_at`、位置で決める
- tickが重なっても、同じ実行を2つのtickが同時に送ることは無い。条件つきのUPDATEで、1つのtickだけが取る（付録A）。同じHookの実行は1件ずつ送る
- 40秒を過ぎたら新しい送信を始めない。40秒は送信の段を始めた時刻から数える。3件までを並べて送る
- 動いた印を`jobs`の`tick`の行に書く。Cronが届いていないのか、Hookが合わないのかを、`GET /api/hooks`で見分けられる
- 段が失敗したら、段の名前と理由をログと`tick`の行の`last_error`に残す。次のtickで失敗が無ければnullに戻す。`HOOK_SECRETS`か`HOOK_TARGETS`の形が違うときも`last_error`に残し、tickを失敗で終える
- ログと`last_error`に残す文では、秘密の値を伏せる。実行環境が作る例外（`SyntaxError`や`TypeError`）の文は残さず、種類と投げた場所だけにする。`JSON.parse`の例外のように、読めなかったEventの中身の一部を含むためである

### 9.2 時刻のEvent

- `trigger.schedule`を持つHookは、次に動く時刻を`hooks.next_run_at`に持つ。時刻が来たら、`schedule.triggered`のEventを書き、`next_run_at`を次の時刻に進める。2つは同じ`batch`で流す
- Eventは、時刻のHookがある分だけ書く。毎分のEventは作らない
- sourceは`schedule`、dedup_keyは`<hook_id>:<予定の時刻>`、occurred_atは予定の時刻、payloadは`{"hookId": ..., "scheduledAt": ...}`にする。`scheduledAt`はISO 8601の文字列にする。当たるのは`hookId`のHookだけである
- tickが抜けて予定を2回以上過ぎたときは、最も古い予定のEventを1つだけ書き、次は今より後の時刻にする。過ぎた回数だけまとめて動かさない
- 間隔は5分以上にする。登録のときに、次の10回の間隔を調べて断る
- `timezone`は必ず書く。省くと、UTCだと気づかずに9時間ずれるためである

時刻の計算にはcronerを使う。

| 名前 | 版、ライセンス、更新日 | 判断 |
| --- | --- | --- |
| croner | 11.1.0、MIT、2026-12-05 | 依存が無い。timezoneと夏時間を扱い、workerdで動いた（15.4） |
| cron-parser | 5.10.7、MIT、2026-11-25 | luxonに依存する。できることは同じ |

### 9.3 Polling

`src/core/poll.ts`に、Sourceを問わない枠を置く。

```ts
export type Poller = {
  name: string
  everyMinutes: number
  adapter: { id: string; statesKeptOnTie?: readonly string[] }
  poll(position: string | null, now: number): Promise<{ observation: Observation; position: string }>
}
```

- 前回の位置は`jobs`の`poll:<name>`の行に持つ。中身はPollerが決める文字列で、Coreは読まない
- 位置の更新は、`planRecord`の文と同じ`batch`で流す。Eventを書いて位置を書けなかった、という状態を作らない
- 変わっていないときは、`observation.events`を空にして返す。Coreは空なら位置と次の時刻だけを書く。変わったかどうかは、Pollerが前回の位置と比べて決める
- 初めて見たときは、位置だけを覚えてEventを作らない。過去の全部が発火するのを防ぐためである
- 同じPollerが2つのtickで動かないよう、`lease_until`で取り合う。1回のtickで動かすのは、期限の古い2つまでである。取るときに、失敗の分の`failures`と次の時刻を先に書く。pollの後に落ちても、結果の`batch`が通らなくても、伸ばした間隔の後に動く
- 失敗したら`failures`に1を足し、間隔を2倍ずつ1日まで伸ばす。成功したら戻す。429は、Pollerが`PollError`（`limited`、Phase 4の4.1と同じ引数の順）を投げて伝える。Coreは`retryAt`を5分から7日の間に収め、無ければ1時間後にする。失敗には数えない

どのSourceを何分おきに見るか。

| Source | 間隔 | 前回の位置 |
| --- | --- | --- |
| GitHub | Pollingしない。5分ごとに自分の`events`を見て埋める（5.4） | `events`のid |
| watch（下） | `everyMinutes`。既定15、最小5 | 中身のハッシュと、変わった回数 |
| 外部サービス | Phase 4でAdapterごとに決める | Adapterが決める |

GitHubのAPIは見に行かない。Appの秘密鍵がWorkerに要るが、READMEは秘密鍵をサーバに置かないと決めている。

watchは、設定ファイルに書いたURLを定期に読み、変わったらEventを作る汎用のSourceである。

```json
{
  "watches": [
    { "id": "status", "target": "notify", "path": "/status.json", "everyMinutes": 15, "select": "incidents" }
  ]
}
```

- 宛先と秘密の値は、Actionと同じ`targets`と`HOOK_SECRETS`を使う。`headers`も同じ形で書ける
- `select`は、応答のJSONのうち比べる部分のpathである。時刻のように毎回変わる値を外すために使う。省くと本文の全体を比べる。pathの先が無ければ失敗にし、`null`は値として比べる。キーの順だけの違いは変化に数えない
- 変わったら、`watch.changed`のEventと、`watch:<id>`のResourceを書く。dedup_keyは`<id>:<変わった回数>`にする。ハッシュを鍵にすると、AからBになってAに戻ったときの2回目が重複になるためである
- 本文は1MBまで読み、超えたら失敗にする。数えるのは読んだ量で、`content-length`は使わない。時間の上限は、本文を読み終えるまでで10秒である。転送（3xx）は追わずに失敗にする
- payloadには本文を64KBまで入れる。超えたらnullにする。秘密の値は6.2のとおり`***`に置き換え、置き換えた後にJSONとして読めなければnullにする

枠だけを作り、テスト用のAdapterで示す案もある。枠の形が実際に合うかは使ってみないと分からず、受け入れ条件の「PollingでEventが入る」も導入先で確かめられない。watchを1つ作る（18章）。

### 9.4 tickが止まったことの知らせ

7.4の知らせはtickが送るので、tickが止まると何も届かない。外から見張る小さいWorkerを`monitor/`に置く（#168）。

- `jobs`の`tick`の行の`updated_at`は、tickが毎回落ちていても進む。失敗した段が無いtickだけが`last_success_at`を進め、`GET /api/hooks`は`tick.lastCompletedAt`として返す
- 見張りは2分ごとに`lastCompletedAt`を読み、10分進んでいなければDiscordに1回送る。200以外と読めない応答も同じに扱う。戻ったら1回送る。送れなければ次の回に送り直す
- 覚えるのは、いつから確かめられないかと、知らせたかの2つで、KVの1つのキーに置く。このキーに書くのは状態が変わるときだけである
- 知らせを送る直前に、別のキーに1回書く。書けなければ送らない。送った後に記録できないと、同じ知らせを2分ごとに繰り返すためである。KVに書けない間は知らせが届かない。記録の書き込みだけが失敗し続ける場合は、2分ごとに送る。Discordに送れない間は、別のキーを2分ごとに書く（1日に約720回。無料プランの書き込みはアカウント全体で1日1,000回まで）
- secretが4つそろわない間は、何も読まず、何も送らず、足りない名前をログに出す。`env.ts`で4つを必須にしないので、secretを入れる前でも`void deploy`が通る
- 同じWorkerの2本目のCronは、Cronが呼ばれない場合と、壊れた版を出した場合に一緒に止まるので採らない。GitHub Actionsの定期実行は、遅れや間引きがあり、導入先の値をこのrepoに置けないので採らない
- Cloudflareの全体でCronが止まる場合は、見張りも止まる。この場合は扱わない

## 10. POST /api/eventsと権限

### 10.1 認証の比較

| 案 | 中身 | 評価 |
| --- | --- | --- |
| (a) Accessの裏 | `/api/`のまま。サービストークンで通す | Accessの設定を足さずに済む。Workerに届く前に断れる |
| (b) Accessの外に出し、自分で署名を確かめる | webhookと同じくBypassのアプリを足す | 全部の導入先でAccessのアプリが1つ増える。誰からでも届く受け口が増える |

案(a)を採る。headerを2つ付けられない送り手には、Accessの[1つのheaderで認証する設定](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/#authenticate-with-a-single-header)が使える。署名つきのwebhookを送ってくる外部サービスは、Phase 4でAdapterごとの受け口を足す。

### 10.2 読むトークンと書くトークン

いまのmiddlewareは、`ACCESS_API_CLIENT_IDS`にあるトークンなら、`/api/`の全部のメソッドを通す。このトークンは読むために配られている。そのまま書くAPIを足すと、配り済みのトークンがHookを登録できるようになる。新しいpathだけ、別の一覧で通す。

| 要求 | 人（Accessのログイン） | `apiClientIds` | `hookClientIds` | `eventClients` |
| --- | --- | --- | --- | --- |
| いまある`/api/items`、`/api/links` | 通す | 通す（いまのまま） | 断る | 断る |
| GET `/api/hooks`、`/api/executions` | 通す | 通す | 通す | 断る |
| GETのほかの`/api/hooks`、`/api/executions` | 通す | 断る | 通す | 断る |
| POST `/api/events` | 通す | 断る | 断る | 通す |

- 一覧は`observation.config.json`の`access.hookClientIds`と`access.eventClients`に置く。既定は空で、人だけが書ける。varsの名前は`ACCESS_HOOK_CLIENT_IDS`と`ACCESS_EVENT_CLIENTS`にする
- 判定は`src/server/access.ts`の純粋な関数にし、上の表の全部の組み合わせをテストする。middlewareは結果に従うだけにする
- トークンの判定は、通す組み合わせの一覧にし、一覧に無い`/api/`のpathとメソッドは断る。書くpathを断る形にすると、表に無い書き方のpathが通る
- pathは、routerが合わせるのと同じ形に直してから比べる。Hono 4.13.24では、`POST /api/%68ooks`が`/api/hooks`のrouteに届き、middlewareの`url.pathname`は`/api/%68ooks`のままだった（15.6）。直せないpath（`%`の復号に失敗するもの）は断る
- 人が書く要求は、`content-type`が`application/json`で、`Sec-Fetch-Site`が無いか`same-origin`か`none`のときだけ通す。ログイン中のブラウザで開いた別のサイトから、Hookを登録させないためである
- middlewareは、誰が呼んだか（メールかclient id）をcontextに置く。Hookの版の`created_by`と、Eventの`source`に使う。`DEV_NO_AUTH`で確認を飛ばしたときは、人として扱う

### 10.3 受け口

```json
{
  "type": "ci.run.failed",
  "deduplicationKey": "run-1234",
  "occurredAt": "2026-12-16T00:00:00Z",
  "actor": "example",
  "resource": { "type": "run", "externalId": "1234", "title": "main", "url": "https://ci.example.com/1234", "state": "failed", "data": {} },
  "after": { "state": "failed" },
  "payload": { "job": "test" },
  "causedBy": "h_ab12cd34ef56:120"
}
```

必ず要るのは`type`と`deduplicationKey`である。処理は`ingest`を使い、Adapterは`src/sources/push/adapter.ts`の`pushAdapter(source)`で、要求ごとにsourceを決めて作る。応答もPhase 1の`ingest`と同じで、重複なら`{"ok":true,"stored":false,"reason":"duplicate"}`を200で返す。

断る順番。

1. 403。middlewareが、本文を読まずに断る
2. 415。`content-type`が`application/json`でない
3. 413。`content-length`が256KBを超えるなら、本文を読まずに断る
4. 413。`content-length`の無い本文は、読みながら数え、256KBを超えたところで読むのをやめる
5. 400。JSONでない、形が違う、`causedBy`の実行が無い

3と4は、`src/core/body.ts`の`readTextWithin(request, maxBytes)`に置く。#2の「本文を読む前に大きさで断る段をCoreに置くか」の答えは、置く、である。`ingest`は読み終えた本文を受け取る形のまま変えない。Phase 4の受け口も、この関数を先に呼ぶ。GitHubの受け口は変えない。

### 10.4 名乗ってよい名前

- `source`は本文に書けない。`access.eventClients`の`{ "clientId": ..., "source": "ci" }`で、トークンごとに決める。人が送ったEventは`manual`になる（REQ-02のManual）
- `source`に`github`、`github-`で始まる名前、`schedule`、`watch`、`manual`、`hook`は書けない。`lib/settings.ts`で断る
- `type`の頭に`github`、`schedule`、`watch`、`hook`は使えない。Hookはtypeで当たるので、外から送ったEventがGitHubのEventや、Hookが止まったEvent（7.4）として動くのを防ぐ
- 重複の鍵は`(source, deduplicationKey)`で、いまの一意の索引を使う。送り手は、失敗したら同じ鍵で送り直す

### 10.5 causedByとrecord

`EventDraft`に`causedBy?: string`を足す。`planRecord`は、`causedBy`のあるEventだけ、`cause_execution_id`と`depth`の2列を加えた文を作る。深さは同じ文の中で、`(SELECT depth + 1 FROM executions WHERE id = ?)`で求める。`causedBy`の無いEventの文は、いまと1文字も変えない。

`causedBy`は送り手の申告である。付けなければ深さは数えられず、1時間の上限で止まる。

## 11. actionラベル

### 11.1 汎用のHookで表せるか

起動の条件と要求は表せる。試作で、path、本文、`Idempotency-Key`、`accept-language`が、いまの`callAction`の組み立てる値と同じになることを確かめた（15.2）。

```json
{
  "name": "actionラベルでPRを頼む",
  "trigger": { "event": "github.issue.labeled" },
  "conditions": [
    { "path": "event.payload.label.name", "op": "eq", "value": "action", "ignoreCase": true },
    { "path": "event.payload.sender.login", "op": "in", "value": ["example"], "ignoreCase": true },
    { "path": "event.payload.issue.state", "op": "eq", "value": "open" },
    { "path": "event.payload.issue.pull_request", "op": "exists", "not": true }
  ],
  "action": {
    "type": "http",
    "target": "action",
    "method": "POST",
    "path": "/api/runs",
    "headers": {
      "cf-access-client-id": "{{secret.clientId}}",
      "cf-access-client-secret": "{{secret.clientSecret}}",
      "authorization": "Bearer {{secret.token}}",
      "accept-language": "ja",
      "idempotency-key": "{{event.deduplicationKey}}"
    },
    "body": { "repo": "{{event.payload.repository.full_name}}", "issue": "{{event.payload.issue.number}}", "source": "observation" },
    "acceptStatus": [409]
  },
  "policy": { "maxPerHour": 10 }
}
```

表せないもの。

- `action_requests`の行。`/item`の画面は、この表から結果、runの状態、PRのリンクを出す
- `action/`のブランチのPRが届いたとき、runに結ぶ処理
- 画面を開いたときに、runの状態を読み直す処理
- 条件に合わなかった理由（ほかの人が付けた、閉じたissue）を画面に残す処理

違いは、送るまでの時間（数秒が最大約1分になる）と、やり直しの間隔（1秒と3秒が、1分と5分になる）である。

### 11.2 置き換えるか

Phase 2では`src/server/action*.ts`を残し、Phase 3で移す。

Phase 2で置き換えると、`action_requests`に行が入らなくなり、画面が変わる。「いまの動きを変えない」に反する。残りの4つは、runをResourceとEventとして扱うPhase 3の仕事そのもので、Phase 2で作るとPhase 3で作り直しになる。受け入れ条件の「yonabeラベルによる起動が汎用Hookとして動作する」は、Phase 2では手元の台本で同じ要求になることまでを示す。

### 11.3 二重に起動しない移し方

止まる時間を作らず、二重にも起動しないために、いまの経路とHookを重ねて動かす期間を置く。両方が同じ`Idempotency-Key`（X-GitHub-Delivery）を送るので、actionから見ると同じ要求の再送になる。いまのコードは、同じ鍵の2回目に200で同じrunが返ることを前提に書かれている。

1. `targets.action`と`HOOK_SECRETS`を入れ、Hookを止めたまま作る。`test`で、過去のactionラベルのEventに当て、`action_requests`の行と比べる
2. 設定の`action`を残したまま、Hookを有効にする。1つのラベルに2つの要求が届き、runが1つであることを確かめる
3. 設定から`action`を外して出し直す。`ACTION_URL`が空になり、いまの経路は止まる
4. 戻すときは、`action`を設定に戻して出し直してから、Hookを止める

2の「2つの要求でrunが1つ」は、実際のactionで確かめていない。Phase 3の始めに1件で確かめる。本文が違うと別の扱いになりうるので、モデルの指定（`ACTION_MODEL`）を使う導入先は、Hookの`body`にも同じ`model`を書く。

## 12. 表

### 12.1 足す表

時刻は全部UTCのUnixミリ秒である。

`hooks`は、Hookの今の状態を持つ。

| 列 | 型 | 中身 |
| --- | --- | --- |
| id | text、主キー | `h_`と、英数字の乱数12文字 |
| version | integer NOT NULL | いまの版 |
| enabled | integer NOT NULL | 1か0 |
| after_event_id | integer NOT NULL | 有効にした時点の、`observation_events`の最大のid。これより後だけが対象になる。止めたまま作ったHookでは、作った時点の値を入れ、有効にするときに書き直す |
| active_since | integer NOT NULL | 有効にした時刻。止めたまま作ったHookでは、作った時刻 |
| next_run_at | integer | 時刻のHookが次に動く時刻 |
| consecutive_failures | integer NOT NULL、既定0 | 続けて失敗した数 |
| paused_until | integer | 429で止めている時刻 |
| stopped_reason | text | `consecutive_failures`、`hourly_limit`。人が止めたらnull |
| stopped_at | integer | 自動で止まった時刻 |
| created_at、updated_at | integer NOT NULL | |

`hook_versions`は、定義を追記する。主キーは`(hook_id, version)`で、列は`definition`（text NOT NULL）、`created_at`（integer NOT NULL）、`created_by`（text）である。

`executions`は、1つのHookが1つのEventで動いた1回を持つ。

| 列 | 型 | 中身 |
| --- | --- | --- |
| id | text、主キー | `<hook_id>:<event_id>`。`run`で明示して動かした分は`<hook_id>:m<乱数>` |
| hook_id、hook_version、event_id | text、integer、integer。どれもNOT NULL | 動いたHook、版、きっかけのEvent |
| depth | integer NOT NULL | 連鎖の深さ |
| status | text NOT NULL | 12.2 |
| attempts、max_attempts | integer NOT NULL | 送った回数と上限 |
| due_at | integer NOT NULL | 次に送る、または判定する時刻 |
| expires_at | integer NOT NULL | Eventを受けた時刻に、待つ時間と24時間を足した値 |
| lease_until | integer | 送っているtickの持ち時間。30秒 |
| request | text | 組み立てた要求のJSON。秘密の値は名前のまま。組み立てられなかった行ではnull（5.3） |
| response_status、response_excerpt | integer、text | 最後の応答 |
| error_code、error | text | 7.1の値と、説明 |
| created_at、updated_at | integer NOT NULL | |
| started_at、finished_at | integer | 最初に送った時刻と、終わった時刻 |

索引は4つにする。

- `executions_active_idx`: `(due_at) WHERE status IN ('waiting', 'pending', 'sending')`。終わった行を含まない部分索引なので、過去の実行が増えても、送る行を引く費用は変わらない
- `executions_hook_active_idx`: `(hook_id, status, due_at) WHERE status IN ('waiting', 'pending', 'sending')`。同じHookの送信中の行と、止めたHookの待っている行を引く。これが無いと、`delayMinutes`の`waiting`が溜まったときに、取るたびにその全部を読む。`status`を2列目に置くのは、送信中の行を`status = 'sending'`で直接引くためである。`(hook_id, due_at)`では、送れない`pending`が溜まると、取る文の読む量が行の数の2乗で増えた（8.3）
- `executions_started_idx`: `(started_at, hook_id)`。1時間の件数を数える
- `executions_hook_idx`: `(hook_id, created_at)`。Hookごとの一覧に使う

部分索引のWHEREの文字列は、`src/core/hooks/types.ts`の定数`ACTIVE`にし、索引と文で同じものを使う。文の条件が索引のWHEREと同じ文字列でないと、部分索引が使われない。

明示した再実行が主キーに当たらないよう、`m`で始まる別の形のidを最初から決めておく。主キーと一意の索引は、後から変えると表の作り直しになるためである。

`jobs`は、位置を進めながらくり返す仕事を持つ。主キーは`name`で、値は`tick`、`dispatch`、`catchup:github`、`poll:<name>`、`expired:<HookのID>`（5.3）である。列は`position`（text）、`next_at`（integer）、`lease_until`（integer）、`failures`（integer NOT NULL、既定0）、`last_error`（text）、`updated_at`（integer NOT NULL）にする。

`observation_events`には、`cause_execution_id`（text）と`depth`（integer）を足す。

マイグレーションは、CREATE TABLE、CREATE INDEX、nullを許すADD COLUMNだけになる（15.1）。どの表も自動では消さない。`executions.request`には、privateのrepoの題や本文が入りうる。いまの`events`の行と同じ扱いで、READMEに書く。`events`の本文は、後から設定で空にできるようにした（Phase 4の9.3.1）。

### 12.2 実行の状態

```mermaid
stateDiagram-v2
  [*] --> waiting: delayMinutesあり
  [*] --> pending: 要求を組み立てた。できなければrequestがnull
  waiting --> pending: 時刻が来て条件に合う
  waiting --> skipped: 条件に合わない
  pending --> sending: tickが取る
  sending --> sent: 相手が受け付けた
  sending --> pending: 一時的なエラー、429
  sending --> failed
  pending --> expired: 24時間を過ぎた
  pending --> cancelled: Hookを止めた
  failed --> pending: retry
  cancelled --> pending: retry
  expired --> pending: retry
```

`retry`は、`attempts`を0、`due_at`を今、`expires_at`を今から24時間後に戻す。idと要求は変えない。要求が無い行（`template`の失敗など）には409を返し、`run`を使う。

### 12.3 Phase 3で作り直さない

`sent`は「相手が要求を受け付けた」であり、「仕事が終わった」ではない。actionのように、受け付けた後で長く動く相手があるためである。Phase 3の仕事の状態は、`status`に混ぜず、別の列に足す。

| Phase 3で要るもの | 足すもの |
| --- | --- |
| 開始、進行、完了、失敗（REQ-18） | `executions`に`run_state`。nullを許す |
| 相手のidとURL、成果物、費用、時間（REQ-19） | `executions`に`run_id`、`run_url`、`result`（JSON）。nullを許す |
| 結果をEventに戻す（REQ-20） | `POST /api/events`の`causedBy`で、いまの表のまま受けられる。actionの状態を読む側は、9.3のPollerとして足す |
| 介入の要求（REQ-17） | `interventions`の表を足す。`execution_id`で結ぶ |
| 関与の方式（REQ-15、REQ-16） | 定義の`policy`にキーを足す |
| HTTPのほかのAction | 定義の`action.type`に値を足す |

どれも、表か、nullを許す列か、JSONのキーを足すだけで済む。

送る前に人の承認を待つ状態を`status`に足すなら、その値は`ACTIVE`に入れる。2つの部分索引を消して作り直す、DROP INDEXとCREATE INDEXのマイグレーションになる。表は作り直さない。`status`にCHECKの制約を付けないのは、このためである。

## 13. インターフェース

### 13.1 型

`src/core/hooks/types.ts`に置く。

```ts
export type Op = "eq" | "in" | "contains" | "gt" | "gte" | "lt" | "lte" | "exists" | "empty"
export type Condition = { path: string; op: Op; value?: Json; not?: boolean; ignoreCase?: boolean }
export type ConditionGroup = Condition | { any: Condition[] }
export type Trigger = { event: string | string[]; delayMinutes?: number } | { schedule: { cron: string; timezone: string } }
export type HttpAction = {
  type: "http"
  target: string
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
  path: string
  headers?: Record<string, string>
  body?: Json
  acceptStatus?: number[]
}
export type HookDefinition = { name: string; trigger: Trigger; conditions: ConditionGroup[]; action: HttpAction; policy?: { maxPerHour?: number; maxAttempts?: number } }

export type Hook = {
  id: string
  version: number
  enabled: boolean
  definition: HookDefinition
  afterEventId: number
  activeSince: number
  nextRunAt: number | null
  consecutiveFailures: number
  pausedUntil: number | null
  stoppedReason: string | null
  stoppedAt: number | null
}

export type ExecutionStatus = "waiting" | "pending" | "sending" | "sent" | "failed" | "skipped" | "cancelled" | "expired"
// 部分索引のWHEREと、文の条件で同じ文字列を使う（12.1）
export const ACTIVE = "status IN ('waiting', 'pending', 'sending')"
export type ErrorCode = "limited" | "transient" | "rejected" | "template" | "config" | "lost" | "condition" | "depth_limit" | "hourly_limit" | "hook_stopped"
export type PreparedRequest = { target: string; method: string; path: string; headers: Record<string, string>; body: Json | null; acceptStatus: number[] }

export type Scope = { event: { [key: string]: Json }; resource: { [key: string]: Json } | null; hook: { id: string; name: string }; execution: { id: string } }

// Coreの外にある値の読み方。鍵はsourceの値
export type SourceReader = {
  payloads(exec: Executor, dedupKeys: string[]): Promise<Map<string, string | null>>
  details(exec: Executor, externalIds: string[]): Promise<Map<string, { [key: string]: Json }>>
}

export type HookDeps = {
  targets: Record<string, { origin: string }>
  secrets: Record<string, Record<string, string>>
  readers: Record<string, SourceReader>
  fetch: (input: string, init: RequestInit) => Promise<Response>
  now: () => number
  log: (line: string) => void
}
```

### 13.2 関数

| ファイル | 関数 | 中身 |
| --- | --- | --- |
| `src/core/hooks/definition.ts` | `parseDefinition(input, targets)` | 定義を検査し、値か、誤りの一覧を返す |
| `src/core/hooks/conditions.ts` | `evaluate(groups, scope)`、`needs(definition)` | 条件ごとの結果と全体の真偽。payload、resource、detailのどれを読むか |
| `src/core/hooks/template.ts` | `prepare(action, scope)`、`fillSecrets(headers, secrets)`、`fillPath(path, secrets)`、`masker(secrets)`、`requestMasker(request, secrets)` | 要求を組み立てる。秘密の値を差し込む。応答、ログ、watchの本文の秘密の値を伏せる |
| `src/core/hooks/dispatch.ts` | `dispatch(exec, deps)`、`prepareWaiting(exec, deps)` | 5.3の手順と、`waiting`の行の判定 |
| `src/core/hooks/schedule.ts` | `nextRun(cron, timezone, after)`、`emitSchedules(exec, now)` | 9.2 |
| `src/core/hooks/try.ts` | `tryHook(exec, deps, hook: { id, definition }, eventId: number \| null)` | 4.6の`test`。実行のidと`hook.id`の差し込みにHookのidが要る。`eventId`がnullなら、直近のEventから選ぶ |
| `src/core/hooks/classify.ts` | `classify(status, headers, acceptStatus, now)` | 7.1の分け方 |
| `src/core/hooks/send.ts` | `sendDue(exec, deps)` | 取る、送る、結果を書く、止める |
| `src/core/hooks/store.ts` | `createHook`、`updateHook`、`deleteHook`、`readHooks`、`readHook`、`readExecutions`、`readExecution`、`runHook`、`retryExecution` | APIが使う読み書き |
| `src/server/hook-api.ts` | `addHook`、`changeHook`、`testHook`など、APIごとに1つ | 4.6の本文の検査と応答の形。`routes/api/hooks/`と`routes/api/executions/`は、これを呼ぶだけにする |
| `src/core/poll.ts` | `runPollers(exec, pollers, now)` | 9.3 |
| `src/core/body.ts` | `readTextWithin(request, maxBytes)` | 10.3 |
| `src/core/store.ts` | `executionExists(exec, id)`、`planRecord`の`causedBy` | 10.5。`accept`はDBに触らない決まりなので、`causedBy`の実行が有るかはrouteが`ingest`の前に見る。`planRecord`の1つ目の引数の型を`{ id: string; statesKeptOnTie?: readonly string[] }`に広げ、Pollerの`adapter`も渡せるようにする。SQLは変えない |
| `src/server/tick.ts` | `tick(env, now)` | 段を順に呼ぶ。`targets`が空ならすぐ返す |
| `src/server/hook-env.ts` | `hookDeps(env, readers)` | varsとsecretを読み、`HookDeps`を作る |
| `src/sources/registry.ts` | `readers`、`catchUps`、`pollers(env, deps)` | Sourceごとの部品の一覧。Coreはこれをimportせず、引数で受け取る |
| `src/sources/github/reader.ts` | `githubReader` | `events.payload`をdelivery_idで、`item_meta`をkeyで引く |
| `src/sources/github/catch-up.ts` | `catchUpEvents(exec, now)` | 5.4 |

- `tick`は、動いた印を書き、有効なHookの有無を先に読む。Hookが無ければ、埋める段、判定、送信を飛ばす。watchはHookが無くても動かす
- payloadは10件ずつ引く。1件が900KBまであり、まとめて引くとWorkerのメモリ（128MB）を圧迫するためである
- #17の「Resourceに結びつかないEventを読む関数が無い」は、`dispatch`がidの順に読むので、Hookからは解ける。pingやinstallationのEventにも掛けられる

## 14. 確かめ方

### 14.1 D1の要らないテスト

Phase 1と同じく、`Executor`を`test/helpers/sqlite.ts`のbun:sqliteに差し替える。`HookDeps`の`fetch`と`now`も差し替えられるので、時刻と応答を決めて試せる。

- 付録Aの文は、`EXPLAIN QUERY PLAN`の結果に、`observation_events`と`executions`の`SCAN`が出ないことをテストで見る。別名（`e`、`b`）と、部分索引を使う`SCAN`も含める。部分索引の全部を読む`SCAN`は、`waiting`が溜まると表の全部を読むのと同じになるためである（8.3）
- 計画は、`waiting`を10万行と、期限の来た`pending`を同じHookに1行入れたデータで見る。ANALYZEを流した場合と流さない場合の両方で見る。15.6の誤りは、`waiting`の無いデータでは計画にも数にも出なかった
- 送る時刻が来たのに送れない`pending`は、`SEARCH`なので計画には出ない。止めたHookの`pending`を1万行入れたデータで、取る文と片づけの文が返すまでの手数が、行の数に比例して増えないことを見る
- 1回の`tick`で`Executor.batch`が呼ばれた回数を数え、上限いっぱいの入力で50回以内であることを見る

### 14.2 手元の開発サーバー

判定の台本（`hooks-local.sh`）は、動かすコードを書く人とは別の人が、この文書から書く。偽の宛先を立て、手元の`.env`の`HOOK_TARGETS`をそこへ向ける。

- tickは、開発サーバーが表示する`x-void-dev-trigger`の値を付けて`POST /__void/scheduled`で動かす。手元のCronは、呼ばない限り動かない（Voidの`docs/guide/jobs.md`）
- 手元では`http://127.0.0.1`の宛先が要る。`DEV_NO_AUTH`が`1`のときだけ、`hookDeps`が`https`のほかを許す
- 落とす試験は、自分が起動したpidとその子だけを`SIGKILL`で止め、同じD1で立て直す。webhookの後はtickを呼ぶ前に止め、送信中は偽の宛先に応答を待たせて止める。動かすコードに試験用の分岐は入れない
- `events`とCoreの間で落ちた状態は、サーバーを止めて`observation_events`の行を1つ消して作る
- 受けてから2分の待ちと、やり直しの間隔は、SQLで時刻の列を書き換えて進める

### 14.3 既存の動き

表、middleware、Cronを変えるPRでは、`replay-compare.sh`と`core-compare.sh`がPASSになることを確かめる。この2つは`DEV_NO_AUTH=1`で動くので、Accessの判定は通らない。10.2の表はテストで見る。

## 15. 手元で確かめた結果

a9d111eの写しをrepoの外に作り、使い捨ての試作を入れて、Void 1.14.0の開発サーバーで動かした。どの測定も1回だけである。手元のD1は本番より速い。15.2の試験では、落とす位置を決めるために、試作のwebhookのrouteに処理を止める箇所を入れた。15.1の比較では外した。証拠と試作のコードは、本体のcheckoutの`artifacts/phase2-design/`に置き、repoには入れていない。

試作では、待ち時間を短くした。送信の時間の上限は5秒、持ち時間は8秒、やり直しは2秒と4秒、埋める処理の待ちは3秒である。

### 15.1 マイグレーション

- `bunx void db generate`が作ったSQLは、CREATE TABLEが4つ、CREATE INDEXが3つ、ADD COLUMNが2つだけだった。部分索引のWHEREもそのまま出た
- `replay-compare.sh`で、f89be27と、表とCronを足した版を比べた。webhook 64件、GET 70件、既存の6表がすべて同じで、PASSだった。その証拠で`core-compare.sh`を流し、10項目がPASSだった。この版のwebhookのrouteは、いまのmainと同じである
- 新しいマイグレーションを当てたD1の写しで、a9d111eのコードを動かした。webhookは200で積まれ、`/`、`/item`、`/stats`、`/api/items`、`/api/links`は200を返した。書いたEventの2つの新しい列はnullだった。開発サーバーは、Phase 1の10.5と同じ「適用済みのファイルが手元に無い」をログに出した

### 15.2 発火と送信

| 試したこと | 結果 |
| --- | --- |
| Eventを書いた直後に、開発サーバーのプロセスを落として立て直す | 次のtickで1回送った |
| `events`に書き、Coreに書く前に落として立て直す | 次のtickが1行埋め、1回送った |
| 写すSQLが`record`より先にEventを書く | 1回送った |
| 送っている途中で落とす | 持ち時間の間は送らず、過ぎた後に同じ`Idempotency-Key`で送り直した。相手には2回届いた |
| webhook 20件とtick 5本を同時に動かし、続けて3本ずつのtickを4回重ねる | 20件が1回ずつ届いた |
| 2件のEventに、1回目だけ429と`Retry-After: 6`を返す | 6秒の間は1回も送らず、過ぎた後に2件とも送った |
| 502を返し続ける | 3回で`failed`になった。間隔は2.0秒と4.0秒だった |
| 5件のEventに401を返す | 3件が1回ずつで`failed`になり、Hookが止まり、残りの2件は`cancelled`になった |
| 古いEventを5,000件写す | 1件も動かなかった |
| actionラベル、別のラベル、許していない人のactionラベル | 1つ目だけが動いた。pathは`/api/runs`、鍵はdeliveryのid、本文は`callAction`が作る形と同じJSONだった。`cf-access-*`のheaderは試していない |
| 題に引用符のあるissue | 本文のJSONの形は変わらず、番号は数のまま届いた |

`crons/`の処理には`env.DB`、`controller.scheduledTime`（数）、`ctx.waitUntil`があった。処理が投げると、開発サーバーは500を返した。`bun run build`の出力には、`* * * * *`の予定が1つ入った。

### 15.3 読む行と書く行

`events`50,041行、`observation_events`55,041行、`executions`5,034行、有効なHook3つで測った。文は8.3の形に直した後のものである。

| tickの種類 | 埋める | 判定 | 送信 |
| --- | --- | --- | --- |
| 何も来ていない | 読む2 | 読む13 | 読む37（最近1時間の実行が34件あった） |
| 合わないEventが4件 | 読む2 | 読む19、書く1 | 読む37 |
| 5万行を写した後の1回目 | 読む23、書く1 | 読む50,015、書く1 | 読む37 |

- 1件が発火したtickは、判定で書く6行（実行が5、位置が1）、送信で書く5行だった
- 5万行を写した後の1回目だけ、その全部を1回読む。2回目からは13行に戻った。tickの時間は52ミリ秒だった
- 直す前の文は、5,000行を写した後の1回のtickの判定で10,060行を読んだ。半分は新しい行を1回読む分で、残りの半分は最大のidを取る文が表を全部読んだ分である。後の半分は、何も来ていないtickでもくり返される

### 15.4 そのほか

- cronerはworkerdで動いた。`0 9 * * 1-5`の`Asia/Tokyo`は、金曜の次に月曜の00:00 UTCを返した。夏時間の始まる日の02:30（`America/New_York`）は、03:00に当たる07:00 UTCを返した
- `content-length`の無い2MBの本文は、265,845バイトを読んだところで413になった。`content-length`の付いた2MBの本文には、開発サーバーが500を返した。Phase 1の台本の記録と同じで、手元では3の段を確かめられない
- 付録Aの14の文は、この文書から取り出して、12.1の表を作ったbun:sqliteで流した。どの文も、終わった実行とEventの表を全部は読まない計画になった。ただし、このデータには`waiting`の行が無く、動いている行の索引を全部読む文を見落とした（15.6）。持ち時間の切れた実行、送信中のHookの2件目、止まったHook、期限の切れた実行、3件続いた失敗、429、1時間の上限が、決めたとおりに分かれた。D1では、この最後の形をまだ流していない

### 15.5 確かめていないこと

- 本物のCron Triggerの抜け、重なり、最初に届くまでの時間。Cloudflareの文書は、同じ時刻に2回起動するかを書いていない。2回起動しても、15.2の重ねた試験と同じ形になる
- triggerを残したまま前の版に戻したときの、実際のログ
- 無料プランのCPU時間10ミリ秒と、Cron Triggerが5つ埋まったアカウントでのデプロイ
- 実際のactionへ同じ鍵の要求を2つ送ったときの応答
- 存在しないホスト名や、同じゾーンのホスト名への`fetch`の、本番での結果
- `delayMinutes`、時刻のHook、watch、Accessの一覧、4.6のAPIは、試作に入れていない
- 終わった実行が数十万件に増えたときに、1件を取る文にかかる時間。計画は見たが、時間は測っていない
- 止まったことのEvent（7.4）と、15.6で直した付録Aの文は、試作に入れていない。sqlite3で文を流しただけで、D1の`rows_read`は測っていない
- 10.2のpathの食い違いは、Honoだけで確かめた。Voidの開発サーバーでは確かめていない
- `lost`と`expired`の文は、送る時刻の来た動いている行を全部たどる。429の行は7.2で外したが、全体の上限（8.1）で送れない間の`pending`は残る。その数は、その間に合ったEventの数までである。多いときの読む行の量は測っていない
- Hookを止めたときの取り消しは、1つの文でそのHookの動いている行を全部書き換える。D1は、数十万行を書き換える1つの文を実行の上限で断る（D1のLimits）。`waiting`が数十万行あるHookを止めたときの動きは確かめていない
- 止め置いた行も、Hookを止めたときの取り消しで全部を書き換える。止め置いた行が`maxPerHour`より多いと、宛先が直った後に1時間の上限で止まるので、この取り消しが1回起きる。1万行なら、手元のD1で約3万行を書く見込みである。測ってはいない
- AIの判定（Phase 5）、人の承認、APIの`run`と`retry`が止めている間に`pending`にした行は、止め置かずに`paused_until`へ並ぶ（7.2）。判定のあるHookで止めている間に1万件が来ると、時刻が来た後の429で1回だけ約1万行を止め置く。その後の429では書き換えない。15.8の測定は判定の無いHookだけで、この場面は測っていない
- 止め置いた行は、どれも`expires_at`に送る時刻を迎える。同じ頃に作った行が多いと、期限が来た1回のtickでまとめて`expired`に書き換える。1万行なら、索引の行を含めて約3万行を書く見込みである。直す前の版でも、期限の来た行は同じように書き換えていた
- 一度429で止まったHookは、`paused_until`が過去の時刻のまま残る。そのHookがある間は、送信の前の片づけが、止め置いた行を戻す文のために、tickごとに2つ目の`batch`を流す。D1の問い合わせはtickごとに1回増える。8.2の最も多いときの数は変わらない

### 15.6 見直しで確かめたこと

設計を書いた人とは別の人が、2026-12-17に確かめた。台本と出力は、本体のcheckoutの`artifacts/18/`に置き、repoには入れていない。どれも1回だけである。

付録Aの文は、macOSのsqlite3 3.54.0で流し、`.stats`の数を見た。全件の走査の段数（Fullscan Steps）と、VMの段数である。D1の`rows_read`ではない。データは、`observation_events`5万行、終わった実行5,000行、期限の来た`pending`8行（うち1行は`waiting`を持つHook）、送信中1行、`delayMinutes`のHookの`waiting`10万行である。表の数は、索引を`(hook_id, due_at)`にした形で測った。

12.1の最後の形（`(hook_id, status, due_at)`）では、付録Aの16の文をこの文書から取り出し、同じデータで`EXPLAIN QUERY PLAN`を見た。ANALYZEのあり・なしの両方で、`executions`と`observation_events`を`SCAN`する文は無かった。前の版の14の文では、5つが`SCAN`した。

| 文 | 前の版、ANALYZEあり | 直した版、ANALYZEあり | 直した版、ANALYZEなし |
| --- | --- | --- | --- |
| `lost` | 105,008（VM 1,040,120） | 0（VM 68） | 0（VM 68） |
| `expired` | 105,008（VM 1,040,112） | 0（VM 63） | 0（VM 63） |
| 1件を取る | 840,060（VM 3,610,870） | 3（VM 663） | 0（VM 707） |
| 取り消し（Hookが有効） | 105,008（VM 1,640,133） | 0（VM 700,034） | 0（VM 700,034） |

- 直した版は、`executions_hook_active_idx`を足し、`+hook_id`をやめ、`lost`、`expired`、送信中の行を見る条件に`due_at <= ?`を足した形である
- 索引だけを足し、送信中の行を見る条件に`due_at <= ?`を足さない形では、1件を取る文がVM 500,646段だった。`waiting`を持つHookの実行を取るときに、そのHookの`waiting`を全部たどる
- 取り消しは、直した版でも、そのHookの動いている行を全部たどる。Hookが有効なときも同じだった。そのため、結果が`failed`のときだけ`batch`に入れる（付録A）
- `waiting`が1万行のとき、前の版の`lost`と`expired`は、tickごとに合わせて約2万段の全件の走査をした。1日に直すと約2,900万で、これを読む行と見ると、無料プランの1日の量（読む行500万）を超える。超えると、そのアカウントのD1に問い合わせられなくなり、webhookの書き込みも失敗する（[D1のPricing](https://developers.cloudflare.com/d1/platform/pricing/)、2026-12-16に読んだ）
- 送る時刻が来たのに送れない`pending`（429で止めたHookの行）を1万行入れると、ANALYZEの無い計画で、1件を取る文が、`(hook_id, due_at)`の索引ではVM 500,330,248段になった。行ごとに、同じHookの行を全部たどる。`(hook_id, status, due_at)`ではVM 360,251段、止めるときに`due_at`を`paused_until`へ送った形ではVM 252段だった。片づけの2つの文は、送った形でVM 25段と22段、送らない形でVM 50,024段と50,021段だった
- `waiting`の無いデータでは、前の版も直した版も差が出なかった。15.4で見落とした理由である

止める文と、止まったことのEventの文。

- 付録Aの`hooks`のUPDATEは、人が止めたHookでも、送っている途中だった実行が失敗で終わると、`stopped_reason`を`consecutive_failures`に、`stopped_at`をその時刻に書き換えた。`enabled = 1`を条件に足した文は書き換えなかった
- 持ち時間が切れて別のtickが取り直した実行に、遅れて戻ったtickが失敗を書くと、付録Aの前の版ではHookが止まった。1つ目の文が書いた行があることを条件にした文では、数えず、止めなかった
- 付録Aの最後の形の文をこの文書から取り出し、値を入れてbun:sqliteで8つの場合を流した。3回目の失敗、`lost`で終えた3回目の失敗、1時間の上限のそれぞれで、Hookが止まり、7.4のEventが1行入った。同じ停止のEventをもう一度書いても1行のままだった。人が止めた後の失敗、取り直された実行の遅れた結果、もう止まっていたHookでは、Eventは入らず、止まった理由も変わらなかった。429では、同じHookの`pending`の`due_at`が`paused_until`へ移り、`waiting`は動かなかった

pathの食い違い。Hono 4.13.24で、middlewareが見る`url.pathname`と、届いたrouteを比べた。

| 要求 | 届いたroute | `url.pathname` |
| --- | --- | --- |
| `GET /api/%69tems` | `/api/items`（200） | `/api/%69tems` |
| `POST /api/%68ooks` | `/api/hooks`（200） | `/api/%68ooks` |
| `POST /api/items/%2e%2e/hooks` | `/api/hooks`（200） | `/api/hooks` |
| `POST /API/hooks`、`/api//hooks`、`/api/hooks/` | どこにも届かない（404） | そのまま |

書くpathを前方一致で断る形では、2行目の要求が読むトークンで通る。

#32の実装で、付録Aの送信の文を次のとおり直した。どれも`test/core/hooks/send.test.ts`に、直す前の形で落ちる試験がある。bun:sqliteで確かめ、手元のD1（miniflare）では最後の形を1回流した。

- 結果の`batch`の5つ目の文に、1つ目の文がこの実行を書いたことの条件を足した。前の形では、取り直された実行に遅れて429が戻ると、Hookは止まらないのに、同じHookの`pending`だけが先へ動いた
- 2つ目と5つ目の文の条件に、書いた後の`status`、`error_code`、`attempts`を足した。前の形では、取り直したtickと同じ時刻に遅れた結果が戻ると、取り直した側の結果を自分のものと取り違えた。5つ目の文に`paused_until`が同じかを見る条件を足すだけでは、2つのtickが同じ日付の`Retry-After`を受けたときに区別できなかった
- 1つ目の文に`lease_until = ?`を足した。`attempts`だけを見る形では、`retry`で`attempts`が0に戻った後に取り直された行を、遅れて戻った結果が書き換えた
- 1時間の上限で止める文に`started_at IS NULL`を足し、取る文は上限に達したHookでも、始めた実行のやり直しを取る。前の形では、`maxPerHour`が1のHookに502を1回返すと、次のtickで`hourly_limit`で止まった

### 15.7 tickを途中で落として立て直す試験

15.6と同じ日に、別の人がorigin/mainの642b56cの写しに試作を入れ、Void 1.14.0の開発サーバーで流した。判定と送信の文は、見直しの前の付録Aの14の文を、この文書から取り出して使った。持ち時間30秒、送信の上限10秒、1回のtickの送信10件、判定は1回のtickに1回で、設計の値のままである。埋める処理だけは、毎回のtickで動かし、待ちを3秒にした。止める位置は、試作のtickに足した止める箇所で決めた。止まっている間に位置を確かめてから、開発サーバーのプロセスとその子を`SIGKILL`で止め、同じD1で立て直した。どの試験も1回だけである。証拠は本体のcheckoutの`artifacts/18/crash/`にある。

| 落とした位置 | 結果 |
| --- | --- |
| 判定の読む`batch`の後 | 実行は0行で、位置は進まなかった。立て直した後、2件が1回ずつ届いた |
| 判定の書く`batch`の後 | `pending`の2行と位置が残り、次のtickで1回ずつ届いた |
| 1件を取った後、送る前 | 持ち時間の前は、その実行も同じHookの2件目も送らなかった。持ち時間の後に1回ずつ届いた |
| 宛先が応答を返さない間 | 持ち時間の後に、同じ`Idempotency-Key`と同じ本文で2回目を送った（5.6） |
| 宛先が202を返した後、結果を書く前 | 同じ鍵で2回届いた（5.6） |
| 埋める段の読む`batch`の後、書く`batch`の後 | 立て直したtickがCoreに写し、1回届いた |
| tickを2本動かし、1件を取った片方だけを落とす | もう1本は、同じHookの2件目を送らず、別のHookの1件だけを送った。落とした分は、持ち時間の後に1回ずつ届いた |
| 片方を判定の読む後で止め、もう1本が先に書いた後で続ける | 止めた方は位置を戻さず、書いた行は0だった |
| `maxAttempts`が1のHookで、取った後に落とす | 送り直さず、`failed`（`lost`）になった |

- 宛先には22件が届いた。2回届いた鍵は、応答の前と後で落とした2件だけだった。取りこぼし（合うEventで実行が無いもの）は0件だった
- 埋めたEventは、後から届いたEventより後に送られた（5.4）
- 確かめていないこと。本物のCronとD1、`batch`の途中で落とすこと、持ち時間を過ぎてから戻ったtickの結果、1時間の上限で止める文、3回落ちて`lost`になること、停止のEvent（7.4）、15.6で直した文

### 15.8 429が続くときの書く行（#55）

止まっている間に1万件のEventが来たHookで、宛先が429（`Retry-After: 600`）を返し続ける場面を測った。どちらも1回だけ測った。証拠は本体のcheckoutの`artifacts/55/`にある。

- 1件目で429を受けて止め、止まっている間に1万件を判定の段に通した。その後、止めた時刻が来たtickと、その次のtickを3回くり返した
- bun:sqliteでは、本物の`tick`を流し、tickごとに`total_changes()`の差を数えた。索引の行は数えない。試験は`test/hooks-backlog.test.ts`にある
- 手元のD1（miniflare 5.20261207.1）では、同じ流れを本物の`tick`で流し、`batch`の結果の`meta.rows_written`を足した。D1は索引の行も数える

| 版 | bun:sqliteの変えた行（tickごと） | 手元のD1の`rows_written`（tickごと） |
| --- | --- | --- |
| 直す前（main、e799108） | 10,005、1、10,005、1、10,005、1 | 30,010、1、30,010、1、30,010、1 |
| 止め置く形 | 5、1、5、1、5、1 | 10、1、10、1、10、1 |

同じ手元のD1で、`meta.rows_read`も足した。直す前は、止めた時刻のtickで140,053行を読んだ。止め置く形では64行だった。その次のtickは、どちらも40行だった。止め置く形の読む行は、止め置いた行の数によらない。戻す文が、429を受けた行の有無と送られずに残る数を、そのHookの送る時刻が`paused_until`までの索引の範囲で数えるためである。

- どちらの版も、止めた時刻のtickで1回だけ送り、`pending`は10,001行のまま残った
- 止まっている間に判定の段を通したtickは、どちらの版も1回に最大353行を書いた。50件の実行を作る分で、429とは関係しない
- 宛先が直った後は、41行を溜めたHookで、全部をEventの順に1回ずつ送った。31行を溜めた`maxPerHour`が20のHookでは、21件を送ってHookを止め、10行を取り消した。429を受けた1件目は、始めたのが1時間より前なので上限に数えない。どちらも直す前の版と同じ結果だった

## 16. 実装の分け方

#18を8つのissueに分ける。Aの後にB、C、D、Gを同時に始める。4人で進めるなら、Cが終わった人がE、Bが終わった人がFとHを取る。

| | 仕事 | 触るファイル | 依存 |
| --- | --- | --- | --- |
| A | 骨組み | `db/schema.ts`、`db/migrations/`、`package.json`、`bun.lock`、`src/core/types.ts`、`src/core/hooks/types.ts`、13.2のほかのファイル（形だけで、中身は投げる）、`test/core/schema.test.ts` | なし |
| B | 設定と権限 | `lib/settings.ts`、`observation.config.example.json`、`env.ts`、`middleware/01.access.ts`、`src/server/access.ts`、`src/server/hook-env.ts`、`test/settings.test.ts`、`test/access.test.ts`、`README.md`、`README.ja.md` | A |
| C | 判定と発火 | `src/core/hooks/`の`definition.ts`、`conditions.ts`、`template.ts`、`dispatch.ts`、`schedule.ts`、`try.ts`と、`test/core/hooks/`の同じ名前のテスト | A |
| D | 送信と停止 | `src/core/hooks/classify.ts`、`send.ts`と、そのテスト | A |
| E | APIとCron | `src/core/hooks/store.ts`、`src/server/tick.ts`、`crons/tick.ts`、`src/server/hook-api.ts`、`routes/api/hooks/`、`routes/api/executions/`、`src/sources/registry.ts`、`src/sources/github/reader.ts`、`catch-up.ts`と、そのテスト。`AGENTS.md`、`README.md`、`README.ja.md`（使い方の章を足すだけ） | B、C、D、H |
| F | `POST /api/events` | `routes/api/events.ts`、`src/sources/push/adapter.ts`、`src/core/body.ts`、`src/core/store.ts`と、そのテスト | B |
| G | 判定の台本 | `.claude/skills/verify-observation/`（`hooks-local.sh`、偽の宛先、SKILL.md、`features/`） | なし。通すにはEとFとHが要る |
| H | Polling | `src/core/poll.ts`、`src/sources/watch/adapter.ts`と、そのテスト | B |

完了条件。

| | 完了条件 |
| --- | --- |
| A | マイグレーションが12.1のとおり（索引は4つ。部分索引のWHEREは`ACTIVE`の定数から作る）で、`void db generate`を流し直しても差分が出ない。`replay-compare.sh`と`core-compare.sh`がPASS。`src/server/tick.ts`は段を呼ぶ順番まで書き、まだどこからも呼ばない |
| B | 10.2の表の全部の組み合わせと、人が書く要求の確認をテストで見る。`/api/items`と`/api/links`への要求は、メソッドを問わずいまと同じ判定になる。読むトークンで、`POST /api/%68ooks`のように書き方を変えた書くpathが断られる（15.6）。6.1と10.4の断る値（`hook`を含む）を`settings.test.ts`で見る。新しいキーを書かない設定から、いまと同じvarsができる（足した名前は空）。`replay-compare.sh`がPASS。READMEの英日に、足した設定のキーと`HOOK_SECRETS`の入れ方を書く |
| C | 9つの演算、`any`、`not`、値が無いとき、継承した名前をテストで見る。5.3の手順を、書く`batch`の前で止めて流し直すテストがある。写した古い行、24時間を過ぎた行、深さ5のEventが5.5と8.1のとおりになる。要求を組み立てられないEventで、`request`がnullの`pending`ができる。headerに差し込む値に`{{`があるEventも同じになる。8.3の計画のテストがあり、`waiting`が10万行あっても判定の文が`executions`を`SCAN`しないことを`EXPLAIN QUERY PLAN`で見る（14.1） |
| D | 7.1の表の全部の行、`Retry-After`の2つの形と上下の限り、3件続けた停止、1時間の上限、全体の上限、2本を重ねた取り合いをテストで見る。`executions`のどの列にも、秘密の値が残らない。7.4のEventが、止める3つの`batch`のそれぞれで1行だけ入り、人が止めたときと、もう止まっていたときには入らない。人が止めた後に送信中の実行が失敗で終わっても、止まった理由と時刻が書き換わらない。取り直された実行に遅れて戻った結果では、失敗を数えない。`request`がnullの`pending`は、送らずに`failed`（`template`）になり、失敗に数える。429で止めたとき、同じHookの`pending`の`due_at`が`paused_until`へ移る。`waiting`が10万行あっても、付録Aの文が`executions`を`SCAN`しないことを`EXPLAIN QUERY PLAN`で見る（14.1） |
| E | 4.6のAPIが動く。版の違う`PATCH`が409になる。`test`の応答に秘密の値が入らない。`targets`が空なら、tickがD1を1回も呼ばない。1回のtickの`batch`が50回以内である。`replay-compare.sh`と`core-compare.sh`がPASS。Gの台本がPASS。READMEの英日に、APIの使い方、止め方、止まったことの知らせ方（7.4の例）、ループの注意、差し込む値の注意、費用、写す台本を流すときの注意を書く |
| F | 10.3の断る順番と、10.4の名前の決まりをテストで見る。`causedBy`の無いEventの文が、変える前と同じ文字列である。深さ4の実行からのEventが深さ5になる |
| G | 15.2の表の全部の行と、`delayMinutes`、時刻のHook、`POST /api/events`からの連鎖が深さで止まること、watchの変化と無変化、Hookが自動で止まったときに知らせのHookが1回だけ送ることを、手元の開発サーバーで判定する。actionのHookの要求が、いまの経路が偽のactionへ送る要求と同じことを見る。判定を1か所変えた版でFAILになる |
| H | 変わらないときにEventを作らない、初めてのときに作らない、AからBになりAに戻ったら2つ作る、書く`batch`が失敗したら位置も進まないことをテストで見る |

マージの順は次のとおりである。

1. A。表ができるだけで、誰も読まない
2. B。FとEより先に入れる。いまのmiddlewareは読むトークンで`/api/`の全部のメソッドを通すので、書くAPIが先に入ると、配り済みのトークンで書けてしまう
3. C、D、F、H。互いに同じファイルを触らないので、順番は問わない
4. G。台本は先に書き始め、Eのブランチで流して直す
5. E。先にAPIのPR、次にtickとCronのPRを入れる。`crons/tick.ts`が入った時点で、Hookが動き始める

- どの段階でmainを出しても、Hookは動かないか、全部が動くかのどちらかになる。Eの1本目を入れるとHookを作れるが、2本目を入れるまではCronの予定が無いので動かない
- 動いている要求の全部に関わるのはBのmiddlewareである。BとGは別の人が行う
- READMEだけは、BとEの2つが触る。Eは、Bのマージの後に章を足す
- `routes/webhook/github.ts`と`src/server/action*.ts`は、どのissueも触らない
- `db/migrations/`は、Aだけが作る。列を足す必要が出たら、Aの担当が別のPRで足す。既に入ったファイルは変えない
- 型を変える必要が出たら、変える人がその変更だけのPRを先に出す
- どのissueもD1を読み書きするので、PR本文のcloudflare-do-safetyの欄に、全件の読み取りと上限の無いループが無いことを書く。C、D、E、Hは、8.3の表と照らした結果も書く

## 17. 要件との対応

| 要件 | Phase 2での扱い | 章 |
| --- | --- | --- |
| REQ-01 | 一部。`targets`、`watches`、`eventClients`を設定に書く。`sources`の表とAPIは作らない | 6、9、10 |
| REQ-02 | 作る。Webhook（いまのまま）、Polling、Cron、API Push、Manual | 9、10 |
| REQ-03 | 保つ。`readers`と`pollers`を引数で渡す | 13 |
| REQ-06 | 保つ。因果の2列を足す | 8、12 |
| REQ-08 | 作る。重複の停止、`test`の再評価、`run`の明示した再実行 | 4、5 |
| REQ-09 | 作る | 4 |
| REQ-10 | 作る。`delayMinutes`と`trigger.schedule`。複数のResourceにまたがる条件は作らない | 4、9 |
| REQ-11 | 一部。決まった規則だけ。AIの判定はPhase 5 | 4 |
| REQ-12 | 作る。宛先と秘密の値を足すときは、設定の変更が要る。専用のWorkerなどのカスタム処理は、HTTPの宛先として呼ぶ | 4、6 |
| REQ-13 | 一部。HTTPだけ | 6 |
| REQ-14 | 作る | 6 |
| REQ-15〜REQ-17 | Phase 3 | 12 |
| REQ-18 | 一部。送信の状態まで。相手の仕事の状態はPhase 3 | 12 |
| REQ-19、REQ-20 | Phase 3。相手が`causedBy`を付けて`POST /api/events`を呼ぶ形は、Phase 2で使える | 10、12 |
| REQ-21 | 作る。`causedBy`の付いたEventが別のHookを動かす | 8、10 |
| REQ-22 | 一部。因果のid、深さ、回数、冪等の鍵。クールダウンと金額の予算は作らない | 8 |
| REQ-23 | 一部。`POST /api/events`、hooks、executions。残りの読み取りは後のPhase | 4、10 |
| REQ-24〜REQ-26 | 後のPhase。読む権限と書く権限は、Phase 2で分ける | 10 |
| 12章の認証、監査性、信頼性、非同期処理 | 宛先ごとの秘密の値、実行ごとの版と要求、やり直しと失敗の記録、受信と実行の分離 | 5、6、7、12 |

## 18. 決めた点

#18のコメントで決めた。18.1は本人に聞いた点で、1つを仮の答えから変えた。18.2は、全部を仮の答えのとおりにした。

### 18.1 運用と範囲

| 点 | 決めた形 | 理由と、逆にしたとき |
| --- | --- | --- |
| 毎分のCronを、Hookを使わない導入先にも足すか | 足す。Cron Triggerの枠を1つ使うことはREADMEに書く | 1か月に43,200回の起動が増え、Cron Triggerの枠を1つ使う（無料プランは5つまで）。Voidでは設定で消せない。`targets`が空なら、D1を読まずに終わる。断るなら、Hookを使う人が`crons/tick.ts`を自分で足す形になる |
| Eventから送るまで、最大で約1分かかってよいか | よい | 受け口を1行も変えずに済むことを優先する。数秒にするなら、webhookのrouteに1行足し、5.1の30秒の制限を受け入れる |
| 宛先を足すときだけ、設定の変更とデプロイが要る形でよいか | よい。Hookを足す、変える、止めるには要らない | Hookを書く権限が漏れても、知らない相手へ送れない。APIで足せるようにするなら、6.1の案(c)になる |
| 止まっていた間や前の版に戻していた間のEventで、24時間以内なら後から動かすか | 動かす | 発火を失わないことを優先する。動かさないなら、時間を1時間に縮める |
| Pollingの実物として、URLを見るwatchを1つ作るか | 作る | 受け入れ条件の「PollingでEventが入る」を実物で確かめるためである。作らないなら、Hを枠とテスト用のAdapterだけにする |
| actionの経路を、Phase 2の間は残すか | 残し、Phase 3で移す | 画面と記録が変わるためである。Phase 2の間に1つのラベルで両方を動かすと、actionへの要求は2つになる |
| Hookが自動で止まったことを知らせるか | 知らせる。止まったことをEventにし、別のHookで送る（7.4）。仮の答え（知らせない）から変えた | 気づかないまま仕事が始まらなくなるのを避けるためである |

Hookの本文に書いた値は、privateのrepoの題や本文でも宛先へ送られる。既定では、宛先は空で、作ったHookは止まっている。

### 18.2 技術の点

| 点 | 決めた形 |
| --- | --- |
| 発火の形 | idを読み進める（5.1の案(d)） |
| 秘密の値の置き場 | `HOOK_SECRETS`の1つのJSON（6.2の案(b)） |
| 1時間の上限 | 1つのHookは既定20、最大300。全体は300 |
| 連鎖の深さ | 5 |
| やり直し | 1分後と5分後。合わせて3回 |
| 429で時刻が無いときの停止 | 1時間。下限5分、上限7日 |
| 自動で止めるまでの連続の失敗 | 3件 |
| 上限に達したHook | 待たせずに止め、残りを取り消す |
| 停止したときに待っていた実行 | 取り消す。要る分は`retry`で送る |
| 条件の判定 | 自分で書く（4.3） |
| 時刻の計算 | cronerを足す（9.2） |
| `POST /api/events`の置き場 | Accessの裏。大きさは256KBまで |
| 配り済みの読むトークン | 新しい書くAPIには使えないようにする |
| `executions`の保持期間 | 決めない。いまの`events`の行と同じく、自動では消さない |
| 止まったことのEvent | 7.4の形。深さを引き継がない。見直し（15.6）の後に決めた |

## 付録A.判定と送信のSQL

`<ACTIVE>`は`src/core/hooks/types.ts`の`ACTIVE`（`status IN ('waiting', 'pending', 'sending')`）である。この文字列のまま書かないと、部分索引が使われない。

判定で読む3つの文（1つの`batch`）。

```sql
SELECT h.id, h.version, h.after_event_id, h.active_since, h.paused_until, v.definition
FROM hooks h JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version WHERE h.enabled = 1;

SELECT max(id) AS m FROM observation_events;

SELECT id, source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, depth
FROM observation_events
WHERE id > max(
    coalesce((SELECT CAST(position AS INTEGER) FROM jobs WHERE name = 'dispatch'), 0),
    (SELECT min(after_event_id) FROM hooks WHERE enabled = 1))
  AND received_at >= (SELECT min(active_since) FROM hooks WHERE enabled = 1)
ORDER BY id LIMIT 50;
```

判定で書く文（1つの`batch`）。1つ目を、合ったHookとEventの組ごとに並べる。`paused_until`が今より先のHookの`pending`は、`due_at`を`expires_at`にして止め置く（7.2）。

```sql
INSERT INTO executions (id, hook_id, hook_version, event_id, depth, status, attempts, max_attempts, due_at, expires_at, request, error_code, error, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING;

INSERT INTO jobs (name, position, updated_at) VALUES ('dispatch', ?, ?)
ON CONFLICT(name) DO UPDATE SET position = excluded.position, updated_at = excluded.updated_at
WHERE CAST(excluded.position AS INTEGER) > CAST(jobs.position AS INTEGER);
```

送信の前に、片づける文と、件数を読む文を流す（1つの`batch`）。片づけの2つの文は、送る時刻の来た行だけを見る。送信中の行は、取った時点で`due_at`を過ぎている。

```sql
UPDATE executions SET status = 'failed', error_code = 'lost', finished_at = ?, updated_at = ?
WHERE <ACTIVE> AND due_at <= ? AND status = 'sending' AND lease_until < ? AND attempts >= max_attempts RETURNING id, hook_id;

UPDATE executions SET status = 'expired', finished_at = ?, updated_at = ?
WHERE <ACTIVE> AND due_at <= ? AND expires_at <= ? AND (status <> 'sending' OR lease_until < ?);

SELECT hook_id FROM executions WHERE started_at > ? LIMIT 301;

SELECT h.id, json_extract(v.definition, '$.policy.maxPerHour') AS max_per_hour, h.paused_until
FROM hooks h JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version WHERE h.enabled = 1;
```

`paused_until`が今以前のHookがあれば、Hookごとに止め置いた行を戻す文を1つ作る（7.2）。`lost`で終えた行の文と、1時間の上限に達したHookを止める文と同じ2つ目の`batch`に、上限で止める文より前に並べる。`?1`が今、`?2`がそのHookの`paused_until`、`?3`がHookのidである。上限を止める文より前に置くのは、戻した行が送る時刻の来た新しい実行になり、上限に達したHookを今までどおり止めるためである。`paused_until`が同じかを見るのは、読んだ後に別のtickがまた止めたときに戻さないためである。

```sql
UPDATE executions SET due_at = ?2, updated_at = ?1
WHERE id IN (
  SELECT id FROM executions
  WHERE <ACTIVE> AND hook_id = ?3 AND status = 'pending' AND due_at > ?1 AND due_at = expires_at
    AND EXISTS (SELECT 1 FROM hooks WHERE id = ?3 AND enabled = 1 AND paused_until = ?2)
    AND NOT EXISTS (SELECT 1 FROM executions b
      WHERE b.<ACTIVE> AND b.hook_id = ?3 AND b.status IN ('pending', 'sending') AND b.due_at <= ?2 AND b.error_code = 'limited')
    AND (SELECT count(*) FROM executions b
      WHERE b.<ACTIVE> AND b.hook_id = ?3 AND b.status IN ('pending', 'sending') AND b.due_at <= ?2) < 6
  ORDER BY due_at LIMIT 6);
```

1件を取る文。取れなければ0行になる。`NOT IN`は、1時間の上限に達したHookがあるときだけ付ける。始めた実行のやり直しは、上限に達したHookでも取る。`request`がnullの行は、送らずに`failed`（`template`）として結果を書く。

```sql
UPDATE executions SET status = 'sending', attempts = attempts + 1, lease_until = ?, started_at = coalesce(started_at, ?), updated_at = ?
WHERE id = (
  SELECT e.id FROM executions e JOIN hooks h ON h.id = e.hook_id
  WHERE e.<ACTIVE> AND e.due_at <= ? AND e.expires_at > ?
    AND (e.status = 'pending' OR (e.status = 'sending' AND e.lease_until < ? AND e.attempts < e.max_attempts))
    AND h.enabled = 1 AND coalesce(h.paused_until, 0) <= ?
    AND NOT EXISTS (SELECT 1 FROM executions b
      WHERE b.<ACTIVE> AND b.hook_id = e.hook_id AND b.due_at <= ? AND b.status = 'sending' AND b.lease_until >= ?)
    AND (e.started_at IS NOT NULL OR e.hook_id NOT IN (?))
  ORDER BY e.due_at, e.event_id LIMIT 1)
RETURNING id, hook_id, attempts, max_attempts, request, error, lease_until, started_at;
```

結果を書く文（1つの`batch`）。2つ目から5つ目の文の番号は、`?1`が新しいstatus、`?2`が`failed`なら1、`?3`が429で止める時刻、`?4`が今、`?5`がHookのid、`?6`が実行のid、`?7`が`error_code`、`?8`が書いた後の`attempts`である。1つ目の文は`updated_at`を`?4`と同じ値にする。1つ目の最後の2つの条件は、持ち時間が切れて別のtickが取り直した実行を、遅れて戻ったtickが書き換えないためにある。`lease_until`は取ったときの値で、`retry`で`attempts`が0に戻った後に取り直された行とも区別する。`send.ts`は文ごとに番号を振り直している。

```sql
UPDATE executions SET status = ?, response_status = ?, response_excerpt = ?, error_code = ?, error = ?, due_at = coalesce(?, due_at),
  attempts = attempts - ?, lease_until = NULL, finished_at = ?, updated_at = ?
WHERE id = ? AND status = 'sending' AND attempts = ? AND lease_until = ?;

UPDATE hooks SET
  consecutive_failures = CASE WHEN ?1 = 'sent' THEN 0 ELSE consecutive_failures + ?2 END,
  paused_until = coalesce(?3, paused_until),
  enabled = CASE WHEN ?2 = 1 AND enabled = 1 AND consecutive_failures + 1 >= 3 THEN 0 ELSE enabled END,
  stopped_reason = CASE WHEN ?2 = 1 AND enabled = 1 AND consecutive_failures + 1 >= 3 THEN 'consecutive_failures' ELSE stopped_reason END,
  stopped_at = CASE WHEN ?2 = 1 AND enabled = 1 AND consecutive_failures + 1 >= 3 THEN ?4 ELSE stopped_at END
WHERE id = ?5 AND (?1 <> 'pending' OR ?3 IS NOT NULL)
  AND EXISTS (SELECT 1 FROM executions WHERE id = ?6 AND status = ?1 AND error_code IS ?7 AND attempts = ?8 AND updated_at = ?4 AND lease_until IS NULL);

-- 止まったことのEvent（7.4）。このbatchがHookを止めたときだけ1行が入る
INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload)
SELECT 'hook', 'hook.stopped', h.id || ':' || h.stopped_at, 'hook:' || h.id, NULL, h.stopped_at, h.stopped_at, NULL,
  json_object('hookId', h.id, 'name', json_extract(v.definition, '$.name'), 'version', h.version, 'reason', h.stopped_reason,
    'consecutiveFailures', h.consecutive_failures, 'executionId', ?6, 'errorCode', ?7),
  NULL
FROM hooks h JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version
WHERE h.id = ?5 AND h.enabled = 0 AND h.stopped_at = ?4 AND h.stopped_reason IS NOT NULL
ON CONFLICT(source, dedup_key) DO NOTHING;

UPDATE executions SET status = 'cancelled', error_code = 'hook_stopped', finished_at = ?4, updated_at = ?4
WHERE <ACTIVE> AND hook_id = ?5 AND status <> 'sending' AND (SELECT enabled FROM hooks WHERE id = ?5) = 0;

-- 429で止めたとき（?3がnullでない）だけ入れる
UPDATE executions SET due_at = expires_at, updated_at = ?4
WHERE <ACTIVE> AND hook_id = ?5 AND status = 'pending' AND due_at < ?3 AND due_at < expires_at
  AND EXISTS (SELECT 1 FROM executions WHERE id = ?6 AND status = 'pending' AND error_code = 'limited' AND attempts = ?8 AND updated_at = ?4 AND lease_until IS NULL);
```

- 2つ目の`enabled = 1`は、もう止まっているHookを止め直さないためにある。人が止めた後に送信中の実行が失敗で終わっても、`stopped_reason`と`stopped_at`を書き換えず、Eventも書かない
- 2つ目と5つ目の最後の条件は、1つ目の文がこの実行を書いたときだけ数え、pendingを送るためにある。取り直された実行には、別のtickの持ち時間が入っている。取り直したtickが同じ時刻に結果を書いていても、`status`、`error_code`、`attempts`のどれかが違う
- 5つ目の文は、429で止めたときだけ入れる。止めている間に送れない行を止め置き、送る時刻の来た行の索引の範囲から外す（7.2）。もう止め置いた行は書き換えない
- 3つ目と4つ目の文は、結果が`failed`のときだけ`batch`に入れる。4つ目は、Hookが有効なときも、そのHookの動いている行を全部たどるためである（15.6）
- `lost`で終えた行には、行ごとに2つ目から4つ目の文を並べ、1時間の上限に達したHookを止める文と1つの`batch`で流す。2つ目の最後の条件は`EXISTS (SELECT 1 FROM executions WHERE id = ?6 AND status = 'failed' AND error_code = 'lost' AND finished_at = ?4)`に替え、`?4`は`lost`の文の時刻にする

1時間の上限に達したHookを止める3つの文（1つの`batch`）。送っている途中の実行は取り消さず、結果を書かせる。

```sql
UPDATE hooks SET enabled = 0, stopped_reason = 'hourly_limit', stopped_at = ?4
WHERE id = ?5 AND enabled = 1
  AND EXISTS (SELECT 1 FROM executions WHERE <ACTIVE> AND hook_id = ?5 AND status = 'pending' AND due_at <= ?4 AND started_at IS NULL);

-- 上の止まったことのEventの文と同じ。?6と?7はnull

UPDATE executions SET status = 'cancelled', error_code = 'hourly_limit', finished_at = ?4, updated_at = ?4
WHERE <ACTIVE> AND hook_id = ?5 AND status <> 'sending' AND (SELECT enabled FROM hooks WHERE id = ?5) = 0;
```
