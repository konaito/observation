# GitHub 以外の外部サービスの観測（Source）

設定の `sources` に書いた Source を、毎分の Cron（`crons/tick.ts`）が Polling で読むか、`POST /webhook/<id>` で受けて、Event と Resource を積む。決まりは `docs/design/phase-4-sources.md`。処理は `src/sources/<kind>/`、`src/sources/registry.ts`、`src/core/poll.ts`、表は `observation_events`、`resources`、`jobs`、`source_credentials`。

## Sub-features

- Gmail（`gmail`）: `history.list` で INBOX と SENT を読み、`gmail.thread.received` と `gmail.thread.sent` を作る。SENT は観測済みのスレッドの分だけを読む。history の404では、新しい位置を取ってから検索で埋め、`gmail.sync.reset` を書く
- Calendar（`gcal`）: `events.list` の `syncToken` で差分を読み、`gcal.event.created`、`updated`、`cancelled` を作る。410 では全体を取り直し、`gcal.sync.reset` を書き、壊れていた間の変更だけを Event にする
- 議事録（`meeting`）: Gmail の検索で送り主のメールを探し、`meeting.transcript.ready` を作る。最後に成功してから1日を超えて止まっていたら、止まっていた日数まで検索を広げる
- freee（`freee`）: 未決済の取引の一覧を前回と比べ、`freee.deal.unsettled`、`settled`、`removed` を作る（台本が見るのは unsettled と settled）。一覧から消えた取引は詳細で読み、1回の poll に入らない分は次の tick に持ち越す。入金の明細は `freee.wallet_txn.received`。初めての tick はトークンを取るだけで、取引を読むのは次の tick から
- Slack（`slack`）: `POST /webhook/<id>` で Events API を受ける。署名と時刻を確かめ、`channels` の外は 200 を返して書かない。送り直しは `ts` の鍵で1つになる
- 初めて: どの Polling の Source も、初めての poll では位置を覚えるだけで Event を作らない
- 429: `jobs` の `last_error` に理由を書き、`failures` を増やさず、待つ時刻まで動かない
- 認証の失効: トークンのエンドポイントの `invalid_grant` で、その Source の Poller を `auth` で止め、`source.stopped` の Event を1回だけ書く。secret を入れ直すと、指紋が変わって次の tick で戻る。止まった Source のほかは動き続ける
- `GET /api/sources`: Source ごとの方式、範囲、`state`（`active`、`failing`、`stopped`）、次に動く時刻、最後の理由、最後に受けた時刻

## How to get to it (user POV)

`observation.config.json` の `sources` に実体を書き、secret の `SOURCE_GOOGLE`、`SOURCE_SLACK`、`SOURCE_FREEE` に認証の値を入れて出し直す。Polling の Source は次の tick から動く。Slack はアプリの Event Subscriptions の Request URL を `https://<導入先>/webhook/<id>` にする。動いているかは `GET /api/sources` か `/settings` で読む。止まったものと失敗が続くものは `/overview` にも出る（[screens.md](screens.md)）。

## Driving it

- `scripts/sources-local.sh`。場面は `--only <場面>` で選ぶ。判定の一覧は `scripts/sources-check.ts`
- 偽のサービスは `scripts/fake-sources.ts` の1つのプロセスで、Google（トークン、Gmail、Calendar）と freee（トークン、会計）を受ける。中身は版の `test/sources/gmail/fake.ts`、`gcal/fake-calendar.ts`、`freee/fake-freee.ts` を使う。台本は `POST /__control` で、メールを届け、予定を置き、取引を決済し、更新トークンを取り消し、次の要求に 429 を返させる
- 開発サーバーの `.env` の `DEV_SOURCE_ORIGIN=http://127.0.0.1:<偽物の port>` で、Poller の外への要求 `https://<host><path>?<query>` が `<偽物>/<host><path>?<query>` に向く。`DEV_NO_AUTH=1` のときだけ効く
- Slack の要求は `scripts/slack-send.ts` が `v0:<timestamp>:<本文>` の HMAC-SHA256 で署名して送る
- 1回の tick に入る Poller は、D1 の問い合わせ8回と外への要求30までで、全部の Source は入らない。台本は、対象の Poller の `jobs.next_at` だけを0にし、ほかを2100年にしてから tick を呼ぶ
- Gmail の間隔（5分）や freee の間隔（15分）は待たない。`jobs.next_at` を SQL で書き換えて期限を来させる

| 場面 | 確かめること |
| --- | --- |
| `gmail` | 初めて、変化（received、sent、観測していないスレッドへの送信は読まない）、変化なし、429、history の404からの `gmail.sync.reset` と埋め直し |
| `gcal` | 初めての全体の取得、変化（created、updated の before と after、cancelled）、変化なし、429、410 からの `gcal.sync.reset` と取り直し |
| `meeting` | 初めて、変化（本文の文書のリンク）、変化なし、429、4日止まった後に検索を5日まで広げる |
| `freee` | トークンだけの初めての tick、覚えるだけの次の tick、変化（settled、unsettled、received）、変化なし、429 と `x-ratelimit-reset`、詳細の読み残しの持ち越し |
| `slack` | 署名つきの要求、違う secret、5分を超えた時刻、署名なし、送り直し、`channels` の外、編集、`url_verification`、設定に無い id |
| `auth` | Gmail と freee を失効させて止め、Calendar と議事録が動き続ける。入れ直して戻す。Calendar と議事録も同じように止めて戻す。`source.stopped` は止まった Source ごとに1回 |

- `auth` は開発サーバーを2回立て直す。入れ直した secret の値は、立て直すときに `.env` を書き換えて渡す。偽物は止めないので、状態とポートは変わらない
- freee の失効は、`source_credentials` の行を消して作る。設計の5.5の「更新トークンの保存の失敗」の形で、secret の更新トークンは初めての tick で使ってあるので `invalid_grant` になる
- 議事録の止まっていた日数は、`jobs` の `position` の `since` と `readAt` を4〜5日前に書き換えて作る。Worker を4日止めてはいない
- 全部の場面を流すと、手元の Mac で20秒と28秒だった（2026-12-17 に判定75件の版で2回流した値。20秒の回は hooks-local.sh と同時に流した。どちらも判定は全部合い、偽物が受けた要求は115件だった。bun install はキャッシュが効いた状態だった）。`auth` だけなら36秒、ほかの場面は1つで15〜18秒だった（場面ごとに1回、4つを同時に流した値）

## Gotchas

- `DEV_SOURCE_ORIGIN` が無いか空の `.env` では、Poller が本物のサービスへ要求を送る。台本は、`.env` にこの行が偽物の URL で無ければ開発サーバーを立てず、Source の最初の poll で偽物が要求を受けていなければ止まる
- 開発サーバーが `/?state=all` に 200 を返すのは、`.env` の `DEV_NO_AUTH=1` を読んだときだけである。同じ `.env` の `DEV_SOURCE_ORIGIN` も読んだと見てよい
- `.env` を書き換えたら、開発サーバーを立て直す。立てた後に書き換えても読まれない
- 偽物の時計は本物の時刻である。メールの届いた時刻、予定の `created` と `updated`、freee の日付（日本時間）、Slack の timestamp は、走らせた時刻から作る
- Slack の断る要求は、まだ無い `ts` で送る。受けた要求と同じ `ts` だと、受け口が受けてしまっても重複で行が増えず、判定が外れない
- tick の段が失敗しても `/__void/scheduled` は 200 を返す。Poller の失敗は `jobs` の `last_error` と `GET /api/sources` で見る

## 確かめないもの

- 本物の Google、Slack、freee の応答の形。偽物は公式の文書の例から作ってある（各 `test/sources/*/fake*.ts` の先頭）
- Calendar の繰り返しの予定、開始と終わり（`started`、`ended`）、`minutesSource` の関連、議事録と Slack の GitHub への関連。`test/sources/` の試験が見る
- freee の1日の要求の上限と、トークンのエンドポイントの429。`test/sources/freee/` が見る
- 保持期間の Poller（`retention`）。台本は `jobs.next_at` を2100年にして動かさない
- Cloudflare の Cron が毎分動くことと、Access の Bypass のアプリで `POST /webhook/<id>` が外から届くこと
- 1MB を超える Slack の本文の413
- `freee.deal.removed`、Slack の deleted と bot の投稿と `app_rate_limited`。`test/sources/` の試験が見る
- `config` で止まる道（カレンダーやラベルの404、未決済の取引が500件を超えたとき）と、スコープが足りない403の `auth`。`test/sources/` の試験が見る
- 日本時間の0時をまたいで流したとき。freee の日付と1日の要求の数え直しが変わる
