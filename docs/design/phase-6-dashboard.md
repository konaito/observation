# Phase 6の設計: 管理画面と、人が確かめて答える画面

この文書は、[要件定義](../requirements.md)のPhase 6の設計である。対象のissueは#28である。前提は[Phase 2の設計](phase-2-hooks.md)、[Phase 3の設計](phase-3-executions.md)、[Phase 4の設計](phase-4-sources.md)、[Phase 5の設計](phase-5-ai.md)と、mainに入った実装である。Phase 4のSourceの状態（#53）、Phase 5の骨組み（#74）と読むAPI（#77）は作っている最中なので、それぞれの設計の形に乗る。実装は13章の分け方で行う。

## 1. 範囲

Phase 6で作るもの。

- 人の判断を待つ仕事の一覧と、1件を読んで答える画面
- Hookを作り、試し、動かし、止め、失敗を見て、やり直す画面
- 実行、Event、Resource、設定とSourceの状態を見る画面
- 人がResourceどうしの関連を書く道（REQ-02のManual）
- 受け入れ条件の10個を1本で通す台本

作らないもの。業務の一覧や予定を見る画面、グラフ、通知の送信、設定を書き換える画面、利用者ごとの閲覧権限、画面の自動更新は作らない。通知は、Phase 3の10章のとおり、`intervention.requested`で動くHookが送る。

10の問いへの答えは次の表にある。

| 問い | 選んだ形 | 章 |
| --- | --- | --- |
| 画面の一覧と住所 | `/inbox`、`/overview`、`/hooks`、`/executions`、`/events`、`/resources`、`/settings`と、それぞれの1件。`/item`と`/stats`は変えず、`/`はナビに入口を1つ足すだけにする | 3 |
| 画面の数と、自分の番の速さ | Sourcesは`/settings`の中の節にする。通知のリンクから開けば、1回押して答え終わる。1件の画面は、何が起きるか、何を送るか、の順に並べる | 3、4 |
| 作り方 | サーバーのHTMLだけで作る。クライアントのJSは0行で、ライブラリも足さない。操作は`<form method="post">`で行う | 5 |
| 書き込みの守り | 画面のPOSTは、`Sec-Fetch-Site`が`same-origin`のときだけ通す。画面はAPIと同じ関数を呼び、Coreの書く関数を直接呼ばない。ほかのサイトの枠の中では開けない | 6 |
| 見せてよい値 | 残した値は全部見せる。外から来た値は箱に入れて印を付け、リンクにしない。外のURLはhttpとhttpsだけを、ホスト名を見せて開く | 7 |
| Hookを作る画面 | 見本とJSONで作る。「確かめる」が、読み下した文と、過去のEventに当てた結果を返す。作ったHookは止まっていて、人が有効にする | 8 |
| 人が関連を書く道 | 作る。`/resources/:id`に置く。書いた人と時刻は`manual`のEventに残す | 9 |
| Settings | 読むだけにする。秘密の値は、ある、無い、形が違う、のどれかだけを出し、直し方を並べる | 10 |
| 無料プランの枠 | 1画面の`batch`は6回以内、読む行は多くて約3,000行。索引を2つ足す | 11 |
| 分け方 | 骨組みの後に5人が同時に始める | 13 |

## 2. 動かせない条件

#28と、前のPhaseから引き継ぐ条件。

- `/item`、`/stats`、`/api/items`、`/api/links`、`/webhook/github`の住所、応答、見た目を変えない
- `/`は、ナビに「自分の番」へのリンクを1つ足す。住所、ほかの応答、ほかの見た目は変えない。#28は`/`の見た目も変えないと書いているが、`/`のブックマークで使っている人が新しい画面にたどり着けないので、この1つだけを例外にする。要件の14章の「既存のGitHub観測機能がそのまま動作する」は、リンクが1つ増えても満たす
- 既存の表と列、vars、secret、`DB`のbindingの名前を変えない。足すだけにする
- 承認と回答ができるのは人だけである。サービストークンは画面を開けない
- 画面からの操作も、APIと同じ権限の確認を通す。ほかのサイトから書かせない
- 画面の色は、`src/server/layout.tsx`の`:root`のトークンだけを使う。白地のままにする
- 無料プランで動く
- 1つの導入を1人が使う。利用者ごとの閲覧権限は作らない（要件の12章）
- `src/core/`に、Sourceの名前と画面のことを書かない

## 3. 画面の一覧と住所

### 3.1 一覧

| 住所 | 開いた人が最初に知りたいこと | できる操作 |
| --- | --- | --- |
| `/inbox` | 自分が答える仕事があるか。どれが急ぐか | 1件を開く |
| `/inbox/:id` | 何を頼まれているか。何が送られるか。答えるとどうなるか | 承認する、断る、答える、閉じる |
| `/overview` | 止まっているものがあるか | 無し。直す場所へのリンクだけ |
| `/hooks` | どのHookが動いていて、どれが止まっているか | 1件を開く、作る |
| `/hooks/new` | どう書けばよいか | 見本を入れる、確かめる、作る |
| `/hooks/:id` | 動いているか。なぜ止まったか | 有効にする、止める、試す、1回送る、直す、消す |
| `/executions` | 何が送られ、何が失敗したか | Hookと状態で絞る |
| `/executions/:id` | なぜ動いたか送らなかったか、AIがどう判定したか、何を送り、相手がどう答えたか | やり直す |
| `/events` | 何が届いているか | sourceとtypeで絞る |
| `/events/:id` | 何が届き、それで何が動いたか | このEventでHookを作る |
| `/resources` | 対象がどこにあるか | 題で探す、sourceで絞る |
| `/resources/:id` | いまの状態と、つながっているもの | 関連を足す、外す |
| `/settings` | 何が足りないか。どう直すか | 無し |

- 新しい画面の上に、共通のナビを置く。並びは「自分の番」「概要」「Hook」「実行」「Event」「Resource」「設定」「issueとPR」である。「自分の番」には、待っている介入の数を出す。51件以上は「50+」にする
- 390の幅では、ナビを1段のまま横に送る。2段に折ると、読む場所がその分だけ下がる
- 見出しの`observation`は`/inbox`へ、「issueとPR」は`/`へのリンクである
- `/`のナビの最後に、`/inbox`への入口を1つ足す。形は`<a href="/inbox" data-testid="inbox-entry">自分の番</a>`に決める。最後に置くのは、いまの3つのリンクの位置を動かさないためである。件数は出さない。出すと、`/`を開くたびに読む行が増え、版を比べる台本で外す値が毎回変わる
- `/item`と`/stats`にはリンクを足さない。`/inbox`へは、`/`の入口か、通知のリンクで入る
- Sourcesを独立の画面にしない。Sourceを直す場所は設定ファイルとsecretなので、鍵と宛先と同じ画面に並べたほうが、1回で直せる。止まったSourceは`/overview`にも出る
- 住所のidは`encodeURIComponent`で書く。`github:example/app#12`は`/resources/github%3Aexample%2Fapp%2312`になる。`%2F`と`%23`を含むidが、`[id]`のrouteに元の文字で届くことを確かめた（付録BのB-2）

### 3.2 画面ごとの項目

| 住所 | 出す項目 | 空のとき | 失敗のとき |
| --- | --- | --- | --- |
| `/inbox` | 4.1 | 「待っている仕事は無い」と、答えたものへのリンク | 止まっているものがあれば、件数と`/overview`へのリンクを上に出す |
| `/inbox/:id` | 4.2 | 無いidは404の画面 | もう答えがあれば、誰がいつどう答えたかを出し、ボタンを出さない |
| `/overview` | 最後に動いた時刻、止まったHook、失敗が続くSource、直近の失敗10件、直近1,000件の状態ごとの数、AIの判定を止めているか | 「止まっているものは無い」 | 最後に動いた時刻が5分より前なら、Cronが動いていないと赤で出す |
| `/hooks` | 名前、状態、きっかけ、宛先、直近1,000件の中の件数と失敗の数、止まった理由。AIが作って止まっているもの | 「Hookはまだ無い」と、作るボタン | 止まったものを先に並べる |
| `/hooks/:id` | 8.4 | 実行が無ければ「まだ動いていない」と、試す節へのリンク | 止まった理由、時刻、失敗した実行へのリンクを上に出す |
| `/executions` | 作った時刻、Hook、状態、相手の仕事の状態、HTTPの番号、理由。50件ずつ | 絞り込みを外すリンク | 失敗の行の状態を赤い字で書く |
| `/executions/:id` | 状態と理由、AIの判定（下の3.4）、送る要求か送った要求（見出しの決まりは下の3.3）、相手の応答の先頭、相手の仕事の状態とURL、成果物、きっかけのEvent、書いたEvent、介入、時刻の列 | 時刻を待つ実行の要求は「まだ組み立てていない」。送っていないほかの実行は、その理由（下の3.3）。判定の行が無い実行には、AIの判定の節を出さない | 理由を上に出し、やり直すボタンを置く。やり直せない理由もここに出す |
| `/events` | 受けた時刻、type、Resource、`actor`。50件ずつ | 「まだ何も届いていない」と`/settings`へのリンク | 絞り込みの値が誤りなら、その場に理由を出す |
| `/events/:id` | 共通の項目、`before`、`after`、`payload`、このEventで作られた実行 | 実行が無ければ「このEventで動いたHookは無い」 | 消えたEventは404の画面で、保持期間で消えることがあると書く |
| `/resources` | 題、type、状態、観測した時刻。50件ずつ | 同上 | 同上 |
| `/resources/:id` | 題、状態、外のURL、`data`、関連、直近のEvent 20件 | 関連が無ければ「関連は無い」 | 関連の相手がまだ観測されていなければ、idだけを出す |
| `/settings` | 10章 | Sourceが無ければ「Sourceはまだ無い」と、READMEの節の名前 | 足りないものを先に並べる |

- D1を読めないときは500の画面を出し、「D1を読めなかった。少し待って開き直す」と書く。例外の文は画面に出さず、Workersのログに書く
- 画面の要求が誤りのときは、入力を残したまま同じ画面を4xxで返し、誤りの理由を入力のすぐ上に出す
- 時刻は日本時間で出す。今年の時刻は`12/17 09:12`、ほかの年は`2025/12/17 09:12`と書く。期限には残り時間を添える

### 3.3 状態の言葉

| 値 | 画面の言葉 |
| --- | --- |
| `waiting`で承認待ち | 承認待ち |
| `waiting`で判定待ち | AIの判定待ち |
| `waiting` | 時刻を待っている |
| `pending`で429の止め置き | 429で止め置いている |
| `pending`で、要求を組み立てられなかった | 次の処理で失敗にする |
| `pending` | 次の処理で送る |
| `sending` | 送っている |
| `sent` | 送った |
| `failed` | 失敗 |
| `skipped` | 送らなかった |
| `cancelled` | 取り消した |
| `expired` | 期限切れ |
| `runState`の`queued`、`running`、`needs_input` | 受け付けられた、動いている、答えを待っている |
| `runState`の`succeeded`、`failed`、`cancelled`、`unknown` | 終わった、失敗した、取り消された、分からない |

色だけで状態を伝えない。状態はいつも言葉で出し、失敗と停止に`--deleted`、送ったものに`--open`を足す。`error_code`は、日本語の文の後に括弧で元の値も書く。元の値でREADMEと設計を引けるようにするためである。

判定待ちは、`approval`がNULLで、`due_at`と`expires_at`が同じ`waiting`である（[Phase 5の3.3](phase-5-ai.md)）。`/executions/:id`の見出し、`/executions`の表、`/hooks/:id`の直近の表と件数、`/overview`の件数、`/events/:id`の表は、どれも`executionWord`で言葉を決める。判定待ちの行には`data-judging`を付ける。`/item`のaction（PRを出す側のアプリ）の行も、同じ`isJudging`で判定待ちを見分ける（[Phase 3の7.3](phase-3-executions.md)）。

429の止め置きは、`status`が`pending`で、`due_at`が`expires_at`と同じ実行である（[Phase 2の7.2](phase-2-hooks.md)）。止めた時刻を過ぎても、429を受けた1件が送れて戻されるまで送らない。「次の処理で送る」と出すと、次の毎分の処理で送ると読めるので、言葉を分ける。

- 行は`src/server/screen/words.ts`の`isHeld`で見分け、件数のSQLは同じファイルの`heldPending`で数える。2つが同じ行を選ぶことは、coreが429で作った行で試験する。止め置いた行と件数には`data-held`を付ける
- `/executions/:id`の「送る予定」は、止め置いた実行では時刻を出さず、「429を受けた1件が送れたら、順に戻して送る」と書く。止め置いた実行の`due_at`は期限の時刻なので、そのまま出すと期限に送ると読めるためである。期限は「期限」の行に出る
- 止め置いた間に組み立てられなかった実行は、「送る予定」に「429を受けた1件が送れたら、戻して失敗にする」と書く。この実行は送らないためである（下の要求の節の表）
- `/hooks/:id`と`/overview`の件数は、止め置きを別の行に数え、同じ言葉で出す。行の言葉だけを変えると、同じ画面で行と件数の言葉が食い違うためである。`/overview`では、止め置きの件数を止め置いていない`pending`の後に置く
- `/executions`の絞り込みで`pending`を選ぶと、止め置いた実行も出る。選択肢の文は「次の処理で送る」のままにする。選択肢はどの`/executions`にも出るので、変えると止め置いた実行の無い画面まで変わるためである

要求を組み立てられなかった実行は、`status`が`pending`で、`error_code`が`template`である。送信の段はこの実行を取り出すと、送らずに`template`の失敗で終える（[Phase 3の6.3](phase-3-executions.md)）。「次の処理で送る」と出すと、届くと読めるので、止め置いていない行では「次の処理で失敗にする」と言い分ける。前は、件数の言葉とそろえるために見出しを「次の処理で送る」のままにしていた。止め置きと同じように件数も別の行に数えれば、行と件数の言葉はそろうので、この形に変えた（#144）。

- この形を書くのは、判定の段（`dispatch`）と、待った後に組み立てる段（`prepareWaiting`）だけである。どちらも`request`をNULLにして`error_code`に`template`を書く。送信の段が`pending`に書き戻す`error_code`は`limited`と`transient`だけで、やり直しは`error_code`をNULLに戻し、`request`のある実行だけを受ける。そこで、`request`を読まない一覧と件数でも、`status`と`error_code`で見分けられる
- 行は`src/server/screen/words.ts`の`isUnbuilt`で見分け、件数のSQLは同じファイルの`unbuiltPending`で数える。2つが同じ行を選ぶことは、coreが作った行で試験する。当たる行と件数には`data-unbuilt`を付ける。付く所は`data-held`と同じである
- 言葉を決める順は、判定待ち、承認待ち、429の止め置き、組み立てられなかった実行、ほかの`status`である。止め置いた間に組み立てられなかった実行は、戻されるまで失敗にもならない。そのため止め置きを先に見て、件数も止め置きだけに入れ、`data-unbuilt`を付けない。`unbuiltPending`は止め置きを除いて数える。除かないと、止め置きの件数が同じ言葉の2つの行に分かれる
- `unbuiltPending`は`error_code`を`IS`で比べる。`=`では、`error_code`がNULLの実行の値がNULLになる。件数は`GROUP BY`で数えるので、`limited`や`transient`の`pending`と別の組になり、「次の処理で送る」の件数が2つに分かれる
- `/executions/:id`の「送る予定」も、時刻を出さずに「次の処理で失敗にする」と書く。送らない実行に時刻を出すと、その時刻に送ると読めるためである。失敗になった後は、ほかの失敗した実行と同じく時刻を出す
- `/overview`の件数は、止め置いていない`pending`、組み立てられなかった実行、止め置きの順に置く
- `/executions`の絞り込みで`pending`を選ぶと、組み立てられなかった実行も出る。選択肢の文は、止め置きと同じ理由で「次の処理で送る」のままにする

`/executions`の絞り込みは`status`の値で引くので、`waiting`を選ぶと、時刻を待つ実行に加えて承認待ちと判定待ちの実行も出る。そこで`waiting`の選択肢だけは`executionWord`を使わず、「待っている（時刻、承認、AIの判定）」と書く。行の言葉は、それぞれの待ちの言葉のままにする。待ちの種類ごとに引くには、Coreの`readExecutions`と`GET /api/executions`の`status`の検査を変える必要があるので、選択肢の文だけを直す。

`/executions/:id`の要求の節は、要求を送っていない実行では、送っていない理由を書く。節の`data-unsent`に、下の表の印を書く。

| 実行 | 文 | 印 |
| --- | --- | --- |
| 時刻を待っていて、要求が無い | まだ組み立てていない | 無し |
| 判定待ち | まだ送っていない。AIが当てはまると答えるまで送らない | `judging` |
| 要求を組み立てられず、次の処理を待っている | 送らない。要求を組み立てられなかった（template）。次の処理で失敗にする | `template` |
| 要求を組み立てられず、429で止め置いている | 送らない。要求を組み立てられなかった（template）。429を受けた1件が送れたら、戻して失敗にする | `template` |
| 送らずに終わり、`error_code`がある | 送らなかった。`<error_codeの文>` | `error_code`の値 |
| 承認待ちのまま期限が切れた | 送らなかった。承認の無いまま期限が切れた | `expired` |
| 判定待ちのまま期限が切れた | 送らなかった。AIの判定が出る前に期限が切れた | `expired` |
| ほかの期限切れ | 送らなかった。送る前に期限が切れた | `expired` |

- 送らずに終わった実行は、`skipped`、要求の無い`failed`、送り始める前（`started_at`がNULL）に終わった`cancelled`と`expired`である
- 組み立てた要求が残っていれば、文の後に「送るはずだった要求は次のとおり」と書き、要求の表を出す。表だけを出すと、人が断った実行も送ったように読めるためである
- 判定待ちと、判定が理由で送らなかった実行では、文の後にAIの判定の節へのリンクを出す
- 1度でも送り始めた実行では、後で取り消しても期限が切れても、要求の表だけを出す。相手に届いたかもしれないためである
- 組み立てられなかった要求は、`request`がNULLで`error_code`が`template`の`pending`になる。送信の段はこの実行を取り出すと、送らずに`template`の失敗で終える（[Phase 3の6.3](phase-3-executions.md)）。そのため、失敗になる前から「送らない」と書く。待ってから組み立てた実行も同じ形になる。見出しの横の状態と「送る予定」は、どちらも「次の処理で失敗にする」である
- 429で止め置いた間に組み立てられなかった実行も、`template`の`pending`になり、止め置かれる。この実行は、止めた時刻を過ぎても、429を受けた1件が送れた処理の後も、止め置いたままで失敗にならない。その後の処理で、送信の段が止め置きを順に戻し、取り出して`template`の失敗で終える。戻す前に期限が来れば、期限切れで終わる。そのため、見出しの横は「429で止め置いている」のままにし、要求の節と「送る予定」には「429を受けた1件が送れたら、戻して失敗にする」と書く。「次の処理で失敗にする」は、止め置いている間は当たらない。「順に戻して送る」は、送らない実行に送ると書くことになる。見出しを変えないのは、`/hooks/:id`と`/overview`の件数が止め置きを同じ言葉で数えるためである。`/item`のactionの行も同じ文にする（[Phase 3の7.3](phase-3-executions.md)）
- 要求のある`failed`（`config`と`approval_required`）には文を出さず、要求の表だけを出す。最後の回は送る前に止まっているが、前の回に送ったかは実行の行から分からない。429で断られた回は`attempts`を戻し、`config`と`approval_required`の回は`response_status`をNULLで書き直すためである。見分けるには、送った回を残す列をCoreに足す必要がある。画面だけでは直せないので、今の形のままにする。「送った回数」も、送る前に止まった最後の回を含む
- やり直した実行では、やり直した後に送り始めたかで決める。前の回の記録は、やり直すときに消える。そのため、1度送って失敗した実行をやり直し、承認待ちに戻った後で断ると「送らなかった」と出る。`retryExecution`は`started_at`、`attempts`、`response_status`、`error_code`を消すので、前の回に送ったかは行に残らない。見分けるには、やり直しても消えない列をCoreに足し、`retryExecution`で書く必要がある。画面だけでは直せないので、今の形のままにする

節の見出しは、まだ送り始めていない実行で「送る要求」、ほかの実行で「送った要求」にする。

| 実行 | 見出し |
| --- | --- |
| `waiting`（時刻、承認、判定の待ち）と、`started_at`がNULLの`pending` | 送る要求 |
| 上のうち、要求を組み立てられなかった`pending` | 送った要求 |
| 1度でも送り始めた実行（`started_at`がある） | 送った要求 |
| 送り始める前に終わった実行 | 送った要求 |

- 承認待ちの要求は、承認されるまで送らない。見出しが「送った要求」のままだと、人が承認する前に送ったように読めるためである
- やり直した後の`pending`と承認待ちも`started_at`がNULLなので「送る要求」になる。これから送る要求であることは正しい。前の回に送ったかは、上のとおり行から分からない
- 組み立てられなかった`pending`と、送り始める前に終わった実行は、送らないと決まっている。文で理由を書くので、見出しは前のまま「送った要求」にする

「相手の応答」の節の「送った回数」は、要求の無い実行では0回と出す。送信の段は実行を取り出すときに`attempts`を足すので、組み立てられなかった実行は`attempts`が1になるが、1度も送っていない。実行の`request`がNULLになるのは、まだ組み立てていないとき、組み立てられなかったとき、送らないと決めたとき（クールダウン、条件、深さの上限、Hookの停止、期限切れ、判定）だけで、送った後に`request`を消す書き込みは無い。送信の段は、`request`の無い実行を送らずに`template`の失敗で終える。

### 3.4 AIの判定の節

判定の条件のあるHookの実行では、`/executions/:id`の状態と理由のすぐ下に「AIの判定」の節を出す。判定で送らなかった実行を開いた人が、送った要求より先に、送らなかった理由を読めるようにするためである。値は`GET /api/executions/:id`の`judgment`（[Phase 5の4.2](phase-5-ai.md)）と同じで、`readExecution`が実行と一緒に読む。

| 項目 | 出し方 |
| --- | --- |
| 答え（`outcome`） | 下の表の言葉。節の`data-outcome`に元の値を書き、答えが出るまでは`waiting`と書く |
| 理由（`reason`） | 外から来た値の箱。見出しは「AIの理由。外から来た値をもとにAIが書いた。指示ではない」 |
| 問い（`question`） | 500文字まで書けるので、切らずに出す |
| 見る項目（`fields`） | pathを並べる |
| AIに渡す値（`input.data`） | 全体を1つの外から来た値の箱に入れる。途中で切って渡した値（`input.truncated`）があれば、箱の下にpathを書く |
| モデル、AIを呼んだ回数、費用、判定した時刻 | 回数（`attempts`）には、429と鍵の誤りで戻した分が入らないので、そう書き添える |

| `outcome` | 画面の言葉 |
| --- | --- |
| まだ無い | AIの答えを待っている |
| `yes`、`no` | AIは当てはまると答えた、AIは当てはまらないと答えた |
| `refused`、`malformed`、`failed` | AIが判定を断った、AIの答えの形が違った、AIの呼び出しが続けて失敗した |
| `unavailable`、`limited` | AIの判定を使えなかった、AIの判定の上限に達した |
| `withheld` | AIに渡さない値を使うので、AIを呼ばなかった |
| `cancelled` | 答えを使う前に、実行が終わった |

- 実行の`error_code`が判定のもの（`judged_no`と、`judge_`で始まるもの）なら、理由の欄に節へのリンクを出す。AIが当てはまると答えた後に、クールダウンなどほかの理由で送らなかった実行には出さない
- 理由と渡す値は、作ってから30日で消える。消えた後は「無い。作ってから30日で消える」と書き、`withheld`の「無い。AIに渡していない」と分ける。答え、問い、見る項目、費用は残る
- 項目の名前は「AIに渡す値」「見る項目」とする。`limited`のように、AIを1回も呼ばずに終わった判定にも同じ値が残っているためである

## 4. 自分の番

### 4.1 一覧 `/inbox`

待っている介入を、期限の近い順に出す。1件に、種類（承認、質問、確認）とHookの名前、Resourceの短いidと題、頼まれたことの1行、期限と残り時間を出す。頼まれたことの1行は次のとおりである。

| 種類 | 1行 |
| --- | --- |
| 承認 | `<宛先の名前>へ送ってよいか` |
| 質問 | 相手の質問の先頭。2行で切る |
| 確認 | `相手の仕事が終わった。成果物N件` |

- 一覧には、承認のボタンを置かない。送る中身を読まずに押せてしまうためである
- 行のどこを押しても1件が開く
- 一覧の下に「AIが作ったHook。有効にするかを決める」の節を置く。止まっていて、いまの版を`mcp:`で始まる作り手が作り、その版を人がまだ動かしていないHookである。ナビの数には入れない。期限が無く、急がないためである
- 答えた後は`/inbox?done=<介入のid>`へ移る。画面は、そのidの介入をD1から読み、「承認した: <Hookの名前>（<Resourceの短いid>）。次の毎分の処理で送る」のように結果を上に出す。URLの文を信じず、D1の値から書く。まだ答えの無いidなら何も出さない
- `?status=all`で、答えたもの、期限の切れたもの、取り消されたものも出す
- 上に出す「止まっているもの」は、自動で止まったHook（`enabled = 0 AND stopped_reason IS NOT NULL`）と、設定にあるpollのSourceとwatchのうち`stopped_at`のあるjobの数である。人が止めたHookと、設定から外したSourceのjobは数えない。失敗が続くだけのSourceは`/overview`にだけ出す。`/overview`も同じ式で数える

### 4.2 1件 `/inbox/:id`

並びは次のとおりである。390の幅で、開いてすぐの1画面に、1と2の全部と、3の初めの数項目が入る（付録BのB-4）。

1. 種類とHookの名前、その下にResourceの短いidと題
2. 答えるとどうなるか
3. 送るもの（承認）、質問（質問）、成果物（確認）
4. そのほかの情報。Hookと版、元のResource、きっかけのEvent、頼まれた時刻
5. 下に貼り付いたボタン

答えるとどうなるかの文。

| 種類 | 進める側 | 止める側 |
| --- | --- | --- |
| 承認 | 「承認すると、1分ほどで下の要求を`<宛先>`（`<ホスト名>`）へ送る。送ると戻せない」 | 「断ると、送らずに終わる。期限は`<時刻>`」 |
| 質問 | 「答えを送ると、`intervention.resolved`のEventを書く。これで動くHook: `<名前の一覧>`」 | 「閉じると、相手には何も送らない。期限は`<時刻>`」 |
| 確認 | 「確認したことをEventに書く。これで動くHook: `<名前の一覧>`」 | 「差し戻すことをEventに書く。これで動くHook: 同じ一覧」 |

- これで動くHookは、有効なHookのうち、きっかけに`intervention.resolved`を持つものである。条件までは計算しないので、「条件に合えば動く」と書く
- 質問で、これで動くHookが1つも無いときは、「答えを相手へ送るHookが無い。答えは記録されるだけである」と赤で出し、`/hooks/new?sample=answer`へのリンクを置く。Observationは、答えを相手へ直接は送らないためである（Phase 3の6.1）
- 頼まれた後にHookの版が変わったときは、「送るのは版Nで組み立てた上の要求である」と出す。Phase 3の6.3のとおり、承認で送るのは、見せた要求だからである
- Hookが止まっていて答えられないときは、答える前にその理由と`/hooks/:id`へのリンクを出す
- 承認は取り消せない。送る前の1分に取り消したいときは、`/hooks/:id`でHookを止める。止めると、待っている実行は取り消される

送るもの。`executions.request`を次の順に出す。

1. メソッドとpath
2. `body`の項目を、1行に1つずつ。入れ子は`issue.title`のようにつなぐ。40行を超えた分は、JSONの全文で見せる
3. `headers`とJSONの全文。畳んでおく。秘密の値は`{{secret.token}}`のまま出す

`body`のうち、要求の`untrusted`に当たる値は、7.2の箱に入れる。`untrusted`のキーが無い要求は、印を付ける前の版が作ったものか、外から来た値が1つも無いものである。見分けられないので、「外から来た値の印が無い要求である」と1行出す。`path`と`headers`に差し込んだ値には、もともと印が無い。この2つは文に混ぜず、表の値として出す。

### 4.3 答える

- フォームは、開いている住所へPOSTする。ボタンの`name`は`decision`で、値は`approve`、`reject`、`answer`、`dismiss`である
- 断るときに確認の画面を挟まない。断ると何も送られず、失うものが無いためである。承認も挟まない。送るものがすでに同じ画面にあり、もう1回押させても読む中身は増えない
- 受け側は`answerIntervention`を呼ぶ。結果ごとの画面は次のとおりである

| 結果 | 応答 |
| --- | --- |
| 200 | 303で`/inbox?done=<id>`へ移る |
| 400（答えが空など） | 400で同じ画面。入力は残す |
| 403（人でない） | 403の文。画面は作らない |
| 404 | 404の画面 |
| 409（もう答えがある、期限切れ、Hookが止まった） | 409で同じ画面。いまの介入の状態、答えた人、時刻、答えを上に出し、ボタンを消す |

同じボタンを2回押しても、Phase 3の`respond`が先の1回だけを通す。2回目は409になり、先の答えが見える。

### 4.4 片手で答える形

- ボタンは画面の下に`position: sticky`で貼り付ける。高さは44px以上、390の幅では同じ幅の2つを横に並べる。進める側を左の黒、止める側を右の白にする
- 文字の大きさは入力欄も16pxにする。16px未満だと、iOSのSafariが入力のときに画面を拡大することがある
- 質問の入力欄は、質問のすぐ下に置く。答える文を見ながら打てる
- `autofocus`は付けない。開いたときにキーボードが質問を隠すためである
- 戻るボタンで画面に戻ると、打った答えは残っていた（付録BのB-3）

## 5. 作り方

### 5.1 サーバーのHTMLだけで作る

いまの3画面と同じく、`hono/jsx`でサーバーが作るHTMLを返す。クライアントのJSは使わない。

| 案 | 選ばなかった理由 |
| --- | --- |
| 小さいJSを足す（JSONの色付け、自動更新） | CSPでscriptを全部止める形（6.4）が使えなくなる。外から来た文を多く出す画面なので、止めておく値打ちのほうが大きい |
| `htmx`か`hono/jsx/dom` | 部分の書き換えが要る操作が無い。どの操作も、押した後に別の状態の画面を読む |
| ReactなどのSPAを別に作る | 画面のためだけのAPI、ビルド、状態の持ち方が増える。JSが届くまで承認できない |
| JSONの編集の部品（CodeMirrorなど） | JSが要る。定義は多くて16KBで、誤りは行とpathで返すので、`<textarea>`で直せる |

- JSが無いので、どの操作もJS無しで行える
- 自動では更新しない。「最後に動いた時刻」を上に出し、読み直すのは人がする。毎分の更新を入れると、開いたままの画面が1日に約1,440回読む
- `<details>`と`<summary>`で畳む。開閉にJSは要らない

### 5.2 操作の形

- 操作は、開いている住所と同じ住所へ`<form method="post">`で送る。1つの画面に操作が2つ以上あるときは、`name="do"`のボタンの値で分ける。知らない値は400にする
- Accessのログインが切れた後のPOSTは、Workerに届かず、ログインの後に同じ住所のGETになった（付録BのB-8）。送り先を画面の住所と同じにしておけば、404にならず、元の画面が開く。押した操作は記録されない
- 成功したら303で移る。読み直しても、同じ操作を2回送らない
- GETでは、D1にも外にも何も書かない。AIの判定を含む試しは費用がかかるので、POSTだけにする
- 「消す」は、`<details>`を開いてから押す形にする。JSの確認の窓が使えないためである。「1回送る」と「やり直す」は、宛先の名前をボタンの横に書く

### 5.3 共通の部品

`src/server/screen/`に置く。いまの`src/server/layout.tsx`の見た目の規則は変えない。

- `layout.tsx`の`css`に規則を足すと、`/`の応答の`<style>`が変わる。`replay-compare.sh`は`<style>`まで比べるのでFAILする。足す規則は`src/server/screen/style.ts`に別の定数で置く
- 新しい画面の`<style>`は、いまの`css`と足す規則をつないだものにする。同じトークンと同じ表の形を使うので、いまの画面と同じアプリに見える。`css`を読めるよう、`layout.tsx`の`css`に`export`だけを付ける。応答は変わらない
- `style`属性は書かない。6.4の`style-src`は`nonce`の付いた`<style>`だけを通すので、ブラウザが`style`属性を捨てる。幅や余白の違いは、`style.ts`の規則で書く
- routeのファイルは`routes/(screen)/`の下に置く。`(screen)`は住所に出ない。その下の`_middleware.ts`が、人かどうかの確認と6.4のheaderを、全部の新しい画面に付ける。画面ごとに付け忘れることが無い
- `(screen)`の組と`_middleware.ts`が、開発サーバーと、ビルドした形の両方で働くことを確かめた（付録BのB-2）
- 画面は`renderScreen`で返す。`c.html`と`hono/html`は`page.tsx`の1か所だけで使い、試験で数を調べる。新しい画面だけ`<!DOCTYPE html>`を出す。いまの`/`には無いので、いまの3画面には使わない
- `renderScreen`の`title`は`<title>`にだけ出す。画面の見出しの`h2`は、画面のファイルがbodyに書く
- D1を読む関数と書く関数の失敗は、画面のファイルで受けずに投げる。`screenOf(c).exec`が失敗を`UnreadableError`に包み、`_middleware.ts`がD1に触らずに500の画面を描く。例外の文は画面に出さず、ログにだけ出す。書き込みの`batch`の失敗も同じ画面になる

## 6. 書き込みの守り

### 6.1 いま足りない守り

いまの`authorizePerson`は、`/api/`の下の書き込みだけを見る。`/api/`の外に人が書ける口が無かったためである。画面のPOSTを足すと、ほかのサイトに置いたフォームが、ログイン中のブラウザから承認を送れる。画面を足す前に、`/api/`の外の書き込みにも守りを入れる。

`/api/`の書き込みは`content-type: application/json`を求めるので、フォームからは送れない。画面はフォームで送るので、この決まりを画面には使えない。

### 6.2 送り主の確かめ

`authorizePerson`に、`/api/`の外への書き込みの決まりを足す。対象は、人のJWTで来た要求である。`/webhook/`の下、`/__void/`の下、Phase 5の`/mcp`は、それぞれの決まりのままにする。`/__void/`を外すのは、手元の開発サーバーで`DEV_NO_AUTH`の分岐が先に働き、tickを動かす`POST /__void/scheduled`もこの関数を通るためである。外さない形を試すと、tickが403になった（付録BのB-6）。

1. メソッドが`GET`か`HEAD`なら通す
2. `content-type`が`application/x-www-form-urlencoded`でなければ断る
3. `Sec-Fetch-Site`があれば、`same-origin`だけを通し、ほかは断る
4. `Sec-Fetch-Site`が無ければ、`Origin`が要求のURLのoriginと全部一致するときだけ通す
5. どちらも無ければ断る

理由と出典。

- 3と4の順は、Goの標準ライブラリの`http.CrossOriginProtection`と同じである。この型は`Sec-Fetch-Site`を先に見て、無ければ`Origin`のホストを要求のホストと比べる（[csrf.go](https://raw.githubusercontent.com/golang/go/go1.25.0/src/net/http/csrf.go)、go1.25.0の原文を読んだ）
- Goは、どちらも無い要求を通す。ブラウザでない呼び出しを止めないためである。ここでは断る。画面のPOSTを呼ぶのはブラウザだけで、ほかの呼び出しには`/api/`がある
- Goは`Sec-Fetch-Site: none`も通す。ここでは断る。`none`は、人が住所を打ち込んだときの値で、フォームの送信には付かない。送信した後の画面を読み直したときも`same-origin`だった（付録BのB-3）
- `same-site`も断る。同じドメインの別のサブドメインに、ほかの人が書けるサイトがあるかもしれない
- 比べるのはscheme、ホスト、ポートの全部である。Goはホストだけを比べる

`hono/csrf`は依存の中にあるが、使わない。`Sec-Fetch-Site`か`Origin`のどちらかが合えば通し、フォームで送れない`content-type`の要求は見ずに通すためである。ここでは`Sec-Fetch-Site`を先に見て、あればそれだけで決める。

画面に埋める使い捨てのトークンは足さない。`Sec-Fetch-Site`は、2023年からどのブラウザにもある（上の`csrf.go`の説明の文）。送らない古いブラウザでも`Origin`で止まる。トークンを足すと、置き場と期限が要り、開いたままの画面から答えたときに失敗が増える。

### 6.3 APIの権限を迂回しない

- 画面のPOSTは、`src/server/`の`hook-api.ts`、`intervention-api.ts`、`relation-api.ts`（9章）の関数だけを呼ぶ。引数の検査、人かどうかの確認、版の重なりの確認が、APIと同じ所で行われる
- 画面のファイルは、`src/core/`の書く関数（`createHook`、`updateHook`、`deleteHook`、`runHook`、`retryExecution`、`respond`）をimportしない。試験でimportの行を調べる
- 読むときは、Coreの読む関数を直接呼んでよい
- `_middleware.ts`は、`caller.kind`が`person`でない要求を403にする。サービストークンは、いまの`authorizeToken`が`/api/`の外を全部断るので、ここまで届かない。2つ目の守りとして置く
- 画面に渡す`HookDeps`には、`HOOK_SECRETS`を入れない。いまの`respond`と同じく、応答に秘密の値が混ざる道を無くすためである

画面の操作と、呼ぶ関数。

| 画面の操作 | 関数 | 同じことをするAPI |
| --- | --- | --- |
| 承認、断る、答える、閉じる | `answerIntervention` | `POST /api/interventions/:id/respond` |
| 確かめる（保存しない） | `checkDefinition`（足す） | 無し。書かず、送らない |
| 作る | `addHook` | `POST /api/hooks` |
| 有効にする、止める、直す | `changeHook` | `PATCH /api/hooks/:id` |
| 試す | `testHook` | `POST /api/hooks/:id/test` |
| 条件を見ずに1回送る | `startHook` | `POST /api/hooks/:id/run` |
| 消す | `removeHook` | `DELETE /api/hooks/:id` |
| やり直す | `resendExecution` | `POST /api/executions/:id/retry` |
| 関連を足す、外す | `addRelation`、`removeRelation`（足す） | 無し（9章） |

### 6.4 ほかのサイトの枠とscript

ほかのサイトが画面を枠に入れ、ボタンの上に別の絵を重ねると、人が気づかずに承認を押す。枠の中の送信は`same-origin`になるので、6.2では止まらない。Accessのcookieは`SameSite`の既定が`None`なので、枠の中でもログインしたまま開く（[Authorization cookie](https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/)）。

`routes/(screen)/_middleware.ts`で、`hono/secure-headers`を使って次を付ける。`hono`はもう依存にある。

| header | 値 | 理由 |
| --- | --- | --- |
| `Content-Security-Policy` | `default-src 'none'; style-src 'nonce-<要求ごとの値>'; base-uri 'none'; frame-ancestors 'none'` | scriptと外の画像を全部止める。HTMLの差し込みが起きても動かない |
| `X-Frame-Options` | `DENY` | `frame-ancestors`を読まない古いブラウザのため |
| `Referrer-Policy` | `same-origin` | 外のURLを開いたときに、介入のidを相手に渡さない。`no-referrer`は使わない。フォームの`Origin`が`null`になり、`Sec-Fetch-Site`を送らない古いブラウザでは6.2の4で断られる（付録BのB-6） |
| `Cache-Control` | `private, no-cache` | 共有のキャッシュに残さない。`no-store`と比べて、戻ったときの入力の残り方に差は無かった |

- `secureHeaders`の既定のうち、`Strict-Transport-Security`は外す。既定は`includeSubDomains`付きで180日ブラウザに残り、導入先のホストの下のほかのサブドメインにも及ぶためである。HTTPSに寄せるのは、導入先のCloudflareのゾーンの設定に任せる
- ほかの既定は残す。`Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Resource-Policy: same-origin`、`Origin-Agent-Cluster: ?1`、`X-Content-Type-Options: nosniff`、`X-DNS-Prefetch-Control: off`、`X-Download-Options: noopen`、`X-Permitted-Cross-Domain-Policies: none`、`X-XSS-Protection: 0`である

- `form-action`は付けない。ログインが切れた後のPOSTは、Accessのチームのドメインへ302し、設定によってはそこからログインの提供元のドメインへ302する。Chromeは302の先を1段ごとに`form-action`と比べるので、`form-action`に無いドメインへ移る段で止まり、押しても何も起きない画面になる（付録BのB-3とB-8）。提供元のドメインは導入ごとに違い、設定に無い。外すと失うのは、HTMLの差し込みが起きたときに外へ送るフォームを止める守りである。差し込みは7.5のエスケープで止め、scriptは`default-src 'none'`で止め、別のoriginからのPOSTは6.2で止める
- いまの3画面には付けない。見た目と応答を変えないためである。3画面には書き込みの操作が無い
- 枠の中で開けないことを、`frame-ancestors`のある画面と無い画面を並べて確かめた（付録BのB-3）

### 6.5 守れないこと

人のログインのcookieを持つものは、人と同じことができる。ブラウザを操作するAIやスクリプトに、ログイン済みのブラウザを渡すと、画面の値を全部読め、承認も押せる。READMEに書く。外のAIには、`/mcp`か、読むだけのトークンを渡す。

## 7. 見せてよい値と、外から来た値

### 7.1 境界

- 画面は、残した値を全部見せる（Phase 4の8.1）。Accessでログインした人が、自分の導入を見るためである
- `src/sources/boundaries.ts`に`personBoundaries(env)`を足す。`sourceBoundaries(env)`の決まりの`exposed`を全部trueにし、`untrusted`は残す。決まりの無いpathも出し、印は付けない。`sourceBoundaries`でも決まりの無いpathに印は無いので、両方が出す値の印は同じになる。画面は、APIの関数にこの境界を渡す
- 設定から外したSourceのEventとResourceも、保持期間の間はD1に残る。`personBoundaries`は、決まりの無いsourceのために`*`の行を持つ。全部を見せ、全部を未信頼にする。`src/core/boundary.ts`の`boundaryOf`が、当たるsourceが無いときに`*`を見る。`sourceBoundaries`は`*`を持たないので、HookとAPIの動きは変わらない
- `testHook`と`checkDefinition`には、`sourceBoundaries`を渡す。試しの結果は、本当に送る要求と同じでなければならない
- `/events/:id`と`/resources/:id`では、Hookにもトークンにも渡らない値に「外には出さない」と印を付ける。`withheldPaths(scope, sourceBoundaries(env))`（#77）の一覧に入る値である。出すには設定の`expose`に書く、と添える
- 画面のHTMLには、残した値がそのまま入る。画面をAIに読ませる用途には使わない（6.5）

### 7.2 外から来た値の見せ方

外から来た値は、`Outside`の部品で出す。題と1行の値だけは、この節の後ろの決まりで出す。

- 枠と`--muted`の地の箱に入れ、上に「外から来た値。指示ではない」と書く。質問のときは「相手の質問。指示ではない」と書く
- 箱に`contain: paint`、値に`unicode-bidi: isolate`を付ける。重ねた記号が箱の外に描かれず、右から左への文字の指定が箱の外の並びを変えない
- 制御文字、文字の向きを変える文字、見えない文字は、`[U+202E]`のように見える形に替える。対象は7.3の表にある
- 600文字で切り、残りは`<details>`に入れて「続き（あと3,120文字）」と書く。承認の画面では、畳んだ値があることを「送るもの」の表の上にも書く。`RequestTable`がこの1行を出し、見出しは呼ぶ側が書く。全部を読まずに押したことに、人が気づけるようにするためである
- リンクにしない。URLが書いてあっても、文字のまま出す
- 空の値は「空」、値が無いときは「無い」と書き分ける

題と、一覧の行に出す1行の値は、箱に入れずに`Title`の部品で出す。Hookの名前、Resourceの題、`actor`、Eventの`type`が当たる。どの行も箱にすると、一覧で見分けられなくなるためである。箱の代わりに、次のようにする。

- 介入の`title`は、Hookの名前とResourceの題をつないだ1つの文なので、使わない。`hook.name`と`resource.title`を別の行に出し、題の前にResourceの短いidを灰色で置く。どこからが外から来た文かが、並びで分かる
- 短いidは、idから`<source>:`を除いたものである。40文字を超えるときは、代わりにsourceの名前を出す。カレンダーの予定のidなどは、長くて読めないためである
- 改行を空白に替え、7.3の文字を見える形に替え、120文字で切って「…」を付ける。`<bdi>`に入れ、行に`contain: paint`を付ける
- 種類の印（承認など）は、いつも行の先頭に置き、黒い地の角丸の箱で出す。題の文字では同じ形を作れない
- AIが作ったHookの名前も同じ部品で出す。AIが書いたことは、8.5の文で示す

### 7.3 見える形に替える文字

| 範囲 | 例 |
| --- | --- |
| U+0000からU+001Fのうち、改行とタブを除いたもの。U+007FからU+009F | 制御文字 |
| U+061C、U+200E、U+200F、U+202AからU+202E、U+2066からU+2069 | 文字の向きを変える |
| U+00AD、U+200B、U+2060からU+2064、U+FEFF | 幅が無く、見えない |
| U+E0000からU+E007F | 見えない文字で、英数字の文を隠せる |

絵文字をつなぐU+200Dと、異体字のU+FE0Fは替えない。替えると、ふつうの絵文字が読めなくなる。表の「改行」にはU+000Dも入れる。HTMLの解析がU+000Dを改行に直すので、見えない文字にはならない。

### 7.4 外のURL

- `http:`と`https:`のURLだけを、`ExternalLink`の部品でリンクにする。ほかは文字で出す。`resource.url`をhttpとhttpsに絞っているのは一部のAdapterだけなので、画面でもう一度見る
- リンクの文字は「github.comで開く」のように、`URL`で読んだホスト名にする。外から来た題をリンクの文字にしない。国際化ドメインは、`URL`が返す`xn--`の形で出す
- `rel="noopener noreferrer"`と`target="_blank"`を付ける
- 画面が外のURLを読みに行くことは無い。`default-src 'none'`なので、画像も読まない

### 7.5 HTMLの差し込み

- `hono/jsx`は、文字列を全部エスケープする。`raw`は、`src/server/screen/page.tsx`の`<style>`に定数を入れる1か所だけで使う。試験で、`src/server/screen/`と`routes/(screen)/`の`raw`と`dangerouslySetInnerHTML`の数を調べる
- `href`に入れる値は、自分の画面の住所か`ExternalLink`だけにする。JSXは`javascript:`のURLをそのまま出すためである
- `<textarea>`の中身も子の文字列で渡す。`</textarea>`を含む定義で、試験する

## 8. Hookの画面

### 8.1 見本とJSONで作る

| 案 | 判定 |
| --- | --- |
| 全部の項目をフォームにする | 選ばない。条件の`any`の入れ子、`body`の自由なJSON、`track`の`states`を、JS無しのフォームで足したり減らしたりできない。検査も`parseDefinition`と2つになる |
| JSONだけ | 選ばない。白紙から書くには、typeの名前と差し込める値を別の画面で探す必要がある |
| 見本とJSON | 選ぶ。見本、きっかけ、宛先の3つを選ぶと、動く定義が入る。直すのは違う所だけで済む |

`/hooks/new`の上に、GETのフォームで`select`を3つ置く。

- 見本。8.2の7つと、いまあるHookの写し
- きっかけ。直近1,000件のEventに出たtypeと、その件数
- 宛先。設定の`targets`の名前と、承認が要るか

「見本を入れる」を押すと、選んだ値の入った定義が下の`<textarea>`に入る。`?event=<Eventのid>`で開くと、そのEventのtypeときっかけのResourceの値で埋める。

宛先が設定に1つも無いときは、作れない理由と、設定の`targets`の書き方を出す。

### 8.2 見本

`src/server/screen/samples.ts`に置く。どの見本も、例の宛先とつなぐと`parseDefinition`を通ることを試験する。

| 見本 | もとになる設計 |
| --- | --- |
| Eventが来たら送る | Phase 2の4.2 |
| 決まった時刻に送る | Phase 2の9.2（`schedule`） |
| しばらく変わらなければ送る | Phase 2の4.4（`delayMinutes`） |
| 人が承認してから送る | Phase 3の6章（`policy.approval`） |
| 仕事を頼み、終わりまで追う | Phase 3の3.2（`track`） |
| 質問の答えを相手に送る（`answer`） | Phase 3の10章の後ろの例 |
| 人の番を知らせる（`notify`） | Phase 3の10章。きっかけは`intervention.requested`だけにし、本文に`https://observation.example.com/inbox/{{event.after.interventionId}}`を入れる |

AIの判定を含む見本「AIが当てはまると答えたら送る」は、`samples.ts`の`JUDGE_SAMPLE`に置き、7つの見本とは分ける。設定の`ai`と`AI_API_KEY`がそろうときだけ`select`に出す。そろわない導入で`?sample=judge`を開くと、1つ目の見本を入れる。判定の条件の`fields`は`event.type`と`resource.title`にし、本文にResourceの題とURLを入れた。Resourceの無いEventでは要求を組み立てず、試すと「resource.title の値が無い」と出る。問い、`fields`、本文は、導入する人が直して使う。

### 8.3 確かめる

「確かめる」は`do=check`で送り、保存しない。`checkDefinition(exec, deps, body)`を`hook-api.ts`に足す。`parseDefinition`で検査し、通れば`tryHook`を直近のEventに当てる。どちらも今ある関数で、保存していない定義にも使える。

返す画面は、打った定義を残したまま、横に次を出す。390の幅では下に並べる。

1. 誤りがあれば、`path`と理由の一覧。JSONとして読めないときは、行の番号
2. 読み下し。きっかけ、条件、すること（宛先の名前とホスト名、メソッドとpath）、外へ出る値のpath、承認が要るか、終わりまで追うか、上限
3. 直近1,000件のうち、きっかけに合う新しい20件に当てた結果。Eventごとに、条件の1つずつの当たり外れ、送るか送らないか、組み立てた要求

読み下しは、定義だけから決まる文である。`name`と条件の値はHookを書いた人の文字なので、読み下しの文の中では引用符で囲む。

「作る」は`do=create`で、止めた状態で作り、303で`/hooks/:id`へ移る。作るときに有効にする道は置かない。画面で作る人は、作った後の1件の画面で試してから有効にする。押す回数は1回増えるが、誤った定義がすぐに送り始めない。

### 8.4 1件の画面

並びは次のとおりである。

1. 名前と状態。「動いている」「止まっている」「止まっている（3回続けて失敗）」「429で`<時刻>`まで待っている」
2. 止まった理由。自動で止まったときは、時刻、最後の失敗のHTTPの番号、失敗した実行へのリンク、直す場所へのリンク
3. ボタン。「有効にする」か「止める」、「試す」、「定義を直す」
4. 読み下し、いまの版と作った人、直近1,000件の状態ごとの数
5. 直近の実行10件
6. 試す。Eventの番号を空にすると、直近の20件に当てる。番号を入れて「条件を見ずに1回送る」を押すと、`startHook`で本当に送る
7. 定義の`<textarea>`。「確かめる」と「保存する（版4）」
8. 前の版。定義と作った人を畳んで並べる
9. 消す

決まり。

- 有効にする、止める、保存するのフォームは、開いたときの版を`version`で送る。`changeHook`が版の違いを409にする。画面は、打った定義を残したまま、いまの版の定義を横に出す。見た後に変わったHookを、知らずに有効にすることが無い
- 有効にすると、有効にした後に届くEventだけが対象になる（Phase 2の12.1）。ボタンの下に書く
- 止めると、待っている実行は取り消される。止める前の待ちの数をボタンの下に書く
- 消すと、待っている実行は取り消され、終わった実行と版は残る
- 「条件を見ずに1回送る」の横に、宛先の名前とホスト名を書く。承認の要るHookなら「承認待ちになる」と書く
- AIの判定を持つHookを試すときだけ、「AIの判定も試す。費用がかかり、きょうの残りはN回」のチェックを出す。設定の`ai`か鍵が無ければ出さない。チェックの無い試しは、AIを呼ばない
- Nは、`src/core/judgment.ts`の`testCallsLeft`で数える。試しの回数（`testCallsPerDay`）、全体の回数（`callsPerDay`）、このHookの回数（`callsPerHookPerDay`）の残りのうち、いちばん少ないものである。`judgeOnce`の`RESERVE_TEST`が回数で断る条件と同じなので、Nが0のときは`judgeOnce`も断る。MCPの`describe`が返す`remaining.testCalls`も、同じ関数で数える
- 全体の状態は、`/settings`と同じ`src/server/screen/ai.ts`の`readAi`で読む。止まった、相手が混んで待っている、上限に達した、鍵の形が違うときと、Nが0のときは、チェックを押せなくし、理由を出す
- 額の上限は、`readAi`と同じく、次の1回の最悪の額（`costCeiling`）を足して比べる。`judgeOnce`はその入力の最悪の額で比べ、1回の上限（`usdPerCall`）も見る。そのため、額の残りが少ないときは、押せないのに`judgeOnce`なら通る入力がある。押せたのに断られたときは、結果に「AIを呼ばなかった」と理由を出す
- 残りの回数は、AIを呼んだ後に読み直す。呼ぶ前に読むと、減る前の数を出すためである。描き直した画面では、チェックを外す。押し直すたびに費用がかかるためである
- 判定の条件のあるHookの試した結果では、AIが当てはまると答えたEventだけを「送る」とする。AIに聞いていないEventは「AIが当てはまると答えたら送る」と出し、判定の条件の行は「AIに聞いていない」とする。AIの理由は、外から来た値をもとにAIが書いた文なので、外から来た値の箱に入れて出す

### 8.5 AIが作ったHookを有効にする

AIが作れるのは、止めたHookだけである（Phase 5の9.4）。有効にするのは人で、その場所は`/hooks/:id`である。

- いまの版の作り手が`mcp:`で始まるとき、ボタンの上に「AIが作った版である。人はまだ有効にしていない。名前と条件の文もAIが書いた。下の『すること』と『外へ出る値』を見て決める」と出す
- 人が作ったHookをAIが直した版では、前の版との違いも出す。変わった`path`と、前の値、いまの値の表である。行の差ではなく値の差にするのは、キーの並びが変わっただけの違いを出さないためである
- 読み下しの「外へ出る値」に、未信頼のpathと、宛先のホスト名が必ず入る。名前の説明と中身が違うときに、ここで気づける
- 13.1の`readDefinition(definition, targets)`は、sourceごとの決まり（`sourceBoundaries`）を受け取らない。定義だけでは、どのsourceのEventが来るかも決まらない。そこで、`event.`と`resource.`で始まるpathを全部「外から来た値になりうるもの」として並べ、`hook.`と`execution.`はObservationの値として分ける。多めに並べるので、未信頼のpathを落とすことは無い
- 人が定義を保存すると、作り手は人になり、この印は消える

## 9. 人が関連を書く道

作る。会議と案件、請求書とissueのように、両方のデータに同じidが無いつながりは、Adapterも書けない（Phase 4の10章）。分かるのは人だけである。

### 9.1 画面

`/resources/:id`の関連の節に、「関連を足す」のフォームを置く。

- 相手のid。`/resources`の一覧と1件の画面に、写せる形でidを出す
- type。既定は`related`。`^[a-z][a-z0-9_]{0,39}$`に合う文字だけにする。このResourceの関連にもう使われているtypeを、`<datalist>`で候補に出す
- 向きは選ばせない。いつも、開いているResourceから相手へ書く。逆にしたいときは、相手の画面で足す。関連は両方の画面に出るので、読む人に向きの差は小さい
- `?to=<id>&type=<type>`で開くと、2つの欄を埋めておく。外のAIが見つけた関連は、AIがこの住所を人に見せ、人が押して書く。AIは自分では書けない（Phase 5の10章）。埋めた値は、URLを作った人が決めた値なので、相手の題と状態を出してから押させる

人が書いた関連だけに「外す」のボタンを出す。Adapterが書いた関連は、次の観測で書き直されるので外せない。相手から書いた人の関連には、ボタンの代わりに相手の画面へのリンクを出す。足したときと同じResourceのEventに、外したことが残るためである。

見えない文字を含むidは、欄に入れると別のidになる。`?to=`の相手がそのidのときは欄を埋めず、理由を出す。「外す」のidは、住所と同じ`encodeURIComponent`の形で送る。

### 9.2 書き方

`src/server/relation-api.ts`に`addRelation`と`removeRelation`を置く。

- `origin`は`manual.person`にする。`resource_relations`の主キーに`origin`が入るので、Adapterの入れ直しは人の行を消さない
- 表に列を足さない。誰がいつ書いたかは、`manual`の`manual.relation.added`と`manual.relation.removed`のEventに残す。`resource_id`は開いているResource、`actor`は人のメール、`after`は`{"toId": "...", "type": "..."}`である。`depth`は0にする
- 関連とEventを1つの`batch`で書く。もうある関連を足したときと、無い関連を外したときは、Eventも書かない（付録AのA-5）
- このEventはHookのきっかけにもなる。「関連が足されたら知らせる」が作れる
- 断るもの。人でない呼び手（403）、`resources`に無い相手（400）、自分自身（400）、同じResourceから50件を超える人の関連（409）。相手があるかを見るのは、idの打ち間違いに気づくためである
- 無いResourceから足すときは404、typeの形が違うときは400にする。50件に達していても、もうある関連を足したときは200で何もしない
- RESTの口は足さない。書けるのは人だけで、人には画面がある
- Resourceが保持期間で消えると、そこから出る人の関連も消える（Phase 4の9.3）。`manual`のEventは消えないので、書いたことは残る

## 10. 設定の画面

`/settings`は読むだけにする。設定の値の正本は、導入する人の`observation.config.json`と`void secret put`にある。画面から変えられるようにすると、正本が2つになり、次のデプロイで画面の変更が消える。

節は、足りないものを先に、次の順に並べる。

| 節 | 出すもの | 直し方として出すもの |
| --- | --- | --- |
| 足りないもの | 下の節の「無い」「形が違う」「止まった」を集めた一覧 | それぞれの行の直し方 |
| Source | `GET /api/sources`（#53）と同じ値。id、種類、状態、取得範囲、保持の日数、最後に受けた時刻、最後の失敗 | 止まったSourceは、設定か認証の値を直してデプロイすると、次の処理で動き直す（Phase 4の11章） |
| 宛先 | `targets`の名前、origin、承認が要るか、その宛先を使う有効なHookと`watches`、その2つが使う秘密の値の名前と有無。有効なHookが使うのに`targets`に無い宛先も出す | 設定の`targets`、`bunx void secret put HOOK_SECRETS` |
| 秘密の値 | secretの名前、使う所、ある／無い／形が違う | `bunx void secret put <名前>` |
| AI | モデル、直近24時間の回数、試した回数、額、それぞれの上限、状態（動いている、鍵が無いか形が違う、止まった、待っている、上限に達した） | 設定の`ai`、`AI_API_KEY` |
| Access | チームのドメインと`aud`があるか、`/mcp`の`aud`があるか、トークンの種類ごとの数 | 設定の`access` |

- 秘密の値の有無は、`src/server/screen/secrets.ts`の`secretPresence(env)`が、名前と状態だけを返す。値、長さ、先頭の文字は返さない。画面の部品は`env`を受け取らず、この関数の結果だけを受け取る
- 形が違うかは、いまの`readCredential`と`hook-env.ts`の検査で見る。どちらの誤りの文も値を含まない
- 使う所が無いsecretは、無くても「足りないもの」に入れない。Sourceを設定していない導入で、`SOURCE_GOOGLE`が無いと言わないためである
- 有効なHookの定義にある`{{secret.<名前>}}`を集め、`HOOK_SECRETS`に無い名前を「足りないもの」に出す。送るときに初めて分かる失敗を、先に見せる
- `watches`の`headers`が使う名前も、同じように出す。読むときに初めて失敗するためである。どのHookか、どの`watches`が使うかを行に書く
- 有効なHookの宛先が設定の`targets`に無いときも「足りないもの」に出す。行にはHookの名前、消えた宛先の名前、Hookの画面へのリンクを置く。直し方は、`targets`に戻すか、Hookを止めることである
- `HOOK_SECRETS`の形が違うときは、名前ごとに出さず、`HOOK_SECRETS`の1行にまとめる
- 失敗が続いているだけのSourceは「足りないもの」に入れない。間隔を空けて自分で読み直すためである。Sourceの節と`/overview`に出る
- 設定に`ai`が無ければ、AIの節には設定していないことだけを出す。有効なHookがAIの判定を使っていれば、そのHookと一緒に「足りないもの」に出す
- AIの判定が鍵か設定の誤りで止まったら「足りないもの」に出す。上限に達したときと、相手が混んでいて待っているときは出さない。時間がたつと自分で動き直すためである
- 「上限に達した」は、次の1回を呼ぶと、1日の回数か額の上限を超えるときに出す。額には、次の1回の最悪の額を足して比べる。判定の段が予約するときと同じ比べ方である
- `/overview`は、同じ状態を`src/server/screen/ai.ts`で読み、動いていないときだけ`/settings`へのリンクと一緒に出す。そのときは「止まっているものは無い」を出さない
- `/mcp`の`aud`が無いことは「足りないもの」に入れない。MCPを使わない導入があるためである。Accessの節に、`/mcp`は使えないと出す
- サービストークンのclient idは出さない。数だけを出す。設定ファイルで読めば足りる

## 11. 無料プランの枠

### 11.1 画面ごとの上限

無料プランのD1は、1回の呼び出しで問い合わせが50回まで、1日に読む行が500万、書く行が10万である（Phase 2の2章と8.2）。`batch`は、文の数にかかわらず1回と数える。

| 画面 | `batch` | 文 | 読む行の見積もり |
| --- | --- | --- | --- |
| `/inbox` | 4 | 7 | 約1,000 |
| `/inbox/:id` | 3 | 5 | 約200 |
| `/overview` | 2 | 6。設定に`ai`があれば8 | 約2,300。設定に`ai`があれば、直近24時間の判定の回数を足す |
| `/hooks` | 2 | 6 | 約2,000 |
| `/hooks/new` | 開く2、確かめる6 | 開く6、確かめる11 | 約2,500 |
| `/hooks/:id` | 開く2、確かめる6、試す7。AIの判定も試すと10 | 開く7、確かめる12、試す14。設定に`ai`と鍵があれば、それぞれ3足す。AIの判定も試すと21 | 約2,200。設定に`ai`と鍵があれば、直近24時間の判定の回数を足す |
| `/executions` | 3 | 5 | 絞らないとき約750、状態で絞ると約1,750。1行ごとに、Hookの版、Event、Resourceの3行を主キーで読む分を含む（#157） |
| `/executions/:id` | 3 | 8 | 約60 |
| `/events` | 3 | 5 | 約2,100 |
| `/events/:id` | 3 | 6 | 約150 |
| `/resources` | 2 | 4 | 約1,200。題で探すと約2,200 |
| `/resources/:id` | 開く4、足す2、外す1 | 開く9、足す4、外す2 | 約300 |
| `/settings` | 5 | 8とSourceの数 | 約700 |

- `/settings`と`/overview`が読むAIの判定の回数は、設定の`callsPerDay`（既定300）が上限の目安になる
- どの画面の数にも、ナビの数と最後に動いた時刻を読む1回の`batch`（2文、約100行）を含む
- `/inbox/:id`の文は、介入を読む1文と、きっかけのEventとHookの状態と`intervention.resolved`で動くHookを読む2文である。きっかけのEventのidは介入の行に無いので、実行から引く。`/inbox`の4回と7文は`?done=`があるときで、無いときは3回と6文になる
- 上限は、`batch`が6回、文が20（`/settings`は20とSourceの数）である。50回の枠には余裕がある。上限を置くのは、後から足した問い合わせで開くのが遅くなるのに気づくためである。試験で、数えるExecutorを渡して見る
- 読む行は、付録Bの計画と件数からの見積もりである。1画面を2,500行として、1日に300回開くと75万行で、枠の15%になる
- 画面を開いても、D1に1行も書かない
- `/hooks/:id`の「試す」（`do=test`）だけ、最悪で`batch`が7回になる。ナビの数の1回、Hookと画面の読み取りの1回、`tryHook`の5回（Event、Resource、detail、payloadを10件ずつ2回）である。`tryHook`はHookの定義を読み終えるまで始められないので、6回にまとめられない。人が押すPOSTで、開くたびには読まないので、上限を7とする。payloadもdetailも使わない定義では4回である。Hookの3行の`batch`と文の数は、`test/screen/hooks.test.ts`で`bun:sqlite`を使って1回だけ測った値である。読む行は見積もりのままである
- `/hooks/:id`の「AIの判定も試す」（チェックを付けた`do=test`）は、`batch`が10回、文が21である。チェックの無い試すの7回に、3回足す。`judgeOnce`が台帳に予約する1回と、AIの答えを精算する1回は、AIを呼ぶ前と後に分かれるのでまとめられない。残りの回数を呼んだ後に読み直す1回も要る（8.4）。AIを呼ぶのは人が押したときだけで、開くたびには読まないので、上限を10回とする。相手が429を返したときは、精算の`batch`に待ちの2文が入り、文は23になる。この行だけ、文の上限を23とする
- 設定に`ai`と鍵があると、`/hooks/:id`を開く、確かめる、チェックの無い試すは、AIの状態と、このHookの回数を読む3文が、Hookの読み取りと同じ`batch`に入る。`batch`の数は変わらない。判定の条件の無いHookでも読む。読むかを決めるのにHookの定義が要り、定義を読んでから読むと`batch`が1回増えるためである
- `/hooks/:id`の数は、`test/screen/hooks.test.ts`で`bun:sqlite`を使って1回だけ測った値である
- `/executions/:id`の8文は、ナビの2文、実行と判定の記録を読む2文、きっかけのEventなどを読む4文である。判定の記録を読む文は、判定の条件の無いHookの実行でも流れ、主キーで1行を探すだけで終わる
- EventとResourceの4行の`batch`と文の数は、`test/screen/observed.test.ts`で`bun:sqlite`を使って数えた値である。`/resources/:id`の文が1つ多いのは、人の関連を別に読むためである。`readResource`は関連を主キーの順に50件で切るので、Adapterの関連が多いResourceでは、人の関連が切れて外せなくなる。足すのを断って画面を描き直すときは、`batch`が5回になる
- `/executions`の5文は、状態か相手の仕事で絞るときの値である。窓のいちばん古い行を読む文が1つ増える。絞らないときとHookで絞るときは4文である

### 11.2 足す索引

2つ足す。

| 索引 | 使う画面 | 無いとき |
| --- | --- | --- |
| `executions_event_idx`（`executions(event_id)`） | `/events/:id`の「このEventで作られた実行」 | 10万行を全部読む |
| `observation_events_cause_idx`（`observation_events(cause_execution_id)`、`WHERE cause_execution_id IS NOT NULL`） | `/executions/:id`の「書いたEvent」 | 同上 |

- 実行を1つ作るたびに書く行が1つ、因果のあるEventを1つ書くたびに1つ増える。どちらの列も後から変わらないので、更新では増えない
- 索引を作るマイグレーションは、いまある行の数だけ書く。書く行は、`executions`の行と、`cause_execution_id`のある`observation_events`の行の合計である。合計が9万行を超える導入で流すと、無料プランの1日の書く行を1回で使い切る。READMEの「更新」に、流す前に2つの数の合計を数えることと、超えるときは有料プランに切り替えてから上げるか、前の版のままにすることを書いた。2つの索引は1本のマイグレーションにあるので、日を分けて当てることはできない

### 11.3 問い合わせの書き方

- Hookごとの件数は、`NOT INDEXED`を付けて主キーの範囲で読む。付けないと、`GROUP BY hook_id`のために`executions_hook_idx`を最初から最後まで読む（付録BのB-1）
- 実行の続きは、`readExecutions`に`before`（実行のid）を足して読む。`status`か`runState`で絞るときは、`before`より古い1,000件の中から絞る。窓の中に当たりが無くても、「もっと古い実行」のリンクを出す（付録AのA-3）
- 絞り込みの値は、いまの`listExecutions`と同じ検査を通す

## 12. 表、設定、Event

- 表と列は足さない。索引を2つ足す（11.2）
- 設定のキー、vars、secretは足さない
- Eventは`manual.relation.added`と`manual.relation.removed`を足す。`POST /api/events`では、`manual.relation.`で始まるtypeを、トークンからも人からも送れない（400。`src/sources/push/adapter.ts`の`RESERVED_TYPE_HEADS`）。関連が足されたら動くHookを、外から送ったEventで動かせないようにするためである。ほかの`manual.*`は、人が自分のEventに使っているので断らない
- 前の版に戻すとき。索引と、`origin`が`manual.person`の行が残る。前の版はどちらも読むだけで、止まらない。前の版の画面には、新しい住所が無い

## 13. 実装の分け方

### 13.1 分け方

骨組み（A）の後に、B、C、D、E、Fの5人が同時に始める。

| | 仕事 | 触るファイル | 依存 |
| --- | --- | --- | --- |
| A | 骨組み | `db/schema.ts`、`db/migrations/`（11.2の索引2つ）、`src/core/boundary.ts`（`*`の行）、`src/sources/boundaries.ts`（`personBoundaries`）、`src/server/access.ts`と`middleware/01.access.ts`（6.2）、`src/server/layout.tsx`（`css`の`export`）、`routes/(screen)/_middleware.ts`、`src/server/screen/`の`context.ts`、`page.tsx`、`style.ts`、`nav.ts`、`parts.tsx`、`form.ts`、`shell.ts`、`words.ts`（3.3の言葉）、`test/access.test.ts`、`test/screen/`、この文書（下の「Aが本物のAccessで確かめること」の結果） | #74と#53の後。マイグレーションの番号と`access.ts`が重なるため |
| B | 自分の番 | `routes/(screen)/inbox/index.tsx`、`routes/(screen)/inbox/[id].tsx`、`src/server/screen/inbox.ts`、`test/screen/inbox.test.ts` | A |
| C | Hookの3画面 | `routes/(screen)/hooks/index.tsx`、`new.tsx`、`[id].tsx`、`src/server/screen/hooks.ts`、`samples.ts`、`reading.ts`（読み下し）、`src/server/hook-api.ts`（`checkDefinition`）、`test/screen/hooks.test.ts`、`test/hook-api.test.ts` | A。AIの判定の試しだけ#75 |
| D | 実行と概要 | `routes/(screen)/overview.tsx`、`routes/(screen)/executions/index.tsx`、`[id].tsx`、`src/server/screen/executions.ts`、`overview.ts`、`src/core/hooks/store.ts`（`before`）、`test/screen/executions.test.ts` | A。概要の「AIの判定を止めているか」だけ#75 |
| E | Event、Resource、関連 | `routes/(screen)/events/index.tsx`、`[id].tsx`、`routes/(screen)/resources/index.tsx`、`[id].tsx`、`src/server/screen/observed.tsx`、`src/server/relation-api.ts`、`test/screen/observed.test.ts`、`test/relation-api.test.ts` | A、#77（`src/core/read.ts`と`withheldPaths`） |
| F | 設定、台本、文書 | `routes/(screen)/settings.tsx`、`src/server/screen/settings.ts`、`secrets.ts`、`.claude/skills/verify-observation/`（`screens-local.sh`、`screens-drive.ts`、`screens-check.ts`、`acceptance-local.sh`、`replay-mask.ts`、`replay-drive.ts`、`SKILL.md`）、`routes/index.tsx`（`/`の入口の1要素だけ）、READMEの2つ、`docs/requirements.md`の14章、`test/screen/settings.test.ts` | A。AIの節は#75。最後の確かめはBからEと#64、#54の後 |

型と関数の形。Aが置く。

```ts
// src/server/screen/context.ts
export type Screen = {
  exec: Executor
  deps: HookDeps              // HOOK_SECRETS は入れない。boundaries は sourceBoundaries
  shown: Boundaries           // personBoundaries。介入と Event と Resource を見せるときに使う
  caller: Caller              // kind は person だけ
  now: number
}
export function screenOf(c: Context): Screen

// src/server/screen/form.ts
export const FORM_MAX_BYTES = 128 * 1024
export type Form = { get(name: string): string | undefined }
export function readForm(c: Context): Promise<{ ok: true; form: Form } | { ok: false; status: 400 | 413 }>

// src/server/screen/page.tsx
export type ScreenName = "inbox" | "overview" | "hooks" | "executions" | "events" | "resources" | "settings"
export function renderScreen(c: Context, page: { title: string; screen: ScreenName; status?: 200 | 400 | 404 | 409 | 413 | 500 }, body: Child): Promise<Response>
export function seeOther(c: Context, path: string): Response   // 303。path は / で始まるものだけ

// src/server/screen/nav.ts
export const SCREENS: { name: ScreenName; path: string; label: string; ready: boolean }[]
export const pathTo: { inbox(id: string): string; hook(id: string): string; execution(id: string): string; event(id: number): string; resource(id: string): string }

// src/server/screen/shell.ts
export type Shell = { waiting: number; tickAt: number | null }
export function readShell(exec: Executor, now: number): Promise<Shell>

// src/server/screen/parts.tsx
export const Outside: FC<{ value: string | null; label?: string }>          // 7.2。null は「無い」と出す
export const Title: FC<{ text: string }>                                    // 7.2 の題と1行の値
export const Subject: FC<{ resource: { id: string; source: string; title: string | null } | null }>  // 短い id と題
export const ExternalLink: FC<{ url: string | null }>                       // 7.4
export const RequestTable: FC<{ request: PreparedRequest }>                 // 4.2 の「送るもの」。B、C、D が使う
export const Values: FC<{ value: Json; root: string; untrusted: string[]; withheld?: string[] }>  // before、after、payload、data
export const Notice: FC<{ tone?: "good" | "bad"; children: Child }>
export const Problems: FC<{ problems: Problem[] }>
export const Time: FC<{ at: number | string | null }>
export const Deadline: FC<{ at: number; now: number }>
export function visibleText(text: string): string                           // 7.3
```

| 関数 | 置き場 | 役割 | 書く人 |
| --- | --- | --- | --- |
| `personBoundaries(env)` | `src/sources/boundaries.ts` | 7.1 | A |
| `authorizePerson(r, email)` | `src/server/access.ts` | 6.2。`AccessRequest`に`origin`と`ownOrigin`を足す | A |
| `checkDefinition(exec, deps, body)` | `src/server/hook-api.ts` | 8.3 | C |
| `readDefinition(definition, targets)` | `src/server/screen/reading.ts` | 読み下しの行を返す。D1に触らない | C |
| `differences(before, after)` | 同上 | 8.5の値の差 | C |
| `proposals(exec)` | `src/server/screen/inbox.ts` | 付録AのA-2 | B |
| `addRelation(exec, caller, input, now)`、`removeRelation` | `src/server/relation-api.ts` | 9.2 | E |
| `secretPresence(env)` | `src/server/screen/secrets.ts` | 10章 | F |

- `readForm`は、`src/core/body.ts`の`readTextWithin`で大きさを見てから`URLSearchParams`で読む。128KBにするのは、答えの上限の1万文字が、日本語だと約90KBの文字列になるためである
- ブラウザは、`<textarea>`の改行を`\r\n`で送る。`readForm`で`\n`に直す。直さないと、相手に送る答えと定義の中の文に`\r`が混ざり、文字数の上限の数え方もずれる
- `readForm`は、フォームの`content-type`でないときと、同じ名前が2回あるときに400を返す。`a`と`%61`も同じ名前と見る。どちらの値を使うかで、画面と送る答えが食い違わないためである。本文が無いときは空のフォームとして読む
- `seeOther`は、`/`で始まらない住所、`//`か`/\`で始まる住所、空白と制御文字を含む住所を断る。URLの解析はタブと改行を捨て、`\`を`/`と同じに扱うので、`/<タブ>/evil.example`が外へ移れるためである
- `src/server/screen/words.ts`は、3.3の状態の言葉を返す`executionWord`、`executionTone`、`runWord`、`runTone`、`errorWord`を持つ。`test/screen/helpers.ts`は、routeのファイルを組んで要求を送る`screenApp`と、`batch`と文の数を数える`countingExecutor`を持つ。B〜Fの試験はこれを使う
- `nav.ts`は画面の一覧を持ち、行ごとに`ready`を持つ。Aは全部の行をfalseで置き、担当が自分の行をtrueにする。trueの画面だけをナビに出す。途中の版を使う人に、開けないリンクを見せないためである。隣の行を2人が変えるので、後に入る人が直す
- AとPhase 5のDとE（#77、#78）は、`src/server/access.ts`と`test/access.test.ts`を触る。Aは`authorizePerson`だけを触る。`/mcp`の要求は、#78の決まりが先に受け、6.2には来ない
- Cと#75は、`src/server/hook-api.ts`の`testHook`のまわりを触る。Cは関数を1つ足すだけにし、`testHook`の引数は#75が決める
- `db/migrations/`はAだけが作る

### 13.2 完了条件

どの画面も、`bun run typecheck`、`bun test`、`bun run build`が通り、1280と390の幅で画像を撮って見る。390で横にはみ出さない。11.1の`batch`と文の上限を試験で見る。

| | 完了条件 |
| --- | --- |
| A | 6.2の5つの決まりの全部の組を試験で見る。`Sec-Fetch-Site`の4つの値、`Origin`だけ、どちらも無い、`Origin`が`null`、ポートだけ違う、`content-type`が違う、を含む。`/api/`の書き込みの判定が変わらない。サービストークンが新しい画面を開けない。`replay-compare.sh`がPASSし、いまの3画面の応答が1バイトも変わらない。`hooks-local.sh`がPASSし、手元のtickが動く。`sourceBoundaries`を渡した`exposeScope`の結果が変わらない。7.3の文字と`</textarea>`と`<script>`と`javascript:`のURLを入れた値が、HTMLとして働かない。付録AのA-3とA-4の文が、10万行で表を全部読まない。`void db generate`を流し直しても差分が出ない。下の「Aが本物のAccessで確かめること」の2つの結果をこの文書に書き、`form-action`と、idの住所の形を決めている。捨ての資源が残っていない |
| B | 4.3の表の全部の行を見る。2つの答えを同時に送ると、303が1つと409が1つで、409の画面に先の答えが出る。きっかけのEventが保持期間で消えた介入も開ける。答えを待つHookの無い質問で、その知らせが出る。`?done=`に、ほかの文字列と、まだ答えの無いidを入れても何も出ない |
| C | 画面の操作だけで、作る、確かめる、試す、有効にする、止める、直す、消す、ができる。7つの見本が`parseDefinition`を通る。誤りのある定義で、打った文字が残る。版が進んだ後の保存と有効化が409になり、打った定義が残る。`mcp:`の作り手の版で、印と値の差が出る。「確かめる」がD1に1行も書かず、外へ送らない |
| D | 3.2の2つの実行の画面と概要を、3.3の全部の状態で見る。`before`で、1,200件の実行を重なりも抜けも無く最後まで読む。やり直しが、承認の要るHookで承認待ちになる。tickが5分より前なら、概要に赤で出る |
| E | 出さない値に「外には出さない」の印が付き、値も見える。設定から外したSourceのEventが開け、全部の値が未信頼になる。`%`、`/`、`#`、`?`、日本語を含むidのResourceが開ける。9.2の断る4つを見る。同じ関連を2回足しても、行とEventが1つである。Adapterの入れ直しの後も、人の関連が残る |
| F | 秘密の値を入れた環境で`/settings`を開き、HTMLにどの値の一部も出ない。有効なHookが使う、設定に無い秘密の名前が「足りないもの」に出る。13.4の2本の台本がPASSし、判定を1か所変えた版でFAILになる。`/`の入口を足した版で、`replay-compare.sh`と`core-failure.sh`がPASSする。入口の文言、属性、数のどれかを変えた版と、`/`のほかの1文字を変えた版で、`replay-compare.sh`がFAILになる |

Aが本物のAccessで確かめること。手元では確かめられない2つを、Aの実装の中で見る。

1. 捨てのWorkerを、導入先と別の名前で出す。その前に、捨てのAccessのアプリを置く。導入先のWorker、D1、Accessのアプリには触らない
2. 承認の画面はBが作るので、まだ無い。6.4のheaderと、同じ住所へPOSTするフォームを持つ、確かめ用のrouteを捨ての版にだけ足す。PRには入れない
3. ログインが切れた後の承認を見る。画面を開いてから、Accessのcookieを消し、ボタンを押す。ログインの提供元を選ぶ画面が出る設定と、提供元へ直接移る設定の両方で見る。記録するのは、応答の番号、移る先、ブラウザのCSPの誤り、ログインした後に開く画面である
4. idの住所を見る。`/`、`#`、`%`を含むidを`encodeURIComponent`で書いた住所をGETとPOSTで開き、`c.req.param("id")`が元の文字と同じかを見る。同じときに、`Sec-Fetch-Site`と`Origin`が変わらずに届くかも見る
5. 終わったら、捨てのWorkerとAccessのアプリを両方消す。D1を作ったなら、それも消す。一覧を読み直して、残っていないことを確かめる

結果で決めること。

| 結果 | 決めること |
| --- | --- |
| ログインへ移るのが`form-action`で止まる | `form-action`をCSPから外す。6.4の表も直す |
| idが元の文字で届かない | `/resources/:id`を`/resources/one?id=<id>`に替える。`pathTo.resource`と3.1を直す。Eはその形で作る |
| `Sec-Fetch-Site`が届かない | `Origin`の一致だけで動くかを見る。それも届かなければ、6.2を作り直すので、Bを始める前に止めて相談する |

Aが確かめた結果（付録BのB-8）と、決めたこと。

| 問い | 結果 | 決めたこと |
| --- | --- | --- |
| ログインが切れた後のPOST | ワンタイムPINだけのAccessで、提供元を選ぶ画面の設定と直接移る設定、アプリのcookieだけが切れたときとチームのログインも切れたときの4通りを見た。`form-action`に`'self'`とチームのドメインを入れた形では、4通りとも止まらずに移った。`'self'`だけでは止まった。外の提供元へ直接移る列は、本物では見ていない。許した住所から許していない住所へ2段で302する列をまねると、2段目で止まった | `form-action`を外す。外の提供元へ直接移る設定は、公開する道具では多い。そこで承認のボタンを押しても何も起きずに止まると、人は答えたつもりで、答えが残らない |
| idの住所 | 12種のidで、GETとPOSTの24回とも、Workerが受けた生のURLも`c.req.param("id")`も元のままだった | `/resources/:id`のままにする |
| `Sec-Fetch-Site`と`Origin` | 両方とも、ブラウザが送った値のままWorkerに届いた。別のoriginのページのフォームのPOSTも、Accessを通ってWorkerまで届いた | 6.2のまま。Accessだけでは、ほかのサイトのフォームを止められない |

### 13.3 マージの順

1. #74と#53
2. A
3. B、C、D。互いに同じファイルを触らないので、順番は問わない
4. #77の後に、E
5. F。設定の画面は先に入れてよい。台本は最後に、全部を通してから入れる。`/`の入口は、Fの最後のコミットで足す。そこまでに`/inbox`から先の画面がそろっているので、開けないリンクや作りかけの画面に人を送らない

`nav.ts`の行と`SKILL.md`のほかに、BからFが同じファイルを触る所は無い。画面を1つずつ入れても、途中の版は動く。

### 13.4 受け入れの台本

2本を`.claude/skills/verify-observation/scripts/`に足す。どちらも`lib.sh`の立て方と、#64の`drive-lib.ts`、`check-lib.ts`を使い、作業ツリーの`.env`と`.void`に触らない。

`screens-local.sh`。画面だけで操作する。JSが無いので、フォームはHTTPで開いて、書いてある`action`と`name`のとおりに送る。ブラウザでないので、`Sec-Fetch-Site: same-origin`と`Origin`を台本が自分で付ける。付けないPOSTは403になる。判定は、`data-testid`と`data-`の値、D1の行、偽の宛先が受けた要求で行う。文言では判定しない。

| 場面 | 判定 |
| --- | --- |
| `make` | `/hooks/new`で見本を選び、確かめ、作り、有効にする。Eventを送り、tickを動かすと、偽の宛先が1回受ける。`/executions/:id`に送った要求と201が出る |
| `fail` | 偽の宛先が401を3回返すと、Hookが止まる。`/overview`と`/hooks/:id`に理由が出る。直した後に有効にし、失敗した実行をやり直すと送られる |
| `approve` | 承認待ちを`/inbox/:id`で承認すると、見せた要求と同じものが1回送られる。断ると0回。同時に送ると303と409が1つずつ |
| `question` | 偽の相手の質問に画面で答えると、`/messages`へ答えの文が送られ、相手の仕事が終わりまで進む |
| `forge` | 別のサイトの`Sec-Fetch-Site`、別の`Origin`、どちらも無いPOSTが403で、D1の全部の表が変わらない |
| `token` | 偽のAccessに向けて立て直す。人のJWTでは画面が開き、承認した人のメールが介入に残る。読むトークンとHookのトークンは、画面のGETもPOSTも403。読むトークンでHookを作れず、どのトークンでも介入に答えられず、関連も書けない。`/mcp`は、`/mcp`のアプリのJWTだけで開く。そのJWTでは画面も`/api/`も403。提案の権限の無い呼び手は、Hookを作れない |
| `hostile` | `<script>`、`</textarea>`、向きを変える文字、`javascript:`のURLを入れたEventとResourceで、どの画面のHTMLにも要素と実行できるURLが増えない |
| `relate` | 関連を足し、外す。Eventが1つずつ増える。足したEventでHookが1回だけ送る |
| `ai` | 偽のAIの答えで、AIの判定が動いている、待っている、止まった、上限に達した、の4つを作る。`/settings`にその状態が、`/overview`に動いていないときだけその状態が出る。判定を使うHookがあるのに設定に`ai`が無いと、`/settings`の足りないものに出る。AIの答えで送った実行、送らなかった実行、答えを待つ実行、上限で聞かなかった実行の`/executions/:id`に、判定の節と答えが出る。送らなかった実行の理由には命令の文を混ぜ、箱の中に字のまま出るのを見る |
| `phone` | 390の幅の本物のブラウザで、`/`の`[data-testid="inbox-entry"]`を押して`/inbox`へ移り、1件を開いて承認する。新しい画面のボタンが画面の中にあり、横にはみ出さない |

`token`の場面の偽のAccessは、台本が作った鍵でJWTを署名し、公開鍵を`/cdn-cgi/access/certs`で返す小さいサーバーである。`.env`の`CF_ACCESS_TEAM_DOMAIN`と`CF_ACCESS_AUD`をそこへ向け、`DEV_NO_AUTH`を書かない。Workerの確かめは本物と同じ道を通る。いまの台本は`DEV_NO_AUTH`で確かめを飛ばすので、トークンの権限を通しで見るのはこれが初めてである。この形で動くことを確かめた（付録BのB-5）。

`acceptance-local.sh`。受け入れ条件の10個を1本で通す。いまある台本を順に呼び、条件ごとに`PASS`か`FAIL`を1行で出し、証拠のdirを並べる。1つでも落ちたら、終了コードを1にする。途中で落ちても、残りの条件を最後まで判定する。

| 受け入れ条件 | 使う台本と場面 |
| --- | --- |
| 既存のGitHub観測機能がそのまま動作する | `replay-compare.sh`（Phase 1の前の版と比べる。`/`の入口の1要素だけを外す）、`local.sh` |
| yonabeラベルによる起動が汎用Hookとして動作する | `executions-local.sh`（#64）の、ラベルの場面 |
| 任意の外部イベントをAPIから登録できる | `hooks-local.sh`の`chain`（`POST /api/events`と、断る要求） |
| Webhook以外にPolling・Cronで観測できる | `hooks-local.sh`の`watch`と`schedule`、#54の台本 |
| 再デプロイせずにHookを追加・変更できる | `screens-local.sh`の`make`。サーバーのpidが始めと終わりで同じ |
| Yonabe以外の任意のHTTP APIをActionとして呼び出せる | `hooks-local.sh`の`basic` |
| 実行結果を新たなEventとして受信できる | `executions-local.sh`の、結果のEventの場面 |
| 複数のHookを連鎖させられる | `executions-local.sh`の、連鎖の場面と、`hooks-local.sh`の`chain` |
| 人間の介入要求と実行状態をAPIから取得できる | `executions-local.sh`の、介入の場面 |
| 重複イベント・無限ループ・権限外実行を防止できる | `hooks-local.sh`の`overlap`（重なったtickと再送）、`chain`（深さ5で止まる）、`approval`（承認の無い送信）、`screens-local.sh`の`forge`と`token` |

- 条件ごとに、どの証拠のファイルで判定したかを`acceptance.txt`に書く
- `replay-compare.sh`は、`/`の入口の1要素だけを外してから比べる。外すものは、`replay-mask.ts`に`ADDED_HTML`の名前で、住所（`/`）、`data-testid`（`inbox-entry`）、要素の全文を書く。`SKILL.md`の伏せる値の節にも、同じ1行を足す
- 外すのは、`/`の応答に、書いてある全文と同じ要素がちょうど1つあるときだけである。文言か属性が違う、2つある、別の住所にある、のときは外さないので、違いとして出る。ほかのバイトは、今までどおり全部比べる
- 外した数は、比べるファイル（`old/`と`new/`の下）に書かない。足す前の版では0、足した版では1になり、それだけでFAILになるためである。証拠のdirの直下の`added-html.txt`に、版ごとの数を書く
- 入口が無くなっても、`replay-compare.sh`はPASSする。入口があることは、`screens-local.sh`の`phone`が見る
- `local.sh`は作業ツリーの`.env`と`.void`を使うので、先に1本だけ流す。残りは互いに別の場所で動くので、2本ずつ同時に流す
- 通ったら、`docs/requirements.md`の14章の`0 / 10`を実際の数に書き換え、通った条件に印を付け、流した日と版のコミットを1行足す。通らなかった条件は印を付けず、理由を書く

### 13.5 #28の完了条件との対応

| #28の完了条件 | 確かめる所 |
| --- | --- |
| 設計がmainに入る | この文書 |
| 画面だけで、Hookを作り、試し、動かし、止め、失敗を見て、やり直せる | `screens-local.sh`の`make`と`fail` |
| 画面だけで、質問と承認に答えられ、その答えで仕事が続く | `screens-local.sh`の`approve`と`question` |
| 受け入れ条件の10個を1本の台本で通し、結果を要件定義の14章に書く | `acceptance-local.sh`、F |

## 14. 要件との対応

| 要件 | Phase 6で作るもの | 章 |
| --- | --- | --- |
| REQ-02のManual | 人が関連を書く道 | 9 |
| REQ-25 | Source、Hook、宛先の管理画面。Sourceと宛先は読むだけで、変えるのは設定ファイルである | 3、8、10 |
| REQ-26 | 試す、履歴、エラー、止める、やり直す | 3.2、8.4 |
| 11章の管理画面 | Overview、Sources、Hooks、Resources、Events、Executions、Settings。Sourcesは`/settings`の節にした | 3 |
| 12章の権限 | 承認は人だけ。画面はAPIと同じ関数を通る | 6 |
| 12章の監査性 | Event、実行、介入、書いたEventを、互いのリンクでたどれる | 3.2 |
| 14章 | 10個の条件を1本で通す台本 | 13.4 |

## 15. 決めた点と、導入する人が決める点

### 15.1 仮に決めた点

| 点 | 仮の答え | 理由 |
| --- | --- | --- |
| `/`を開いたときの画面 | いまのまま、issueとPRの一覧 | `/`をブックマークしている人の画面を変えない |
| 承認の前の確認の画面 | 置かない | 4.3 |
| Hookを作るときに有効にする道 | 置かない | 8.3 |
| 1画面の件数 | 50件 | APIの既定と同じ |
| 外から来た値を切る長さ | 600文字 | 390の幅で、1つの値が1画面を超えない長さ |
| 画面の言葉 | 日本語だけ | いまの3画面と同じ |

### 15.2 決めた点

| 点 | 答え |
| --- | --- |
| いまの3画面から新しい画面への入口 | `/`のナビの最後に「自分の番」を1つ足す。`/item`と`/stats`には足さない。足すのはFの最後のコミットである（2章、13.3） |
| クライアントのJS | 使わない。CSPでscriptを全部止める |
| ライブラリ | 足さない。`hono/secure-headers`は、いまの依存の中にある |
| CSRFの守り | `Sec-Fetch-Site`と`Origin`。トークンは使わない |
| Sourcesの画面 | `/settings`の節にする |
| 設定を画面から変えること | できない |
| AIが見つけた関連 | 人が押して書く。AIは書けない |
| 13章の6つの仕事 | 6つのissueに分ける |

### 15.3 導入する人が決める点

| 点 | 仮の答え | 選ぶための材料 |
| --- | --- | --- |
| 人の番をどこへ知らせるか | 知らせない。8.2の`notify`の見本でHookを作ると、知らせる | 題とリンクだけを送る形にする。質問の文を入れると、相手の文がその宛先に残る |
| Accessのログインの長さ | Accessの設定のまま | 短いと、通知から開くたびにログインの画面が挟まる。長いと、端末を失くしたときに開かれている時間が長い |

お金に当たる点。

| 点 | 仮の答え | 選ぶための材料 |
| --- | --- | --- |
| 画面からAIの判定を試せるようにするか | 設定の`ai`と鍵がある導入でだけ、チェックを出す | Phase 5の`testCallsPerDay`（仮の値は1日20回）と1日の額の上限に数える。上限を超えて使うことは無い |
| D1のプラン | 無料プランで足りる見積もりである | 11.1。索引を足すときだけ、いまある実行の数を先に数える（11.2） |

規約に当たる点は無い。画面は外部のサービスを新しく呼ばず、Sourceの値を人のブラウザのほかへ送らない。

### 15.4 確かめていないこと

- 外のIdP（Googleなど）へ直接移るAccessの設定で、ログインが切れた後のPOSTがどう動くか。IdPを足すと導入先のほかのアプリのログインの画面も変わるので、ワンタイムPINだけで見た（付録BのB-8）。`form-action`を外したので、CSPでは止まらない
- `Sec-Fetch-Site`と`Origin`が届くこと、idの住所が元のまま届くことは、導入先と同じゾーンの捨てのホスト名で見た（付録BのB-8）。ほかのゾーンの設定（URLの正規化を変えたゾーンなど）では見ていない
- ChromeのほかのブラウザでのPOSTのheader、戻ったときの入力の残り方、読み直したときの値
- iOSのSafariで、キーボードを出したときに、貼り付いたボタンがどこに出るか。390の幅のChromeだけで見た
- 画面を作るCPU時間が、無料プランの1回10ミリ秒に収まるか。64KBの要求や大きい`payload`を出す画面でとくに分からない。Aの後に、導入先のWorkersの記録で見る
- 本物のD1で読む行の数。11.1は計画と件数からの見積もりで、`meta.rows_read`は見ていない
- `/hooks/new`が`/hooks/:id`より先に選ばれることは、同じ形の捨てのrouteで確かめた。実物のrouteでは、開発サーバーでだけ見た（#88）。ビルドした形では見ていない
- #53、#74、#75、#77の関数の名前と形。設計の文書に合わせた。違っていたら、実装のほうに合わせる
- #64と#54の台本の場面の名前。13.4の表は、場面の中身で書いた

## 付録A SQL

`?1`などは、上から順に渡す値である。

### A-1 ナビの数

```sql
SELECT count(*) AS n FROM (
  SELECT 1 FROM interventions i JOIN executions e ON e.id = i.execution_id
  WHERE i.status = 'pending' AND i.expires_at > ?1 AND (i.kind <> 'approval' OR e.status = 'waiting')
  LIMIT 51
)
```

`i.status = 'pending'`は、`interventions_pending_idx`の`WHERE`と同じ式にする。コードでは定数の`PENDING`をつなぐ。

### A-2 AIが作って止まっているHook

```sql
SELECT h.id, v.version, json_extract(v.definition, '$.name') AS name, v.created_by, v.created_at
FROM hooks h JOIN hook_versions v ON v.hook_id = h.id AND v.version = h.version
WHERE h.enabled = 0 AND v.created_by LIKE 'mcp:%' AND v.created_at >= h.active_since
ORDER BY v.created_at DESC LIMIT 20
```

`active_since`は、作ったときと有効にしたときに書かれる。いまの版がそれより後に作られていれば、その版を人が動かしたことは無い。作ったときの2つの時刻は同じ値なので、`>=`にする。

### A-3 実行の続き

```sql
-- Hookで絞らない
SELECT <列> FROM executions
WHERE rowid < (SELECT rowid FROM executions WHERE id = ?1)
  AND rowid >= (SELECT rowid FROM executions WHERE id = ?1) - ?2
  AND status = ?3
ORDER BY rowid DESC LIMIT ?4

-- Hookで絞る
SELECT <列> FROM executions WHERE rowid IN (
  SELECT rowid FROM executions
  WHERE hook_id = ?2 AND (created_at, rowid) < (SELECT created_at, rowid FROM executions WHERE id = ?1)
  ORDER BY created_at DESC, rowid DESC LIMIT ?3
)
ORDER BY created_at DESC, rowid DESC LIMIT ?4
```

いまの1ページ目は`created_at`、`rowid`の順に並ぶ。Hookで絞らない文は`rowid`の順に読むので、ページの境目で順が変わらないよう、Dは1ページ目も`rowid`の順にそろえる。`created_at`は作った時刻で、`rowid`と同じ向きに増える。

### A-4 因果をたどる

```sql
SELECT id, executions.hook_id, status, approval, due_at, expires_at, error_code, executions.created_at, json_extract(v.definition, '$.name') AS name
FROM executions LEFT JOIN hook_versions v ON v.hook_id = executions.hook_id AND v.version = hook_version WHERE event_id = ?1 ORDER BY executions.rowid LIMIT 51;
SELECT id, source, type, received_at FROM observation_events WHERE cause_execution_id = ?1 ORDER BY id LIMIT 20;
SELECT id, kind, status FROM interventions WHERE id IN (?1 || ':approval', ?1 || ':review', ?1 || ':question');
```

### A-5 関連を足す、外す

1つの`batch`で、Eventを先に書く。Eventの文は、関連がまだ無いとき（外すときは、あるとき）だけ1行を書く。

```sql
-- 足す。?1 from、?2 to、?3 type、?4 乱数の入った dedup_key、?5 人、?6 now、?7 after の JSON
INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth)
SELECT 'manual', 'manual.relation.added', ?4, ?1, ?5, ?6, ?6, NULL, ?7, NULL, NULL, 0
WHERE EXISTS (SELECT 1 FROM resources WHERE id = ?1) AND EXISTS (SELECT 1 FROM resources WHERE id = ?2)
  AND NOT EXISTS (SELECT 1 FROM resource_relations WHERE from_id = ?1 AND origin = 'manual.person' AND to_id = ?2 AND type = ?3);
INSERT INTO resource_relations (from_id, origin, to_id, type)
SELECT ?1, 'manual.person', ?2, ?3
WHERE EXISTS (SELECT 1 FROM resources WHERE id = ?1) AND EXISTS (SELECT 1 FROM resources WHERE id = ?2)
ON CONFLICT DO NOTHING;
```

外すときは、2つの文の条件を「あるとき」に変え、2つ目を`DELETE`にする。上限の50件は、書く前に同じ`from_id`と`origin`の行を51件まで数えて見る。2つの画面から同時に足すと50件を少し超えるが、害は無い。

### A-6 画面の数と一覧

```sql
-- Hookごとの件数。NOT INDEXED の理由は11.3
SELECT hook_id, count(*) AS runs, sum(status = 'failed') AS failed, sum(status IN ('waiting', 'pending', 'sending')) AS active
FROM executions NOT INDEXED WHERE rowid > (SELECT max(rowid) FROM executions) - 1000 GROUP BY hook_id;
-- 最近のEventの種類
SELECT source, type, count(*) AS n FROM observation_events NOT INDEXED
WHERE id > (SELECT max(id) FROM observation_events) - 1000 GROUP BY source, type ORDER BY n DESC LIMIT 100;
-- 概要
SELECT status, status = 'waiting' AND approval IS 'pending' AS asking, status = 'waiting' AND due_at = expires_at AND approval IS NULL AS judging,
  status = 'pending' AND due_at = expires_at AS held, status = 'pending' AND error_code IS 'template' AND due_at <> expires_at AS unbuilt, count(*) AS n
FROM executions WHERE rowid > (SELECT max(rowid) FROM executions) - 1000 GROUP BY status, asking, judging, held, unbuilt;
SELECT id, hook_id, error_code, response_status, created_at FROM executions
WHERE rowid > (SELECT max(rowid) FROM executions) - 1000 AND status IN ('failed', 'expired') ORDER BY created_at DESC, rowid DESC LIMIT 10;
```

## 付録B 手元で確かめた結果

捨ての試作と画像は、本体のcheckoutの`artifacts/28/`に置いた。repoには入れない。

| | 確かめたこと | 方法 | 結果 |
| --- | --- | --- | --- |
| B-1 | 付録Aの文が表を全部読まないか | bun:sqliteに、いまのマイグレーションと11.2の索引を当て、実行10万行、Event 10万行、介入1万行、Resource 5万行、関連3万行、Hook 200個を入れて`EXPLAIN QUERY PLAN`を見た | `executions`、`observation_events`、`interventions`、`resources`、`resource_relations`を全部読む文は無かった。`SCAN`になるのは`hooks`と`jobs`だけで、どちらも小さい表である。`GROUP BY hook_id`の文は、`NOT INDEXED`が無いと`executions_hook_idx`を全部読んで4.67から6.96ミリ秒、付けると0.35ミリ秒だった。A-4の1つ目と2つ目は、索引が無いと2.94と4.41ミリ秒で表を全部読み、足すと0.05と0.01ミリ秒になった。時間は1回ずつ測った値である |
| B-2 | 住所とheader | 捨てのrouteを`routes/(screen)/`に置き、開発サーバーとビルドした形で`curl`を送った | `github:example/app#12`、`h_0123:123:approval`、`%`と日本語を含むid、`a%2Fb`という文字のidが、どれも元の文字で届いた。同じ段に置いた`new.tsx`が`[id].tsx`より先に選ばれた。`_middleware.ts`の付けたCSPと`X-Frame-Options`が、開発サーバーと`vite preview`の両方で返った。要求ごとに`nonce`が変わった |
| B-3 | 送り主の確かめ、枠、戻る動き | Chrome 159で、2つのポートに置いた画面とページを操作した | 同じ画面のフォームは`Sec-Fetch-Site: same-origin`と自分の`Origin`を送った。別のサイトのフォームは`cross-site`と相手の`Origin`を送った。送った後の画面を読み直しても`same-origin`だった。`frame-ancestors`のある画面は別のサイトの枠で開かず、無い画面は開いた。`form-action 'self'`のとき、別のoriginへ302するPOSTは移らずに元の画面に残り、そのoriginを足すと移った。戻ると、`no-cache`でも`no-store`でも、打った文字が残っていた |
| B-4 | 見た目 | いまの`css`に規則を足したHTMLを書き、自分の番の一覧、1件（承認、質問、敵対的な本文）、Hookの1件（人、AI）、Hookを作る、実行の一覧を、1280と390の幅で撮った。4つの画面（自分の番の一覧、承認の1件、Hookの1件、実行の一覧）は両方の幅で見た。ほかは片方の幅で見た。いまの`/`を1280、`/item`を390で見て比べた。横のはみ出しは、全部の画像を撮るときに`scrollWidth`で測った | 同じ字、同じ表、同じ余白で、同じアプリに見えた。390で横にはみ出す画面は無かった（いまの`/`と`/item`は、表がはみ出す）。最初の版は、承認の1件で送るものが最初の1画面に入らなかったので、Hookなどの情報を送るものの下へ移した。ナビが2段になったので、1段で横に送る形にした。題はHookの名前とResourceの題をつないだ1行だったが、外から来た文との境が読めないので2行に分けた。重ねた記号は箱の外に出なかった |
| B-5 | 偽のAccessで、人とトークンの権限を通しで見られるか | 捨ての写しで、`.env`の`CF_ACCESS_TEAM_DOMAIN`を手元の小さいサーバーに向け、`DEV_NO_AUTH`を外して開発サーバーを立てた。自分の鍵で署名したJWTを`cf-access-jwt-assertion`に付けて`curl`で送った | JWTの無い要求は403だった。人は`GET /api/hooks`と捨ての画面が200だった。読むトークンは`GET /api/hooks`が200、`POST /api/hooks`が403だった。Hookのトークンは`POST /api/hooks`が400（中身の検査まで届いた）、`POST /api/interventions/:id/respond`と画面のGETが403だった |
| B-6 | 6.2の決まりと、`/__void/`、`no-referrer` | 捨ての写しの`authorizePerson`に6.2の5つの決まりを入れ、`curl`とChromeで送った | `same-origin`と、`Sec-Fetch-Site`の無い自分の`Origin`は200。`same-site`、`cross-site`、`none`、ポートの違う`Origin`、`null`、どちらも無い、JSONは403だった。`/__void/`を外さないと`POST /__void/scheduled`が403になり、外すと200になった。`no-referrer`の画面のフォームは、`Origin: null`と`Sec-Fetch-Site: same-origin`を送った |
| B-7 | `/`の入口を外すと、足す前の版と同じになるか | いまの`/`のナビと同じ形のHTMLを`hono/jsx`で作り、`replay-mask.ts`の`maskHtml`を通した後に、決めた全文の要素を外して比べた。`/`の画像に入口を足し、1280と390の幅で見た | 決めた形の1つを外すと、足す前と1バイトも違わなかった。文言が違う、属性が1つ多い、2つある、ほかの所も1か所変わった、の4つは、どれも違いとして残った。ナビは390の幅でも1段に収まった。本物の`/`の応答と`replay-compare.sh`では、まだ試していない |
| B-8 | 本物のCloudflareとAccessの裏で、ログインが切れた後のPOST、idの住所、送り主のheader（13.2） | 導入先と同じゾーンの捨てのホスト名に小さいWorkerを置き、捨てのAccessのアプリ（ワンタイムPINだけ）の裏で、Chrome 159から操作した。Workerは、6.4のheaderを付けた画面と、同じ住所へPOSTするフォームと、受けた値を返すrouteだけを持つ。observationのWorkerは上げていない。ログインが切れた状態は、cookieを消して作った。終わった後に、Worker、DNSの行、Accessのアプリとポリシーを消し、一覧で残りが無いことを見た | idは12種を`encodeURIComponent`で書き、GETとPOSTで開いた。`github:example/app#12`、`a%b`、`a/b`、`a?b`、日本語、`a%2Fb`という文字、URL、`a//b`、`a/../b`、`\`、空白と`+&=`を含むものである。24回とも、Workerが受けた生のURLは送った住所と同じで、`c.req.param("id")`は元の文字と同じだった。ログインの往復の後に開く住所も、10種で元のままだった。同じ画面のフォームのPOSTは、`Sec-Fetch-Site: same-origin`と自分の`Origin`のまま届いた。別のoriginのページのフォームのPOSTも、Accessのcookieが付いたままAccessを通り、`cross-site`と相手の`Origin`のままWorkerに届いた。ログインが切れた後のPOSTには、Workerより前でAccessが302を返し、チームのドメインへ移った。アプリのcookieだけが切れたときは、302が3回続いて元の住所がGETで開き、チームのログインも切れたときはPINの画面が開いた。どちらも、ログインの提供元を選ぶ画面を出す設定と、提供元へ直接移る設定で同じだった。`form-action`が`'self'`だけのときは2つとも止まり、元の画面に残った。`'self'`とチームのドメインのときは止まらなかった。外の提供元へ直接移る列は、IdPを足すと導入先のほかのアプリのログインの画面も変わるので、本物では見ていない。許した住所から許していない住所へ2段で302する列をまねて作ると、Chromeは2段目で止めた。ログインから戻ったGETの`Sec-Fetch-Site`は`cross-site`だった。各場面は1回ずつ行った |
