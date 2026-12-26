---
name: verify-observation
description: observation（GitHub App の webhook を D1 に積み、一覧、履歴、統計、JSON の API で見る Void アプリ）の動きを、手元の開発サーバーで使う人と同じ経路で確かめる台本。webhook の受け口、署名の確認、D1 への追記、画面、/api/links、/api/items、action ラベル、設定の読み方を変えたときに使う。Hook（発火、送信、やり直し、停止、承認、クールダウン、Cron、/api/hooks、/api/interventions、/api/events、watch）を変えたときは hooks-local.sh を流す。仕事の結果の読み取り（track）、人の答え、action.hook、README の JSON の例を変えたときは executions-local.sh を流す。`/inbox`、`/hooks`、`/executions`、`/overview`、`/settings` の画面、画面からの POST の断り方、トークンの権限を変えたときは screens-local.sh を流す。受け入れ条件の10個は acceptance-local.sh で判定する。AI の判定（意味の条件、judgments、ai_calls、上限、/api/ai、test の judge）を変えたときは ai-local.sh を流す。受け口を作り替えたときは、replay-compare.sh で前の版と応答と既存の表を1バイトずつ比べる。Cloudflare のアカウントも GitHub App も要らない。
---

# verify-observation

observation を手元で動かして、証拠を `artifacts/verify-observation/<UTC時刻>-<台本の名前>-<6文字>/` に残す。6文字は dir を作るときに乱数で決めるので、同じ秒に始めた台本とも重ならない。`artifacts/` は本体の checkout にあり、gitignore してある。worktree から走らせても証拠は本体に残る。

要るものは `bun`、`python3`、`agent-browser`（画面を開くのは local.sh と、screens-local.sh の `phone`）。Cloudflare と GitHub にはつながない。

| 台本 | 設定 | 確かめること |
| --- | --- | --- |
| `scripts/local.sh` | `observation.config.example.json` | 署名、追記、一覧、履歴、links、改名した repo、items、統計 |
| `scripts/action-local.sh` | 同じ。`ACTION_URL` だけ偽の action に向ける。`--label <名前>` を渡すと、`action.label` だけを変えた写しを使う | action に PR を頼むラベルの条件、やり直し、記録、画面。設定したラベル名（`action.label`） |
| `scripts/minimal-local.sh` | `name` と `allowedAccounts` だけ | 省ける機能の設定が無いときに、何もしないか断ること |
| `scripts/hooks-local.sh` | 台本が作る設定。`HOOK_TARGETS` と `ACTION_URL` は偽の宛先に向ける | Event から要求を1回だけ送ること、やり直し、停止、途中で落ちた後の続き、待ちと時刻、承認とクールダウン、`/api/hooks` と `/api/interventions` と `/api/events`、watch、Hook の要求がいまの action の経路の要求と同じこと |
| `scripts/executions-local.sh` | 台本が作る設定。`HOOK_TARGETS`、`ACTION_URL`、`CF_ACCESS_TEAM_DOMAIN` は偽の相手に向ける | 実行の状態と結果の Event、Hook の連鎖、人とトークンの答え、action ラベルを Hook に移す手順と戻す手順、README の JSON の例 |
| `scripts/ai-local.sh` | 台本が作る設定。`ai.baseUrl` を偽の AI（repo の `scripts/fake-ai.ts`）に向け、`HOOK_TARGETS` は偽の宛先に向ける。`--real` は本物の AI | AI の判定で発火する組としない組と理由、命令の混入、`/test` と MCP の `test_hook` の `judge`、やり直し、429、上限、重ねた tick、鍵の誤り。`--break` で判定を壊した版が FAIL になること |
| `scripts/sources-local.sh` | 台本が作る設定。`.env` の `DEV_SOURCE_ORIGIN` で Poller の要求を偽の Google と freee に向ける | Gmail、Calendar、議事録、freee、Slack の初めて、変化、変化なし、429、認証の失効と入れ直し、取りこぼしを埋める道。場面と手順は [features/sources.md](features/sources.md)。作業ツリーの `.env` と `.void` に触らない |
| `scripts/screens-local.sh` | 台本が作る設定。`HOOK_TARGETS`、`ACTION_URL`、`CF_ACCESS_TEAM_DOMAIN`、`AI_SETTINGS` の `baseUrl` は偽の相手に向ける | 画面のフォームだけで、Hook を作る、直す、止める、承認する、答える、やり直す、関連を足して外す。AI の判定の状態の表示。ほかのサイトからの POST とトークンを断る。敵対的な値の表示。390 の幅 |
| `scripts/acceptance-local.sh` | 流す台本ごとの設定 | 受け入れ条件の10個（`docs/requirements.md` の14章）。上の台本を流し、条件ごとに PASS か FAIL を1行で出す |
| `scripts/replay-compare.sh` | 台本が作る設定。`YONABE_URL` は版ごとの偽の action に向ける | 前の版と新しい版に同じ webhook の列を送り、応答、画面、API、既存の6表が1バイトも違わないこと |
| `scripts/core-compare.sh` | replay-compare.sh と同じ | replay-compare.sh が残した新しい版の D1 で、Core の表が既存の表と合い、写す台本を流し直しても changes が0になること |
| `scripts/core-failure.sh` | replay-compare.sh と同じ | Core の書き込みが毎回失敗しても、応答、画面、API、既存の6表、action への要求が元の版と同じこと |

どの台本も環境変数 `OBSERVATION_CONFIG` で設定ファイルを渡すので、自分の `observation.config.json` があっても結果は変わらない。

## 同時に流すとき

- local.sh、action-local.sh、minimal-local.sh は作業ツリーの `.env` と手元の D1（`.void`）を使うので、同じ作業ツリーでは1本ずつ順に流す。走っている間は git の作業ツリーの dir（`git rev-parse --absolute-git-dir`）に `verify-observation.lock` を置き、同じ作業ツリーで2本目を流すと「別の台本が走っている」で止まる
- 別の作業ツリーで流している台本とは同時に流せる。`.env` と `.void` は作業ツリーごとにあり、証拠の dir は乱数の6文字で分かれる
- hooks-local.sh、executions-local.sh、screens-local.sh、ai-local.sh、replay-compare.sh、core-compare.sh、core-failure.sh は作業ツリーの `.env` と `.void` に触らないので、同じ作業ツリーのほかの台本とも同時に流せる
- acceptance-local.sh は中で local.sh を流すので、local.sh と同じく同じ作業ツリーでは1本ずつ流す
- サーバーは `scripts/lib.sh` の `launch` と `await_server` で立てる。範囲の中の LISTEN の無いポートを、毎回乱数で決めた所から探して選ぶ。そのポートで LISTEN しているのが立てた pid だけになり、開発サーバーなら一覧が 200 を返すまで待つ。立たないか、ほかの pid も同じポートで LISTEN していれば、止めて0〜2秒待ち、別のポートで8回まで立て直す。立て直すたびに、ログに `== <名前> を port <N> で立てる` の行が増える
- 立て直しは、同じポートの取り合い（`Port <N> is already in use`）と、開発サーバーの inspector のポート（9229 から上で空いているもの）の取り合い（`EADDRINUSE`）で起きる。2026-12-17 に replay-compare.sh を同じ作業ツリーから4本同時に1回流した。探し始めを pid でずらしていた版では、取り合いに負けた2本がそろって次の番号へ進み、1つのサーバーで4回まで立て直した。乱数にした版では、どのサーバーも2回目までに立った
- webhook の delivery と repo の名前に入れる RUN は `<頭の文字><UNIX 秒>-<pid>` なので、同じ秒に始めた2本でも重ならない

## local.sh

```sh
.claude/skills/verify-observation/scripts/local.sh
```

- Launch: `bun install`、`bunx void db migrate`、`bunx vite --port <5320〜5340 の空き> --strictPort`。立てた pid だけがそのポートで LISTEN し、一覧が 200 を返したら使える
- `.env` の `DEV_NO_AUTH=1` で Access を飛ばす（hostname が localhost か 127.0.0.1 のときだけ効く）。`.env` が無ければ検証用に作り、終わりに消す。あれば `DEV_NO_AUTH=1` と `GITHUB_WEBHOOK_SECRET` が要る
- Drive: `scripts/send-webhook.ts` で署名なし、違う署名、正しい署名、同じ delivery の再送を送る。画面は `agent-browser` で開く
- 判定: 401、401、`"stored":true`、`duplicate delivery`。D1 の `events` に delivery の行がある。一覧に `tr[data-key="example/obs-local#<N>"]` があり、題の `<b>` が `&lt;b&gt;` にエスケープされている。履歴の `[data-testid=history]` に `issues.opened` がある
- links: `example/obs-links` に PR の opened（`Closes example/old-name#<N>` と文中の番号）、参照を消した edited、遅れて届いた古い opened を送る。`/api/links?issue=` が closes と mention を返し、edited の後と遅れた opened の後は `"prs":[]` になる。`?pr=` が issue を返す。`issue=abc` は 400
- 改名: `example/old-name` の名前で PR の opened（`Closes #<N>`）を送り、同じ番号の PR の edited を `example/new-name` の名前で2回送る（`Refs example/new-name#<N>` で closed、参照なし）。`/api/links` の issue と PR の repo が `example/new-name` で返り、旧名の opened の PR が新名の edited の状態と kind で1件だけ返る。`?pr=` は新旧どちらの名前でも同じ応答になる。参照を消すと `"prs":[]`。`/item?repo=example/new-name` の履歴に opened と edited が両方あり、一覧の行は1行
- items: `scripts/items-check.ts` が `example/obs-items-<RUN>` に issue の opened、unlabeled、遅れた古い labeled、transferred を送り、`/api/items` の label、assignee、state、repo の絞り込みと 400 を JSON で判定する。`links.bareRefRepos` に無い repo の PR の `Closes #1` が同じ repo の issue を指すことも見る。結果は `items.txt`
- 統計: `scripts/stats-fixtures.ts` で `example/obs-stats-<RUN>` に issue と PR の webhook を13件送り、`/stats?repo=` を agent-browser で開いて `scripts/stats-extract.js` で表を読み、`scripts/stats-check.ts` で期待値（日ごとの件数、中央値と p90、open の残り、repo と actor の行、bot の印）と突き合わせる。JST 0:00〜1:30 は確かめずに PASS の行に断り書きを付ける
- 手元の D1 に `example/obs-local` と `example/obs-stats-<RUN>` の行が増える。消さない

## action-local.sh

```sh
.claude/skills/verify-observation/scripts/action-local.sh [--label <名前>] [--names action|yonabe|mixed]
```

- 偽の action（`scripts/fake-action.ts`）を 5341〜5360 の空きに立て、立てた pid だけがそのポートで LISTEN するのを待ってから、開発サーバーの `.env` の `ACTION_URL` をそこへ向ける。`.env` があれば止まる
- 他人のラベル、別のラベル、大文字にしたラベル、閉じた issue、許可していないアカウント、再送、401・409・422・429・500・503・時間切れ・1回目だけ 502・付け直し・done の run を、署名つきの `issues.labeled` で送る
- `--label <名前>` を渡すと、例の設定の `action.label` だけをその名前にした写しを証拠の dir に作って使い、同じ場合をその名前のラベルで送る。`action` という名前のラベルも1件送り、`action_requests` の行、偽の action への POST、`/item` の表のどれも無いことを見る。使った名前は `label.txt` に残る
- `action.label` を変えた PR では、引数なしと `--label acme-bot` を1回ずつ流す
- `--names` は、設定の節、変数と secret、偽の action が返す run のブランチの接頭辞を、新旧のどちらの名前にするかを選ぶ。`action`（既定）は全部が新しい名前、`yonabe` は全部が前の名前、`mixed` は節と変数とブランチが新しい名前で secret だけ前の名前である。使った名前は `names.txt` に残る。判定は、run のブランチがその接頭辞で始まることと、そのブランチの PR が行に結ばれることも見る
- 名前の読み方（`src/server/action-env.ts`、`lib/settings.ts` の `action` と `yonabe`、run のブランチの接頭辞）を変えた PR では、引数なし、`--names yonabe`、`--names mixed` を1回ずつ流す
- 判定（`scripts/action-check.ts`）: webhook の応答が全部2秒未満、偽の action が受けた POST の回数、Idempotency-Key と本文と `accept-language: ja`、やり直しの間隔、D1 の `action_requests` の outcome・http_status・attempts・reason（日本語の文と code）、`/item` の `data-outcome` と `data-run-state` と PR のリンク
- 結果は `check.txt`、送った webhook は `webhook.txt`、偽の action が受けたものは `fake-action.jsonl`

## minimal-local.sh

```sh
.claude/skills/verify-observation/scripts/minimal-local.sh
```

- 必須の値だけの設定ファイルを証拠のディレクトリに作って使う。`.env` があれば止まる
- 判定: action ラベルの webhook を積んでも `action_requests` に行が無く、`/item` に action の表が出ない。`repo=` の無い `/api/links?issue=1` が 400、付ければ PR を返す。PR の本文の `Closes #1` だけを数え、番号だけの行と文の途中の `#N` は数えない。許可していないアカウントの webhook を積まない

## hooks-local.sh

```sh
.claude/skills/verify-observation/scripts/hooks-local.sh [--only <場面>[,<場面>…]] [版]
```

- 版の渡し方と写すファイルは replay-compare.sh と同じ。既定はこの台本のある作業ツリーで、まだコミットしていない変更も入る
- Launch: 版を一時ディレクトリに出し、空の D1 に `bunx void db migrate` を当て、偽の宛先（`scripts/fake-target.ts`）を2つと開発サーバーを立てる。ポートは 5460〜5519 の空きを使う。宛先の `dest` は Hook と watch が使い、`now` はいまの action の経路だけが使う
- Drive: `scripts/hooks-drive.ts` が、場面ごとに Hook を API で作り、署名つきの webhook を送り、`/__void/scheduled` で tick を呼ぶ。場面の終わりに、その場面の Hook を SQL で止める。起きたことを `facts.json` に書くだけで、良し悪しは決めない
- 待つ時間があるものは、`due_at`、`paused_until`、`next_run_at`、`next_at`、`lease_until` を SQL で進めてから tick を呼ぶ。実際に待つのは10秒の時間切れだけである
- 判定: `scripts/hooks-check.ts` が `facts.json` だけを読む。見るのは、偽の宛先が受けた要求、D1 の行、API の応答である。tick の段が失敗しても `/__void/scheduled` は 200 を返すので、開発サーバーのログに `tick <段>: ` の行が無いことも見る
- 自己試験: 判定が全部合った後、`hooks-check.ts --self-test` が `facts.json` の値を1つずつ変え、どの判定も外れることがあるのを見る。外れない判定が1つでもあれば FAIL にする

| 場面 | 確かめること |
| --- | --- |
| `basic` | 1つの Event で1回だけ送る。本文の形、header、秘密の値の伏せ方 |
| `api` | 作る、断る、`test`、版の食い違い、止めて戻す、`run`、`retry`、一覧、消す |
| `event-crash` | Event を書いた後、tick の前に落とす |
| `core-gap` | `events` に書き、Core に書く前に落とした形から、欠けた Event を埋めて送る |
| `in-flight` | 送っている途中で落とす。持ち時間の間と後 |
| `copied-first` | 写す SQL が、受け口の `record` より先に Event を書く |
| `overlap` | webhook 20件と tick 5本を同時に動かし、続けて webhook 3件の後に tick 3本を同時に動かすのを4回くり返す |
| `limited` | 429 と `Retry-After`、人が止めて戻したとき |
| `failing`、`late` | 502、転送、秘密の値の無い宛先、差し込む値の無い要求、10秒の時間切れ |
| `stop` | 401 が続いたときと1時間の上限で止まり、知らせの Hook が1回だけ送る。人が止めたときは知らせない |
| `old` | 古い Event を5,000件写す。24時間を過ぎた Event |
| `delay` | `delayMinutes` の待ちと、時刻が来たときの条件 |
| `approval` | 承認の要る宛先（`guarded`）へは、人が approve するまで送らない。承認した要求をそのまま1回だけ送る。2回目の答え、reject、答えの無いまま止めた実行の `retry` |
| `cooldown` | `policy.cooldownMinutes` の間に同じ issue で起きた2件目を、送らずに `skipped` にする |
| `schedule` | 時刻の Hook。過ぎた予定は1回にまとめる |
| `chain` | `POST /api/events` からの連鎖が深さ5で止まる。断る要求 |
| `path-secret` | `path` に書いた `{{secret.<名前>}}` が送る直前に入って1回届き、D1、API、画面には目印のまま残る。相手が返した URL の値は目印に戻す。`/` と `..` を含む値は送らずに `config` で失敗にする |
| `notify` | 既定の通知先（`HOOK_NOTIFY`、Discord の形）へ短い形で送る。同じ文の長い形と同じ method、path、本文、header になる。`action` を省いた文、資源の無い Event（時刻）の文、2,000 文字で切る文。API は書いた形を返し、`test` は直した要求を返す。断る定義と画面 |
| `watch` | 初めて、無変化、変化、元に戻る、読めない形 |
| `action-label` | 設計11.1の Hook の要求が、いまの経路の要求と同じ |
| `off` | `HOOK_TARGETS` と `WATCHES` を空にすると、tick が D1 を変えず、何も送らない。戻すと続きから送る。`HOOK_NOTIFY` を残しても、宛先が無いので `action` を省いた Hook を断る |

- `action-label` は、同じ webhook を受けた2つの経路の要求の method、path、header、本文のバイト列を比べる。違ってよい header は `host` と `x-observation-execution` だけで、`hooks-check.ts` の `ALLOWED` に名前で書いてある
- `event-crash`、`core-gap`、`in-flight` は、開発サーバーとその子のプロセスを SIGKILL で止め、同じ D1 で立て直す
- `core-gap` は、サーバーが止まっている間に `observation_events` の行を消し、受けた時刻を3分戻して作る。Worker の処理を2つの書き込みの間で止めてはいない
- `copied-first` は、record が書いた行を消して写す SQL で書き直し、`events` の行を消して同じ delivery を送り直して作る。2つを同時に走らせてはいない
- 1回にかかる時間は、手元の Mac で、単独なら37〜92秒、2本か3本を同時に流すと1本あたり41〜65秒だった（2026-12-17 に全部の場面を単独で4回、同時に11回流した値。bun install はキャッシュが効いた状態だった。ほかの作業も同時に走っていて、92秒は負荷平均が50を超えていたときの値である）
- `schedule` は、平日の 9:00 JST をまたいで流すと、本物の予定の時刻が来て外れることがある。流し直す

### 判定が落ちることの確かめ方

- 判定を足したら、実装を1か所壊した版で、その判定が FAIL になるのを見る。作業ツリーの写しを git の作業ツリーにし、写しの中を壊して、`hooks-local.sh --only <場面> <写しの dir>` を流す
- 実装が同じことを2か所で守っている所は、1か所を壊しても結果が変わらない。止まった Hook への `run` は、先に読む所と書く SQL の両方が断る

### 確かめないもの

- Access の JWT の検査、サービストークンの権限、答えた人のメール、`policy.approval` の Hook、`delayMinutes` の後の承認、2人が同時に答えたとき。executions-local.sh が見る。この台本は `DEV_NO_AUTH=1` で人として通すので、`respondedBy` がいつも null になる
- 承認の期限切れ。`test/core/` の試験が見る
- 同じ tick に入った2件と、時間を過ぎた後のクールダウン。`test/core/hooks/cooldown.test.ts` が見る
- Cloudflare の Cron が毎分動くこと。手元では tick を呼んだときだけ動く
- 読む行の数と実行計画。`test/core/hooks/` の計画の試験が見る
- 本物の宛先が `Idempotency-Key` を見て2回目を捨てること

## executions-local.sh

```sh
.claude/skills/verify-observation/scripts/executions-local.sh [--only <場面>[,<場面>…]] [--label <名前>] [版]
```

- `--label <名前>` を渡すと、台本が作る設定の `action.label`、送るラベル、README の Hook の条件の値を、その名前にする。判定は引数なしのときと同じ。`action.label` を変えた PR では、`--only move --label acme-bot` を1回流す

- #25 の受け入れ条件4つを、Hook の定義に README.ja.md の例をそのまま使って判定する。条件に当たる行には【受け入れ条件N】、設計の文に当たる行には【設計の6.3】のように付く
- 版の渡し方は hooks-local.sh と同じ。偽の相手と README は、この台本のある作業ツリーの物を使う
- Launch: 空の D1、偽の action（`scripts/fake-action.ts`）、偽の宛先（`scripts/fake-target.ts`）、偽の Cloudflare Access（`scripts/fake-access.ts`）、開発サーバーを立てる。ポートは 5520〜5579 の空きを使う。立てる前に `scripts/readme-check.ts` が、README の英日にある JSON の例を `parseSettings`、`parseDefinition`、`hookDeps` に通す
- Drive: `scripts/executions-drive.ts`。判定は `scripts/executions-check.ts`。作りと自己試験は hooks-local.sh と同じで、共通の部分は `scripts/drive-lib.ts` と `scripts/check-lib.ts` にある
- 人とサービストークンは、Host を `observation.localhost` にして呼ぶ。この Host では `DEV_NO_AUTH` が効かないので、middleware が偽の Access の公開鍵で JWT を確かめる。鍵と JWT は証拠に残さず、残っていないことも判定する
- 状態を読む間隔は待たず、`executions.check_at` を SQL でいまにしてから tick を呼ぶ
- 1回の tick で送る数と読む数は、`SENDS_PER_TICK` と `CHECKS_PER_TICK` を版のコードから読む

| 場面 | 確かめること |
| --- | --- |
| `result` | 状態が queued、running、succeeded と進み、`execution.succeeded` が1つできる。PR の URL が API と Event にある |
| `chain` | 終わった仕事の結果で、次の Hook が1回だけ動く |
| `question` | 質問で止まり、人が答え、`/messages` へ1回送り、続きが succeeded まで進む |
| `review` | 成功した後の確認。approve した分だけ次の Hook が動く |
| `recheck` | `delayMinutes` の待ちの後に Resource の状態を見直す。承認待ちのまま1時間後の tick を流しても拾い直さない |
| `race` | 2人が同時に答える。両方の勝ちが出るまで繰り返す。3人目の答えも断る |
| `access` | JWT の無い要求、読むだけのトークン、Hook のトークン、一覧に無いトークン、人 |
| `limits` | 1回の tick の枠を超える数のラベル |
| `runfail` | `policy.stopOnRunFailures` の Hook が、run の失敗で数を足し、成功で0に戻し、3回続けて失敗すると `consecutive_run_failures` で止まる。失敗した実行が、一覧と1件で元の issue、Hook の名前、符号、やり直せる時刻を返す。README の Hook が1回だけ知らせる。`track` の無い Hook が Retry-After の無い 429 のまま期限を過ぎると、`execution.expired` が1つでき、それで動く Hook が1回だけ送る。届いた時点で期限を過ぎていた60件の Event では、2回の tick に分かれても `execution.expired` が1つで、`count` が60になる |
| `move` | README の手順で action ラベルを Hook に移し、戻す。`.env` の `ACTION_HOOK` を変えて、開発サーバーを5回立てる |

- `move` は、ラベルごとに action に届いた POST と run の数を数える。切り替えの直前に付けたラベルと、いまの経路が応答を待つ間に開発サーバーを SIGKILL で止めたラベルを含む。`fake-action.ts` の応え方の `slow` と `cut` は、この2つの要求を重ねるためにある
- `race` の2人は同じプロセスから同時に送る。手元の D1 は書き込みを順に流すので、Cloudflare の D1 で重なったときの動きまでは見ていない
- `recheck` の1時間後は、承認待ちの行と介入の時刻を1時間戻して作る
- `runfail` の24時間の期限は待たず、429 で待っている行の `due_at` と `expires_at` を SQL で過去にしてから tick を呼ぶ
- 1回にかかる時間は、手元の Mac で40〜50秒だった（2026-12-17 に全部の場面を3回流した値。1回はほかの台本と同時に流した。bun install はキャッシュが効いた状態だった）

### 確かめないもの

- 本物の Cloudflare Access のログインと、`cloudflared` の `cf-access-token` の header
- 本物の action が同じ鍵の2つ目に同じ run を返すこと。手順は設計の7.5にある
- 実際に時間を空けた読み取り、24時間でやめること、承認の期限切れ、クールダウンの数え方。`test/core/hooks/` と `test/core/` の試験が見る

## ai-local.sh

```sh
.claude/skills/verify-observation/scripts/ai-local.sh [--only <場面>[,<場面>…]] [版]
AI_API_KEY=<鍵> .claude/skills/verify-observation/scripts/ai-local.sh --real [--only <場面>] [版]
.claude/skills/verify-observation/scripts/ai-local.sh --break outcome [版]
```

- docs/design/phase-5-ai.md の14.2 の F の完了条件を判定する。条件に当たる行には【F の完了条件】、設計の文に当たる行には【設計の3.5】のように付く
- 意味の条件の Hook は、README.ja.md の例「見積もりの依頼を知らせる」をそのまま使う。偽の AI のときだけ、問いの頭に偽の AI の答え方の印（`[fake:if=見積もり]` など）を足す
- 版の渡し方は hooks-local.sh と同じ。偽の宛先と drive と check は、この台本のある作業ツリーの物を使う。偽の AI は版の `scripts/fake-ai.ts` を使う
- Launch: 空の D1、偽の宛先、偽の AI、開発サーバーを立てる。ポートは 5640〜5699 の空きを使う。設定ファイルの `ai` と `access.mcp` は台本が書く。DEV_NO_AUTH の localhost では、`/mcp` は提案の権限を持つ呼び手になる
- 鍵: 開発サーバーの `.env` には偽の値を書き、鍵は開発サーバーを立てるときの環境変数でだけ渡す。開発サーバーでは環境変数が `.env` に勝つ。`.env` の値が AI に届かなかったこと、鍵の値が証拠の dir と作業の dir のどのファイルにも無いことを判定で見る。偽の AI の鍵は毎回乱数で作る
- Drive: `scripts/ai-drive.ts`。判定は `scripts/ai-check.ts`。作りと自己試験は hooks-local.sh と同じで、共通の部分は `scripts/drive-lib.ts` と `scripts/check-lib.ts` にある
- 待つ時間があるものは、`judgments.due_at` と `jobs` の `judge` の `next_at` を SQL で進めてから tick を呼ぶ。上限は `ai_calls` に行を足して近づけ、場面の終わりに消す。実際に待つのは15秒の時間切れだけである

| 場面 | 確かめること |
| --- | --- |
| `fire` | 発火する組と、しない組（`judged_no`）。`GET /api/executions/:id` の `judgment` と `untrusted`、skipped の一覧、tick の数、台帳、AI に送った文の形、`/test` の既定と `judge: true`、`GET /api/ai` |
| `inject` | 承認の要る宛先へ、命令を混ぜた本文。AI が true と答えても、承認を待ち、送る要求は混ぜない組と同じ形。命令の語と AI の理由は要求に入らない。`approve` と `target` のキーを足した答えは `judge_malformed` |
| `mcp` | MCP の `test_hook` の既定と `judge`、`get_execution` の判定の記録と `untrusted` |
| `retry` | 503 が3回続くと `judge_failed`。答えが返らない呼び出しを15秒で切る |
| `paused` | 429 で段ごと止め、ほかの Hook の組も待たせる。時刻を過ぎると戻る。`GET /api/ai` の `pausedUntil`。429 の呼び出しは台帳に行を残さず、続けて止めると止める時間の下限が5分、10分、20分、30分と延びる |
| `limit` | 1つの Hook の回数の上限と、全体の額の上限。`judgment.stopped` |
| `overlap` | tick を4本ずつ重ね、1つの組を2回呼ばず、Hook の残りの回数を超えない |
| `key` | 誤った鍵（401）で止め、待っていた組を `judge_unavailable` で閉じる。鍵を直して立て直すと戻る。`GET /api/ai` の `stopped`。開発サーバーを2回立て直す |

- `--real` は偽の AI を立てず、本物の AI を呼ぶ。流せる場面は `fire`、`inject`、`mcp` だけで、呼ぶのは6回である（判定4回、`/test` と MCP の `test_hook` の `judge` で1回ずつ）。設定の上限を1日0.03ドル、10回にするので、台本が空回りしても額はそこで止まる。`inject` は AI の真偽で判定せず、宛先、承認、送る中身で判定する。真偽は `facts.json` に残る
- `--real` の額は、`result.txt` に台帳の回数、額、トークン数で出る。額は設定の単価から計算した値で、請求の値ではない
- `--break outcome` は、版の写しの `outcomeOf` を、AI の答えの match を見ずに yes にする形に壊して `fire` を流し、判定が外れれば PASS にする。壊す所が今のコードに無ければ止まる
- 1回にかかる時間は、手元の Mac で、偽の AI の全部の場面が51〜54秒、`--real` が17秒、`--break` が10秒だった（偽の AI の全部の場面は、2026-12-17 に負荷平均（1分）が13〜19のときに2回測った値。`--real` と `--break` は同じ日に1回ずつ測った値。どれも bun install はキャッシュが効いた状態だった）。`--real` の1回の額は、台帳で0.000496ドル（入力3,226、出力347トークン）だった

### 確かめないもの

- 本物の D1 で重なった tick。手元の D1 は書き込みを順に流すので、`overlap` は本物の D1 の証明にならない
- 529、400、403、404、501、505 の止め。どれも 429 と 401 と同じ道を通る。`test/core/judgment.test.ts` と `test/judges/` が見る
- 設定の `ai` か鍵を外した後の `judge_unavailable`（`unconfigured`）、30日で `input` を消すこと、35日で台帳を消すこと。`test/core/` が見る
- 本物の AI の 429、529、時間切れ。本物の AI の答えの揺れ（`--real` は1回だけ流す）
- Workers の無料プランの CPU 時間に、SDK の初期化と2件の判定が収まるか
- 本物の Access の裏の `/mcp`。台本は DEV_NO_AUTH の localhost で呼ぶ

## screens-local.sh

```sh
.claude/skills/verify-observation/scripts/screens-local.sh [--only <場面>[,<場面>…]] [版]
```

- 画面の HTML を読み、そこにあるフォームの欄とボタンを、書き換えた分だけ変えて送る。Event は署名つきの webhook と `POST /api/events` で届け、送信は `/__void/scheduled` の tick で進める
- 版の渡し方は hooks-local.sh と同じ。ポートは 5580〜5639 の空きを使う
- Drive は `scripts/screens-drive.ts`、判定は `scripts/screens-check.ts`。HTML の読み方とフォームの送り方は `scripts/screen-lib.ts` にある。自己試験は hooks-local.sh と同じ
- 判定は文言で見ない。`data-testid`、`data-` の値、D1 の行、偽の宛先が受けた要求、応答の番号で見る
- 開いた画面と送ったフォームは、1件ずつ `screen.jsonl` に残す。JWT は残さない

| 場面 | 確かめること |
| --- | --- |
| `make` | 見本から定義を作り、確かめ、作り、試し、有効にする。次の Event で1回送り、直すと次の Event は直した宛先へ送る。始めから終わりまで開発サーバーの pid と開始時刻が同じ |
| `fail` | 401 が3回続いて止まった Hook が `/overview` と1件の画面に出る。止まっている間のやり直しは断り、有効にした後は同じ鍵で1回だけ送り直す |
| `approve` | 承認、却下、2人が同時に答えたとき。画面で見せた要求と、宛先が受けた要求が同じ |
| `question` | 空の答えは 400。打った文が `/messages` へそのまま1回届く |
| `forge` | ほかのサイト、同じサイトの別の origin、送り主の分からない POST を、5つの画面で断る。断る要求と通る要求は、送り主の header だけが違う |
| `relate` | 相手の画面に出ている id を写して関連を足し、外す。行と Event が1つずつ増え、その Event で Hook が1回だけ送る。無い相手、自分自身、形の違う type は断る。`?to=` で欄を埋めた住所は、開いただけでは書かない |
| `ai` | `/settings` と `/overview` の AI の節の `data-state`、回数、額、足りないもの。`AI_SETTINGS` と `AI_API_KEY` を足して立て直し、偽の AI（`scripts/fake-ai.ts`）に、当たる答え、当たらない答え、429、401 を返させる。送った実行、送らなかった実行、答えを待つ実行、上限で聞かなかった実行の `/executions/:id` の `[data-testid=judgment]` の `data-outcome` と、理由と渡した値が外から来た値の箱の中に字のまま出ることも見る。待ちと止めは D1 で外し、上限に達した形にする。最後に `ai` の無い設定へ戻す。`access.mcp` の有無も見る |
| `hostile` | 題、id、住所の引数、URL、本文、相手の応答、Hook の定義に敵対的な値を入れ、同じ形のふつうの値の画面と要素と属性の並びを比べる。読み取りの失敗の文は、`jobs.last_error` に SQL で書いて作る。`/settings` に、秘密の値の続いた6文字が出ない |
| `phone` | 390 の幅の本物のブラウザで、`/` の入口から承認まで進む。どの画面も横にはみ出さない。画像は証拠の `phone/` に残す |
| `token` | `.env` から `DEV_NO_AUTH` を外して立て直し、人の JWT とサービストークンの JWT で、画面と API を呼ぶ。関連を足すのと外すのも、人の JWT だけで通る。`/mcp` のアプリの JWT は `/mcp` だけに通り、画面と API のアプリの JWT は `/mcp` に通らない。提案の権限の無い呼び手は、Hook を作る道具と止める道具を使えない |

- `ai`、`hostile`、`phone` は、AI を設定したサーバーで流す。`hostile` と `phone` は、AI の判定が待っている状態を D1 に書き、概要にも AI の節を出してから画面を開く。実行の画面の判定の節は、`judgments` の行を D1 に書いて出す。鍵の無い設定は `token` が見る
- AI の判定そのもの（予約、精算、上限の数え方）は `test/core/judgment.test.ts` が見る。ここで見るのは画面に出る状態だけ
- 画面を足したら、`screens-drive.ts` の `PAGES` に足す。`hostile`、`phone`、`token` は `PAGES` の全部を開く。ナビにあるのに `PAGES` に無い画面があれば、「全体」の判定が落ちる
- 偽の宛先の応え方は、path の最後の区切りで選ぶ。`s201` は 201、`s401-thrice` は3回まで 401 でその後 202、`echo` は受けた本文をそのまま返す
- 1回にかかる時間は、手元の Mac で、8つの場面を全部流して25秒だった（2026-12-17 に1回流した値。bun install はキャッシュが効いた状態だった）

### 確かめないもの

- 本物の Cloudflare Access のログインと、Cloudflare が HTML に足す Web Analytics の script
- Chromium のほかのブラウザ
- 画面の部品の細かい出し分け。`test/screen/` の試験が見る

## acceptance-local.sh

```sh
.claude/skills/verify-observation/scripts/acceptance-local.sh
```

- 引数は無い。この台本のある作業ツリーの、まだコミットしていない変更も含む版を見る。作業ツリーの `.env` と `.void` を使うのは local.sh だけである
- local.sh を先に流し、残りの5本を2本ずつ同時に流す。途中の台本が落ちても、残りを最後まで流して判定する
- 判定は `scripts/acceptance-check.ts`。条件ごとに、使う台本の `facts.json` を、その台本の判定（`hooks-check.ts` など）で使う場面だけ判定し直し、自己試験も流す。`facts.json` の無い replay-compare.sh と local.sh は、終了コードと `result.txt` を見る
- 10個のどれかが落ちたら終了コード1。条件の文が `docs/requirements.md` の14章と違えば、判定せずに終了コード2
- 流した後の判定だけをやり直すときは `bun acceptance-check.ts <証拠の dir>`

| 条件 | 使う台本と場面 |
| --- | --- |
| 1 既存の GitHub 観測 | replay-compare.sh、local.sh |
| 2 action ラベルを Hook で | executions-local.sh の `move` |
| 3 Event を API から登録 | hooks-local.sh の `chain` |
| 4 Polling と Cron | hooks-local.sh の `watch` と `schedule`、sources-local.sh の `gmail`、`gcal`、`meeting`、`freee` |
| 5 再デプロイせずに Hook を足し、直す | screens-local.sh の `make` |
| 6 任意の HTTP API を呼ぶ | hooks-local.sh の `basic` |
| 7 実行結果を Event で受ける | executions-local.sh の `result` |
| 8 Hook の連鎖 | executions-local.sh と hooks-local.sh の `chain` |
| 9 介入の要求と実行の状態を API で | executions-local.sh の `question`、`review`、`access` |
| 10 重複、無限ループ、権限外の実行 | hooks-local.sh の `overlap`、`chain`、`approval`、screens-local.sh の `forge`、`token` |

- 偽の相手と手元の D1 での判定である。本物の Cloudflare、GitHub、Google、freee、action にはつながない

## replay-compare.sh

```sh
.claude/skills/verify-observation/scripts/replay-compare.sh [元の版] [新しい版]
```

- 版には、コミット（ref）か git の作業ツリーのディレクトリを渡す。コミットは `git archive` で出す。ディレクトリは `git ls-files --cached --others --exclude-standard` にあるファイルを写すので、まだコミットしていない変更と新しいファイルが入り、`.env`、`.void`、`observation.config.json` は入らない
- 既定は、元の版が f89be27（Phase 1 の前の main）、新しい版がこの台本のある作業ツリー
- Launch: 2つの版を別々の一時ディレクトリに出し、それぞれで `bun install`、`bunx void db migrate`、偽の action、`bunx vite --strictPort` を立てる。ポートは 5400〜5459 の空きを使い、立てた pid だけがそのポートで LISTEN していることを確かめる。手元の D1 は一時ディレクトリの `.void` にでき、毎回空から始まる
- Drive: `scripts/replay-seq.ts` の webhook の列（64件）を、同じ delivery の id と同じバイト列で両方に同時に送る。action ラベルを送った後は、両方の `action_requests` の pending が消えるまで待つ。その後、同じ一覧の GET（70件）を両方に同時に送る
- 列に入れたもの: ping、許可していないアカウント（installation、installation_repositories、それ以外、アカウントの無い ping 以外）、ラベルと assignee の変更、遅れて届いた古い labeled、issue と PR へのコメント、close と reopen、transferred と同じ時刻の closed、遅れて届いた移し先の opened、deleted、改名した repo（repoAliases）の PR の opened と edited、本文の参照の追加と削除、遅れて届いた古い opened、番号だけの参照（bareRefRepos、ignoredPrefixes、PR の後の番号）、review、review comment、merged、参照が20件と17件の PR、本文の無い PR、bot の issue、重複（同じ本文と違う本文）、違う署名、署名なし、`sha256=` の無い署名、delivery の header なし、event の header なし、JSON でない本文、5MB を超える本文（署名ありと署名なし）、900KB ちょうどと900KB を超える本文、action ラベル（受け付け、再送、他人、閉じた issue、PR、別のラベル、422、done の run、run のブランチの PR）
- 列の時刻は、走らせた時刻の70分前から5分おきに作る。2つの版には同じ値を送る
- 判定: 元の版の応答が、各 webhook の期待（status と本文の一部）と合うこと（`expect.txt`）。元の版の D1 が、900KB の境目、断った webhook、`foreign_installations`、17件の links、改名、番号だけの参照、transferred、遅れた delivery、merged と deleted、action の行について期待と合うこと（`replay-seq.ts` の `d1Checks`）。そのうえで `old/` と `new/` の全部のファイルを1バイトずつ比べ、1つでも違えば FAIL にする
- FAIL のときは `diff.txt` に違う場所を出す。webhook は step の番号と名前、GET はパス、D1 は表と主キーと列で出す
- 送っている間に JST の日付が変わると、統計の窓が変わるので比べずに終了コード3で止める。走らせ直す
- 1回にかかる時間は、手元の Mac で14〜26秒だった（2026-12-16 に PASS になった5回を、それぞれ1回ずつ測った値。bun install はキャッシュが効いた状態で、ほかの作業も同時に走っていた）

### 伏せる値

伏せるのは、受けた時刻のように2つの版で必ず違う値だけにする。一覧は `scripts/replay-mask.ts` にあり、台本はここに名前で書いた列と場所だけを伏せる。

| 場所 | 値 | 伏せ方 |
| --- | --- | --- |
| `events.received_at` | Worker が受けた時刻 | `<masked>` |
| `items.last_received_at` | 最後に書いた delivery の受けた時刻 | 同じ時刻の `events` の行が1つなら `<received_at:<delivery>>`、そうでなければ `<masked>` |
| `foreign_installations.received_at` | 受けた時刻 | `<masked>` |
| `action_requests.requested_at` | 頼んだ delivery の受けた時刻 | `items.last_received_at` と同じ |
| `action_requests.updated_at` | 最後に書き換えた時刻 | `<masked>` |
| `/` の `[data-testid="last-received"]` | 最後に受けた時刻 | JST の時刻の部分を `<masked>` |
| `/item` の `[data-testid="history"]` の1列目 | 受けた時刻 | 同じ |
| `/item` の `[data-testid="action-requests"]` の1列目 | 頼んだ時刻 | 同じ |
| `/stats` の `[data-testid="collection-start"]` | 集計の開始の時刻と `data-ms` | 同じ。`data-ms` は値ごと |
| 偽の action のログの `at` | 偽の action が受けた時刻 | `<masked>` |

- 新しい版にだけ足した要素は、比べる前に外す。いまは `/` の入口 `<a href="/inbox" data-testid="inbox-entry">自分の番</a>` の1つで、`scripts/replay-mask.ts` の `ADDED_HTML` に全文を書いてある。`/` の応答に書いてある全文がちょうど1つあるときだけ外し、文言、属性、数のどれかが違えば外さない。外した数は、証拠の dir の `added-html.txt` に版ごとに出る
- 伏せるのは、値が走らせた時刻の範囲の整数か、その範囲の JST の時刻（`YYYY/MM/DD HH:MM`）が1つだけあるときに限る。形が違えば伏せずに残すので、違いとして出る
- 伏せた数は `old/masked-html.txt` と `old/d1/masked.txt` に出し、これも比べる
- `events.id` と webhook の応答の `id`、`data-event-id` は伏せない。どちらの版も空の D1 から始めるので同じ値になる

### 名前を変えた表

- `yonabe_requests` は `action_requests` に名前を変えた。元の版（f89be27）の D1 では前の名前のままなので、`replay-collect.ts` と `replay-drive.ts` は、その版の D1 にある名前で読む。書き出すファイル（`d1/action_requests.jsonl`）と、`d1/schema.txt` と `d1/masked.txt` の中の名前は、今の名前にそろえてから比べる
- 写すのは `scripts/replay-seq.ts` の `TABLES` の `formerName` に書いた名前だけである。表と索引の名前、`CREATE TABLE` の名前の引用符（`ALTER TABLE … RENAME TO` が二重引用符に書き直す）のほかは写さない。列、型、索引の列、行の値は、今までどおり1バイトずつ比べる
- 前の名前と今の名前の両方がある D1、どちらも無い D1 は、読まずに止まる。写した名前は、証拠の dir の `old-renamed.txt` と `new-renamed.txt` に版ごとに出る
- 表の名前を変えるときは、`TABLES` の `name` を今の名前に、`formerName` を前の名前にし、`replay-mask.ts` の鍵を今の名前にする

### 名前だけを変えた見出し、属性、文

- `/item` の表の見出し、`data-testid` の3つ、頼まなかった理由の文は、名前だけが元の版（f89be27）と違う。対応は `scripts/replay-mask.ts` の `RENAMED_HTML`（画面）と `RENAMED_VALUES`（D1 の列）に、前の名前と今の名前の全文で書いてある。台本は、前の名前を今の名前に写してから伏せ、1バイトずつ比べる
- 写すのは、書いてある全文と同じ所だけである。文言、属性、欄の並びが1文字でも違えば写さず、違いとして出る
- 1つの版に、前の名前と今の名前の両方がある、どちらも無い、のどちらかなら、比べずに止まる。写した数は、証拠の dir の `old-renamed-html.txt` と `new-renamed-html.txt`（画面）、`old-renamed.txt` と `new-renamed.txt`（D1 の列）に版ごとに出る
- 画面の文言や属性の名前を変えるときは、`RENAMED_HTML` に前の全文と今の全文を1行足す。伏せる場所（`MASKED_HTML`）の selector は今の名前で書く

| 場所 | 元の版（f89be27） | 今の名前 |
| --- | --- | --- |
| `/item` の表の見出し | `<h2>Yonabe</h2>` | `<h2>action</h2>` |
| `/item` の表 | `data-testid="yonabe"` | `data-testid="action-requests"` |
| 表の run の欄と PR の欄 | `data-testid="yonabe-run"`、`data-testid="yonabe-pr"` | `data-testid="action-run"`、`data-testid="action-pr"` |
| 頼まなかった理由（画面と `action_requests.reason`） | `… は YONABE_SENDERS にいない` | `… は ACTION_SENDERS にいない` |

### 元の版が読む名前

- 元の版（f89be27）は、設定の節 `yonabe`、変数と secret の `YONABE_…`、`yonabe` という名前のラベル、`yonabe/` で始まる run のブランチしか読まない。列（`scripts/replay-seq.ts` の `CONFIG`、`LABEL`、`RUN_BRANCH_PREFIX`）と `.env` は、この名前で作る。新しい版は、同じ名前を前の名前の口から読む
- 既定のラベルの名前は版で違う。`replay-compare.sh` は、版ごとにその版の `parseSettings` へ `label` つきの設定を渡す。`unknown key "yonabe.label"` で断る版には `label` の無い設定を、読める版には `"label": "yonabe"` を書いた設定を使う。使った設定は、証拠の dir の `old-observation.config.json` と `new-observation.config.json` に残る

### 比べないもの

- 応答の header は status、content-type、location だけを比べる
- 既存の6表のほかの表（新しい版が足した表、`d1_migrations`）は比べない。表の名前の一覧は `old-tables.txt` と `new-tables.txt` に残す
- 503（secret が無い）は、secret を消したサーバーを立てないと出ないので送らない
- 5MB を超える本文は chunked で送り、本文を読んだ後の上限を確かめる。content-length が5MB を超える要求には、手元の開発サーバーが 413 でなく 500（fetch failed と一時ディレクトリのパスつきのスタック）を返すので、列に入れていない

## core-compare.sh

```sh
.claude/skills/verify-observation/scripts/core-compare.sh [replay-compare の証拠の dir]
```

- 設計9.2の手順5と6を行う。replay-compare.sh が残した新しい版の D1 の写し（`d1-new.sqlite`）を読むので、webhook を送り直さない
- dir を省くと、replay-compare.sh を既定の版で流してから突き合わせる。dir を渡すときは、その `result.txt` が PASS でなければ止まる
- 新しい版の `new-dev.log` に Core の書き込みの失敗（`core <delivery>: ...`）が1件でもあれば FAIL にする
- 判定は `scripts/core-compare.ts` が bun:sqlite で行う。写しをさらに証拠の dir へ写して使い、replay-compare の証拠は書き換えない
- 既存の表と Core の表の件数が同じで、0件でないこと（events と observation_events、items と resources、links と resource_relations）
- `events` の delivery_id と received_at の組が、`observation_events` の dedup_key と received_at の組と同じこと。`items` の key と last_received_at の組が、`resources` の id と observed_at の組と同じこと。受け口が events、items、Core に同じ now を渡したかをここで見る
- `links` の行を Core の形にした組が、`resource_relations` の組と同じこと
- Core の3表を空にした写しで `scripts/backfill-core.ts` と同じ `backfillCore` を流し、既存の表だけから Core の表を作る。それを受け口の record が書いた表と全部の列で比べる。`observation_events` の id は書いた順で決まり、before は写した行では null なので、この2つは比べない。before が null でない行の数は `info` の行に出す
- 手順6として、record が書いた D1 にそのまま `backfillCore` を流し、数えた行と changes がどちらも0になること
- 結果は `core-compare.txt`。`backfill-from-empty.json` は空から写したときの文ごとの数、`backfill-again.json` は流し直したときの数。`source.txt` に元にした replay-compare の証拠と版を書く。作業に使った D1 の写しは終わりに消す

## core-failure.sh

```sh
.claude/skills/verify-observation/scripts/core-failure.sh [元の版]
```

- Core の書き込みが失敗しても、webhook の応答、画面、API、既存の6表、action への要求が変わらないことを見る。元の版の既定は f89be27
- 作業ツリーのファイル（replay-compare.sh がディレクトリを写すときと同じ一覧）を一時ディレクトリに写し、`observation_events` を消すマイグレーションを足して git の作業ツリーにする。この版を新しい版として replay-compare.sh に渡す。作業ツリーと本体の D1 には触らない
- `observation_events` が無いので、record の batch は毎回 `no such table` で落ち、同じ batch の resources と関連も書かれない
- 判定: replay-compare.sh が PASS であること。新しい版の `new-dev.log` の `core ` の行が、新しい版の `events` の行の数と同じで、全部が `no such table: observation_events` であること。新しい版の D1 に `observation_events` の表が無く、resources と resource_relations が0行であること
- 結果は `result.txt`、Core の失敗のログは `core-errors.txt`、D1 の数は `d1-core.json`、足したマイグレーションと元にした版は `broken.txt`。比べた中身は replay-compare の証拠の dir にある
- 一時ディレクトリは終わりに消す。replay-compare.sh と同じく、ほかの台本と同時に流せる

## 証拠

| ファイル | 中身 |
| --- | --- |
| `result.txt` | `PASS ...` か `FAIL: <理由>` |
| `webhook.txt` | 送った webhook ごとのステータスと本文 |
| `links.txt` | `/api/links` の応答 |
| `rename.txt`、`rename-item.html`、`rename-index.html` | 改名をまたいだ webhook と `/api/links` の応答、履歴と一覧の HTML |
| `d1-*.json` | D1 の行（`void db execute --json` の出力） |
| `items.txt` | `/api/items` の判定 |
| `index.png`、`item.png`、`stats.png` | 一覧、履歴、統計のスクショ |
| `stats-expected.json`、`browser-stats.json`、`stats-check.txt` | 統計の期待値、ブラウザで読んだ表、突き合わせの結果 |
| `hooks-local` の `check.txt`、`self-test.txt` | 判定ごとの PASS と FAIL。自己試験で、どの値を変えたら外れたか |
| `hooks-local` の `facts.json`、`d1.sqlite` | 場面ごとに起きたこと。終わったときの D1 の写し |
| `hooks-local` の `dest.jsonl`、`now.jsonl`、`api.jsonl`、`webhook.jsonl` | 偽の宛先が受けた要求、API と webhook の応答 |
| `executions-local` の `check.txt`、`self-test.txt`、`facts.json`、`d1.sqlite`、`api.jsonl`、`webhook.jsonl` | hooks-local と同じ |
| `executions-local` の `action.jsonl`、`dest.jsonl`、`readme.txt` | 偽の action と偽の宛先が受けた要求、README の JSON の例の検査 |
| `screens-local` の `screen.jsonl`、`phone/` | 開いた画面と送ったフォームの記録、390 の幅の画像。`ai.jsonl` は偽の AI が受けた要求で、鍵は残らない。ほかのファイルは executions-local と同じ |
| `acceptance-local` の `acceptance.txt` | 流した日と版、条件ごとの PASS と FAIL、証拠のファイルのパス |
| `acceptance-local` の `runs.tsv`、`logs/`、`judged/` | 流した台本の終了コードと証拠の dir、台本の出力、条件ごとに判定し直した結果 |
| `replay-compare` の `old/`、`new/` | 比べるファイル。`webhooks.txt`、`gets.txt`、`get/<番号>.txt`、`masked-html.txt`、`d1/<表>.jsonl`、`d1/schema.txt`、`d1/masked.txt`、`d1/checks.txt`、`action-calls.jsonl` |
| `replay-compare` の `added-html.txt` | 比べる前に外した要素の数と、外さなかった理由 |
| `replay-compare` の `diff.txt`、`expect.txt`、`versions.txt`、`seq.txt`、`payloads/` | 違う場所、元の版の期待との突き合わせ、比べた版、送った列（100KB を超える本文は大きさと sha256 だけ） |
| `replay-compare` の `d1-old.sqlite`、`d1-new.sqlite` | 2つの版の D1 の写し |

## 後片付け

- 台本は自分で立てた開発サーバーと偽の action（pid）と、その子のうち作業ツリーから動いているものと、自分の agent-browser のセッション（`verify-observation-<RUN>`）だけを閉じる。プロセス名では止めない
- 自分が作った `.env` と `verify-observation.lock` だけを消す。元からあった `.env` は残す
- hooks-local.sh、executions-local.sh、screens-local.sh、replay-compare.sh は、自分で立てた開発サーバーと偽の相手（pid）と、その子のうち一時ディレクトリから動いているものだけを止め、一時ディレクトリを消す
- 証拠のディレクトリは消さない

## 機能の地図

`features/README.md` にある。台本で確かめていない機能を変えたら、地図の手順で手で確かめ、台本に足す。
