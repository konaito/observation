# Phase 4の設計: 外部サービスのSource

この文書は、[要件定義](../requirements.md)のPhase 4（外部サービスの拡充）の設計である。対象のissueは#26である。前提は[Phase 1の設計](phase-1-core.md)、[Phase 2の設計](phase-2-hooks.md)（#18、a13f077の版）、Phase 2の骨組みのコード（#29）である。実装はこの文書の分け方（15章）で行う。

## 1. 範囲

Phase 4で作るもの。

- 5つのSource。Gmail（`gmail`）、Google Calendar（`gcal`）、議事録（`meeting`）、Slack（`slack`）、freee（`freee`）
- Sourceの設定`sources`と、Sourceごとの認証の値の置き場（3章、5章）
- Adapterを足すために、Coreに足す部品（4章）
- データ境界と、未信頼の印（8章）
- 保持期間による削除と、Sourceを外したときに消す台本（9章）
- `GET /api/sources`（11章）
- Webhookで受けるSourceの受け口`POST /webhook/<id>`（3.5）
- 新しいAdapterの足し方の文書と、動く見本（13章）

Phase 4で作らないもの。

- Google Drive、action（PRを出す側のアプリ）、汎用のCustom APIのAdapter。actionはPhase 3で作る。CustomはPhase 2の`POST /api/events`で足りる
- Gmail、Calendarのpush通知の受け口。Pollingだけにする（3.4）
- Slackの取りこぼしを埋めるPolling。DMの観測
- 推測による関連づけ（10章）とAIの判定。AIはPhase 5で作る
- 外部サービスへの書き込み。どのSourceも読むだけである
- 管理画面。Phase 6で作る

完了条件は#26のとおりである。

1. この設計がマージされ、作るAdapterの範囲が決まっている
2. 決めたAdapterのそれぞれが、偽のサービスを相手にした台本でPASSする
3. 少なくとも1つを、本物のサービスで通す
4. 新しいAdapterの足し方が文書にある

依頼の10の問いへの答えは次の章にある。

| 問い | 選んだ形 | 章 |
| --- | --- | --- |
| Coreを変えずにAdapterを足せるか | 足せない。不足を10個に分け、Adapterより先に1本のPRで入れる | 4 |
| Sourceごとの観測 | SlackだけWebhook、ほかの4つはPolling | 7 |
| 認証の値 | Sourceの種類ごとのsecret。freeeの入れ替わる更新トークンだけD1に暗号文で置く | 5 |
| データ境界 | Adapterが項目ごとの決まりを持ち、Coreの`exposeScope`がHookとAIの両方の前で絞る | 8 |
| 未信頼の印 | 同じ決まりに`untrusted`を持ち、Hookの要求に`x-observation-untrusted`を付ける | 8 |
| 取得範囲、保持期間、削除 | 取得範囲は設定で必ず書く。保持は既定90日。消すのは`sources`にあるSourceだけ | 9 |
| サービスをまたぐ関連 | Adapterだけが、両方のデータにある同じidを根拠に書く | 10 |
| `GET /api/sources` | 設定、`jobs`、最後に受けた時刻を1回の`batch`で読む | 11 |
| 足し方の文書と見本 | `docs/adding-a-source.md`と`test/fixtures/example-source/` | 13 |
| 分け方 | 骨組みの後に、Core、Google、Slack、freeeの4人が同時に始める | 15 |

## 2. 動かせない条件

Phase 1の2章とPhase 2の2章の条件は、そのまま当てはまる。加えて次を前提にする。

- 既定では、どのSourceも読まない。`sources`が空なら、受け口もPollerも動かない
- 1つの導入を1人が使う。閲覧の権限は作らない（要件の12章）
- 1回のtickは、Phase 2の8.2の枠に収める。D1の問い合わせは50回まで、外への要求は50までである（無料プランの値）
- `src/core/`にSourceの名前を書かない。テスト（`test/core/boundary.test.ts`）が見る
- どのSourceも、外部サービスに書き込まない

外部サービスの文書から確かめたこと。どれも2026-12-17に読んだ。括弧の中の日付は、ページに出ていた更新日である。調べた記録の全文は、本体のcheckoutの`artifacts/26/`に置き、repoには入れていない。

| 事実 | 出典 |
| --- | --- |
| Gmailの`historyId`は、ふつう1週間以上使えるが、まれに数時間で使えなくなる。古い値は404になり、全体を取り直すよう書かれている | [users.history.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list)（2026-04-15） |
| `history.list`、`messages.list`、`messages.get`が受け付けるスコープは4つで、`gmail.metadata`を含めてどれもrestrictedである。`gmail.metadata`では`q`も`format=full`も使えない | 同上、[Gmailのスコープ](https://developers.google.com/workspace/gmail/api/auth/scopes)（2026-09-10）、[Format](https://developers.google.com/workspace/gmail/api/reference/rest/v1/Format)（2025-03-24） |
| Gmailの上限は、1ユーザーあたり1分6,000 units。`getProfile`が1、`history.list`が2、`messages.list`が5、`messages.get`が20（fullは60）、`threads.get`が40 | [Gmailの上限](https://developers.google.com/workspace/gmail/api/reference/quota)（2026-12-12） |
| Gmailのpushは、Cloud Pub/Subのtopicと権限の設定が要り、7日以内に`watch`を呼び直す必要がある。通知は遅れたり落ちたりしうる | [Gmailのpush](https://developers.google.com/workspace/gmail/api/guides/push)（2026-09-15） |
| Calendarの差分は`syncToken`で取る。410（`fullSyncRequired`）なら、手元の写しを捨てて全体を取り直す。`syncToken`は`timeMin`、`timeMax`、`updatedMin`、`q`、`orderBy`と一緒に使えない。消された予定は`status`が`cancelled`で、`id`だけが保証される | [同期のガイド](https://developers.google.com/workspace/calendar/api/guides/sync)（2026-11-07）、[events.list](https://developers.google.com/workspace/calendar/api/v3/reference/events/list)（2026-07-29） |
| Calendarのpushの通知には本文が無い。チャンネルの期限は既定7日で、自動では延びない。通知は100%届くとは限らない | [Calendarのpush](https://developers.google.com/workspace/calendar/api/guides/push)（2026-09-11） |
| Calendarの上限は、1ユーザーあたり1分600回。超えると403か429の`usageLimits`になる | [Calendarの上限](https://developers.google.com/workspace/calendar/api/guides/quota)（2026-12-12） |
| Calendarの予定は`attachments[]`（`fileId`、`fileUrl`、`mimeType`、`title`）と、`conferenceData.conferenceId`（Meetの会議コード）を持つ | [Events](https://developers.google.com/workspace/calendar/api/v3/reference/events)（2026-07-07） |
| Meetの「メモを取る」は、メモの文書をCalendarの予定に自動で添付する。会議の後のメールには、文書へのリンク、要約、次の作業が入る | [Meetのヘルプ](https://support.google.com/meet/answer/14754931)（日付なし）、[管理者のヘルプ](https://support.google.com/a/answer/15071792)（2026-12-10） |
| 議事録のメールの送り主のアドレスは、Meet、Zoom、Otter、Fireflies、tl;dvのどれの公式文書にも書かれていない。Zoomの件名は会議のトピックと同じである | [ZoomのKB0058013](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0058013)（2026-11-23） |
| 同意画面をExternalにしてTestingのままにすると、名前、メール、プロフィール以外のスコープを含む更新トークンは7日で切れる | [OAuth 2.0の概要](https://developers.google.com/identity/protocols/oauth2)（2026-11-19） |
| ユーザーの種類Personalのアプリは、作った1つのアカウントだけが認可できる。確認（verification）、100人の上限、7日の期限、未確認の警告の画面のどれも無い。作るときに一度だけ選べ、後から変えられない | [Cloudのヘルプ15549945](https://support.google.com/cloud/answer/15549945)（日付なし。元のページを開いて確かめた） |
| Googleの更新トークンは、取り消し、6か月の未使用、Gmailのスコープを含むときのパスワードの変更、1つのクライアントで100本を超えたとき、などで無効になり、`invalid_grant`になる | [OAuth 2.0の概要](https://developers.google.com/identity/protocols/oauth2)（2026-11-19） |
| 2027-02-01から、AIに動かされる道具がWorkspaceのREST APIを直接呼ぶときは、GoogleのMCPを使う決まりになる | [上限の段](https://developers.google.com/workspace/guides/quota-usage-tiers)（2026-12-09）、[AI Tools Addendum](https://workspace.google.com/terms/ai-tools)（2026-11-24） |
| Apps Scriptの時間のトリガーは最短1分。gmail.comでは、トリガーの実行時間が1日90分、URL Fetchが1日2万回まで。Calendarの`onEventUpdated`はカレンダーのidしか渡さない | [Apps Scriptの上限](https://developers.google.com/apps-script/guides/services/quotas)（2026-09-03）、[イベント](https://developers.google.com/apps-script/guides/triggers/events)（2026-09-03） |
| Slackの署名は、`v0:<timestamp>:<本文>`をSigning SecretでHMAC-SHA256にした値である。例のコードは、時刻が5分を超えてずれた要求を捨てる | [Verifying requests](https://docs.slack.dev/authentication/verifying-requests-from-slack)（日付なし） |
| Slackの`url_verification`には、署名を確かめてから200で`challenge`を返す。JSONの`{"challenge": ...}`でもよい | [url_verification](https://docs.slack.dev/reference/events/url_verification)（日付なし） |
| Slackは3秒以内に2xxを受けないと、すぐ、1分後、5分後の3回送り直す。60分の間に95%を超えて失敗すると、購読を止める | [Events API](https://docs.slack.dev/apis/events-api/)（日付なし） |
| Botは、自分が入っているチャンネルのメッセージのeventだけを受ける。`message.channels`には`channels:history`、`message.groups`には`groups:history`が要る。消されたメッセージは履歴から消える | 同上、[message.channels](https://docs.slack.dev/reference/events/message.channels)、[message_deleted](https://docs.slack.dev/reference/events/message/message_deleted)（日付なし） |
| 2025-05-29から、Marketplaceの外で商用に配るアプリは、`conversations.history`が1分1回、15件になった。内製のアプリは対象外である | [changelog](https://docs.slack.dev/changelog/2025/05/29/rate-limit-changes-for-non-marketplace-apps)（2025-05-29。元のページを開いて確かめた） |
| freeeのアクセストークンは6時間で切れる。更新トークンは1回しか使えない。期限は「発行後90日」と「期限なし」の2つの書き方がページによってある。無効な更新トークンは401の`invalid_grant`になる。2026-12-15から、トークンのエンドポイントにも429がある | [アクセストークンの取得](https://developer.freee.co.jp/startguide/getting-access-token)（2026-10-26。元のページを開いて確かめた）、[お知らせ6540](https://developer.freee.co.jp/news/6540)、[お知らせ8711](https://developer.freee.co.jp/news/8711)（2026-12-15） |
| freeeのプライベートアプリは5事業所までで、審査は要らない | [アプリタイプ](https://developer.freee.co.jp/reference/application-types)（2025-06-26）、[審査](https://developer.freee.co.jp/reference/app-review-process)（2026-10-01） |
| freeeのWebhookは、会計の申請と人事労務の従業員だけにある（β版）。請求書、取引、口座の明細の通知は無い | [会計のWebhook](https://developer.freee.co.jp/reference/accounting/webhook)（2026-09-03） |
| freeeの請求書、取引、口座の明細の一覧には、更新時刻の項目も、更新時刻での絞り込みも無い。取引は`status`（`unsettled`、`settled`）で絞れる | [会計のスキーマ](https://github.com/freee/freee-api-schema)（2026-12-16のコミット） |
| freee会計のAPIは、事業所とアプリごとに1日3,000回（法人アドバンスは5,000、エンタープライズは10,000）。過度のアクセスは403で、約10分で戻る | 同上 |

CloudflareとVoidの事実は、Phase 2の2章の表のとおりである。Cron Triggerは毎分の1つだけで、1回のtickのD1の問い合わせは無料プランで50回、外への要求は50までである。

## 3. 全体の形

### 3.1 流れ

```mermaid
flowchart TB
  SL["Slack"] -->|"POST /webhook/slack<br>署名つき"| R["routes/webhook/[source].ts"]
  R --> I["ingest（いまのまま）"]
  subgraph T["毎分のCron（tick）"]
    direction TB
    P["runPollers<br>Gmail、Calendar、議事録、freee、保持期間"]
  end
  P -->|"ctx.fetch"| X["Google、freeeのAPI"]
  I --> E["observation_events、resources、resource_relations"]
  P --> E
  E --> H["Hookの判定（Phase 2）"]
  H -->|"exposeScopeで絞る"| Q["Hookの宛先"]
  E -->|"exposeScopeで絞る"| AI["AIの判定（Phase 5）"]
```

- Webhookで受けるSourceは、Phase 1の`SourceAdapter`と`ingest`をそのまま使う
- Pollingで読むSourceは、Phase 2の`Poller`と`runPollers`を使う。4章で足す部品が要る
- Hookの差し込みとAIの判定の前で、同じ`exposeScope`がSourceごとの決まりで値を絞る（8章）

### 3.2 設定

`observation.config.json`に`sources`を足す。既定は空である。

```json
{
  "sources": [
    { "id": "gmail", "kind": "gmail", "credential": "default", "labels": ["INBOX"] },
    { "id": "gcal", "kind": "gcal", "credential": "default", "calendars": ["owner@example.com"], "minutesSource": "meeting" },
    { "id": "meeting", "kind": "meeting", "credential": "default", "senders": ["notes@example.com"], "expose": ["event.payload.text"] },
    { "id": "slack", "kind": "slack", "credential": "default", "workspace": "example", "channels": ["C0123456789"] },
    { "id": "freee", "kind": "freee", "credential": "default", "companyId": 1234567 }
  ]
}
```

どの種類にも共通のキー。

| キー | 必須 | 中身 |
| --- | --- | --- |
| `id` | 要る | sourceの値（Phase 1の4.1の実体のid）。英小文字で始め、英小文字、数字、`-`で2〜32文字。`kind`と同じ名前を勧める |
| `kind` | 要る | Adapterの種類。`gmail`、`gcal`、`meeting`、`slack`、`freee`のどれか。Eventのtypeと関連のoriginの頭になる |
| `credential` | Slack以外は要る | 5章のsecretの中の名前。英小文字で始め、英小文字、数字、`-`で1〜24文字。Slackで省くと`default` |
| `everyMinutes` | 省ける | Pollingの間隔。種類ごとの既定と下限は7章にある |
| `retentionDays` | 省ける | 保持期間。既定90、1〜3650（9章） |
| `expose` | 省ける | 既定では出さない項目のうち、出してよい項目のpath（8章） |

- `id`と`kind`は、Resourceのidと主キー、Eventのtypeに入るので、後から変えない。同じ種類を2つ持つときは、`gmail-work`のように別の`id`にする
- `id`に、Phase 2の10.4で予約した名前（`github`、`github-`で始まる名前、`schedule`、`watch`、`manual`、`hook`）と、4.3で予約する`source`と、保持期間のPollerの名前の`retention`は使えない。`jobs`の行はPollerの名前で分かれるので、`retention`を許すと、2つのPollerの名前が重なり、`runPollers`が投げて全部のPollerが止まる。`access.eventClients`の`source`と同じ名前も使えない
- 種類ごとのキーは7章にある。取得範囲のキー（`labels`、`calendars`、`senders`、`channels`、`companyId`）は必ず書く。書かなければ設定の検査で止める。既定で何かを読むことを避けるためである
- `credential`を24文字までの小文字にするのは、秘密の値を貼り間違えたときに、varsに入る前に止めるためである。SlackのSigning Secretは32桁の16進である。検査の文には、書いた値を出さない
- `lib/settings.ts`が検査し、省いたキーに既定を入れて、varsの`SOURCES`にJSONの文字列で渡す。`sources`が無ければ`[]`である
- varsは1つ5KBまでなので、`SOURCES`がUTF-8で5,000バイトを超えたら検査で止める。1KBを1,000と1,024のどちらで数えるかは文書に無いので、小さいほうにする
- 種類ごとの検査、既定、範囲のキー、secretの名前は`src/sources/<kind>/settings.ts`に置き、`src/sources/kinds.ts`の表に並べる。`lib/settings.ts`はその表を読むだけにする。種類を足す人が`lib/settings.ts`を書き換えずに済むようにするためである
- `kinds.ts`を`registry.ts`と分けるのは、`void.config.ts`が設定を読むときに、`registry.ts`の先のWorkerのコードを読み込まないためである

Phase 2の10.4に、次を足す。`POST /api/events`の`type`の頭に、`gmail`、`gcal`、`meeting`、`slack`、`freee`、`source`を使えない。外から送ったEventが、Sourceの観測や停止の知らせとして動くのを防ぐためである。

### 3.3 Sourceの実体と種類

- 1つの`sources`の要素が、1つの実体である。Adapterの種類は5つで、実体は設定の数だけある
- 議事録は、専用のサービスのAPIを使わない。議事録のメールを、Gmailの検索で読む別のPollerにする。Gmailの`gmail`とは別の実体なので、Gmailを観測しない人でも議事録だけを読める。どちらも同じGoogleの認証の値を使える
- 議事録の種類の名前は`meeting`にする。typeは`meeting.transcript.ready`である（要件の6章の例）

### 3.4 観測の方式

| Source | 方式 | 選んだ理由 |
| --- | --- | --- |
| Gmail | Polling（`history.list`） | pushにはPub/Subのtopic、subscription、権限の設定と、毎日の`watch`の呼び直しが要る。通知は落ちうるので、Pollingはどのみち要る |
| Calendar | Polling（`syncToken`） | pushの通知には本文が無く、`events.list`はどのみち呼ぶ。チャンネルは7日で切れ、自動で延びない |
| 議事録 | Polling（Gmailの検索） | Gmailと同じ |
| Slack | Webhook（Events API） | 消されたメッセージと編集の記録は、履歴のAPIに出ない。Socket Modeは常時の接続が要り、Cronでは保てない |
| freee | Polling | 請求書、取引、口座の明細のWebhookが無い |

### 3.5 Webhookの受け口

`routes/webhook/[source].ts`で、`POST /webhook/<id>`を受ける。

1. `<id>`が、`sources`にある、Webhookで受ける種類の実体でなければ404を返す
2. Phase 2の`readTextWithin(request, 1MB)`で本文を読む。超えたら413
3. `ingest(adapter, { headers, body }, env, exec, now)`の結果を返す

- middlewareは、`POST /webhook/<id>`の`<id>`が上の実体のときだけ、Accessの確かめを飛ばす。pathは英小文字、数字、`-`だけを許し、`%`を含むpathは断る。Phase 2の15.6の、書き方を変えたpathが別のrouteに届く件を避けるためである
- 導入先のAccessには、このpathのBypassのアプリを1つ足す。手順はREADMEに書く
- `/webhook/github`は変えない。静的なrouteが`[source]`より先に当たることを、完了条件で確かめる（15章のG）

## 4. Coreの不足と、先に直すPR

Phase 1とPhase 2の形のままでは、`src/sources/`に足すだけではPhase 4のAdapterを作れない。足りないものを下の表にまとめる。どれも足すだけの変更で、いまの関数の動きは変えない。Adapterより先に、15章のBで入れる。

| 不足 | 困ること | 足すもの | 置き場 |
| --- | --- | --- | --- |
| Pollerが429と認証の失効を伝える形が無い | 失効したトークンで、間隔を伸ばしながら呼び続ける。直らない失敗と、時刻まで待つ失敗を分けられない | `PollError`（`limited`、`auth`、`config`） | `src/core/poll.ts` |
| Pollerが前の状態を読めない | `before`と、「決済済みになった」のような変わった瞬間のEventを作れない | `ctx.previous` | `src/core/poll.ts`、`src/core/store.ts` |
| 読み切れなかった分を次のtickで続ける形が無い | 初めての同期と溜まった分が、`everyMinutes`ごとにしか進まない | 戻り値の`more` | `src/core/poll.ts` |
| PollerのD1の問い合わせと外への要求を数えない | 1回のtickの枠を超えうる | `ctx.exec`、`ctx.fetch`と`cost` | `src/core/poll.ts` |
| 止めたPollerを、直したときに戻す形が無い | 人が認証の値を入れ直しても動かない | `fingerprint`と、`jobs`の4列 | `src/core/poll.ts`、`db/schema.ts` |
| Sourceが止まったことの知らせが無い | 認証が切れても、気づくまで観測が止まったままになる | `source.stopped`のEvent | `src/core/poll.ts` |
| Hookの差し込みとAIに出す値を、Sourceごとに絞る所が無い | Phase 2の6.3は、payloadの全部を宛先へ送れる | `exposeScope` | `src/core/boundary.ts`、`src/core/hooks/` |
| 外から来た本文の印が無い | 宛先とAIが、どの値を指示として読んではいけないかを知らない | 決まりの`untrusted`と、要求の`untrusted` | 同じ |
| 保持期間で消す関数が無い | 期間を過ぎた行が残り続ける | `purgeExpired` | `src/core/retention.ts` |
| Sourceの最後に受けた時刻を、表を全部読まずに引けない | `GET /api/sources`がWebhookのSourceの状態を返せない | `(source, received_at)`の索引と`lastReceived` | `db/schema.ts`、`src/core/store.ts` |

この10個を入れた後は、Sourceを足すのに`src/core/`を変えなくてよい。Webhookは`SourceAdapter`と`ingest`、Pollingは`Poller`と`runPollers`、関連は`ResourceDraft.relationSets`、境界は`Boundary`を、`src/sources/<kind>/`に書くだけになる。13章の見本で、これをテストで示す。

### 4.1 Pollerの形

Phase 2の9.3の`Poller`に、省ける欄を足す。Phase 2のwatchは書き換えずに動く。

```ts
export type PollContext = {
  // Pollerが自分の表を読み書きする。Coreが batch の回数を数え、cost.queries を超えたら投げる
  exec: Executor
  // 外への要求。Coreが回数を数え、cost.requests を超えたら投げる。転送は追わず、応答の本文を読み終えるまで10秒で切る
  fetch: (input: string, init?: RequestInit) => Promise<Response>
  // この Poller の adapter.id の Resource を、external_id で最大100件引く。1回の batch で、cost.queries に数える
  previous(externalIds: string[]): Promise<Map<string, StoredResource>>
}

export type PollResult = { observation: Observation; position: string; more?: boolean }

export class PollError extends Error {
  constructor(readonly kind: "limited" | "auth" | "config", message: string, readonly retryAt?: number) {
    super(message)
  }
}

export type Poller = {
  name: string
  everyMinutes: number
  adapter: AdapterIdentity
  // 1回の poll で使う上限。Core が結果を書く分は含まない。省くと { queries: 0, requests: 1 }
  cost?: { queries: number; requests: number }
  // 認証の値と設定から作る指紋。止まった後に変われば戻す（4.2）
  fingerprint?: string
  poll(position: string | null, now: number, ctx: PollContext): Promise<PollResult>
}
```

- Pollerは`fetch`を直接呼ばず、`ctx.fetch`を使う。Phase 4で足す`src/sources/<kind>/`の中に、`fetch(`をそのまま呼ぶ行が無いことを、テストで見る
- `ctx.fetch`は、`redirect: "manual"`と、10秒の`AbortSignal.timeout`を既定にする。転送を追うと、1回と数えた要求が何回にもなり、`authorization`が転送先へも届く。時間切れが無いと、1つのサービスが返事をしないだけで、後の段のHookの送信が止まる。`init`に書けば、そちらを使う
- `runPollers`は、`ctx.fetch`が呼ぶ関数を省ける第4引数で受け取る。省くと実行環境の`fetch`を使う
- `ctx.previous`は、`resources`を主キーで引く。100件を超えて渡したら投げる。束縛は100個までのためである。空の一覧を渡したら、D1を呼ばずに空を返し、`cost.queries`にも数えない
- Pollerは`position`に秘密の値を入れない。`position`はPhase 2の4.6の`GET /api/hooks`が返すためである

### 4.2 runPollersの動き

Phase 2の9.3の動きに、次を足す。

| 結果 | `jobs`に書くもの | 次に動く時刻 |
| --- | --- | --- |
| 成功 | `position`、`failures`を0、`last_error`をnull、`last_success_at` | 今と`everyMinutes`を足した時刻。`more`がtrueなら今にし、次のtickで動く |
| `PollError`の`limited` | `last_error` | `retryAt`。5分より前なら5分後、7日より後なら7日後にする。`failures`は増やさない |
| `PollError`の`auth`か`config` | `stopped_reason`、`stopped_at`、`stopped_fingerprint`、`last_error`。`failures`は増やさない。同じ`batch`で`source.stopped`のEventを書く（4.3） | 止める。`next_at`をnullにする |
| ほかの例外 | `failures`に1を足し、`last_error` | Phase 2の9.3のとおり、間隔を2倍ずつ1日まで伸ばす |

- `PollError`の`auth`と`config`は、直すと設定か認証の値が変わるものだけに使う。外部サービスの画面で直すもの（APIを有効にしていないなど）は、直しても指紋が変わらず、止めると戻らない。それは「ほかの例外」にして、間隔を伸ばしながら続ける
- 止まったPollerは、`fingerprint`が`stopped_fingerprint`と違えば、次のtickで戻す。`stopped_*`を消し、`next_at`を今にする。認証の値を入れ直すか、設定を直して出し直せば、それだけで戻る。戻すAPIは作らない
- `fingerprint`は、Sourceの設定と認証の値を並べた配列のJSONの、SHA-256の先頭16文字である。作る関数は`src/sources/credentials.ts`の`fingerprint`で、`registry.ts`がPollerに付ける。指紋から元の値は戻せない。`fingerprint`の無いPollerは、止まると自分では戻らない
- `last_error`は200文字で切る。Adapterは、応答の本文とトークンを`last_error`に入れない。`GET /api/sources`が返すためである
- `last_error`に文を残すのは、`PollError`と`Error`だけである。`JSON.parse`の`SyntaxError`のように実行環境が作る例外の文は、読めなかった応答の一部を含むので、名前だけを残す
- 1回のtickでPollerに使える量は、D1の問い合わせ8回と外への要求30までにする（12章）
- 始めに、登録したPollerの`jobs`の行を、主キーの1つの文でまとめて読む（1回）。期限と、止まった行の`stopped_fingerprint`は、この読みで見る
- 期限の来たPollerを`next_at`の古い順に見て、残りの量に`2 + cost.queries`と`cost.requests`が収まるものだけを動かす。2は、結果の書き込みと、それが通らなかったときに理由を書く1回である。収まらないものは飛ばし、次のtickに回す
- 動かすPollerの取り合いは、全部の文を1つの`batch`で流す（1回）。読んだ後に別のtickが取った行は0行になり、そのPollerは動かさない
- 飛ばしたPollerの行は変わらないので、次のtickでは`next_at`の古い順で先に見る。`next_at`が同じなら`updated_at`の古い順に見る。先頭のPollerは必ず枠に収まるので、同じPollerが後回しになり続けることは無い
- 止まったPollerを戻すときは、取り合いの文で`stopped_*`を消す。問い合わせは増えない
- 1つのPollerの`2 + 2 + cost.queries`か`cost.requests`が、1回のtickの量を超えるなら、D1を呼ぶ前に投げる。`cost.queries`は4までになる。テストで見る

### 4.3 Sourceが止まったことのEvent

Phase 2の7.4の`hook.stopped`と同じ形にする。

| 列 | 値 |
| --- | --- |
| source | `source` |
| type | `source.stopped` |
| dedup_key | `<sourceのid>:<stopped_at>` |
| resource_id | `source:<sourceのid>`。`resources`の行は書かない |
| occurred_at、received_at | `stopped_at` |
| after | `{"sourceId", "poller", "reason", "error"}`。`reason`は`auth`か`config`、`error`は`last_error`と同じ値 |
| before、payload、cause_execution_id、depth | null |

- `source`は、sourceの値とtypeの頭に予約する（3.2）
- 知らせるのは、このEventに当たるHookである。Phase 2の7.4の例の`trigger.event`を`source.stopped`にすれば送れる
- Webhookで受けるSourceは止まらない。署名が合わない要求を断るだけである。届いていないことは`GET /api/sources`の最後に受けた時刻で見る

### 4.4 前の状態と、最後に受けた時刻

`src/core/store.ts`に3つの関数を足す。

| 関数 | 中身 |
| --- | --- |
| `readResources(exec, source, externalIds)` | `resources`を主キーで引く。100件まで。`ctx.previous`の中身 |
| `lastReceivedStatements(sources)` | sourceごとに`SELECT received_at FROM observation_events WHERE source = ? ORDER BY received_at DESC LIMIT 1`の文を返す。流すのは呼ぶ側で、11章の`GET /api/sources`が`jobs`を読む文と同じ`batch`に並べる |
| `lastReceived(sources, results)` | 上の文の結果から、sourceごとの最後の時刻を作る。1件も受けていないsourceはnull |

`lastReceivedStatements`のために、`observation_events`に`(source, received_at)`の索引を足す。Phase 2の8.3のとおり、`max(...)`に`WHERE`を付けた文は表を全部読むので使わない。この索引は保持期間の削除（9章）にも使う。Eventを1件書くたびに、索引の行が1つ増える（12章）。

### 4.5 データ境界と未信頼の印

8章の`exposeScope`を`src/core/boundary.ts`に置き、Phase 2の`src/core/hooks/`を次のように変える。

- `HookDeps`に`boundaries: Record<string, Boundary>`を足す。鍵はsourceの値である。中身は`src/sources/boundaries.ts`の`sourceBoundaries(env)`が作り、`src/server/hook-env.ts`が入れる。`/api/hooks`の経路（`src/server/hook-api.ts`）も、`HOOK_SECRETS`のほかの値を全部渡し、Cronと同じ決まりを使う
- 15章のAは`boundaries`を省ける欄で足し、Bが`exposeScope`をつなぐときに必須に変える。決まりの無いSourceは何も出さないので、`boundaries`を入れ忘れると、動いているHookの差し込む値が消える。必須にすれば、入れ忘れを型の検査で見つけられる
- `PreparedRequest.untrusted`は省ける欄のままにする。足す前に書いた`executions.request`には無いためである
- 要求を組み立てる4つの所（`dispatch`、`prepareWaiting`、`tryHook`、`runHook`）は、`prepareWithin`を呼ぶ。`prepareWithin`は、`exposeScope`を通したscopeを`prepare`に渡す。`prepare`を直に呼ぶ所が無いことを、試験で見る
- 差し込む値が決まりで除かれたときは組み立てず、`executions.error`と`/test`の`error`に理由を書く。値が無いときと文を分ける。決まりで出さないときは「`event.payload.subject` は、source mail の決まりで出さない。出すなら、設定の sources の expose に書く」、決まりが無いときは「`event.payload.x` を出さない。source execution の境界の決まりが無い」である
- scopeの`resource`に`source`を足す。`resource.`の値の決まりを選ぶために使う。Hookの条件と差し込みには書けない
- `prepare`は、`body`の中で未信頼の値を差し込んだ位置を、JSON Pointerの一覧にして`PreparedRequest.untrusted`に入れる
- `sendDue`は、`untrusted`が空でなければ、`x-observation-untrusted`のheaderを付ける。Hookの`headers`には、この名前を書けない（Phase 2の6.3の`host`などと同じ扱い）

### 4.6 保持期間

`src/core/retention.ts`に`purgeExpired(exec, rules, now)`を置く。中身は9.3にある。

## 5. 認証

### 5.1 置き場

秘密の値は、Sourceの種類ごとに1つのsecretに置く。中は、設定の`credential`の名前を鍵にしたJSONである。

| secret | 中身 |
| --- | --- |
| `SOURCE_GOOGLE` | `{"default": {"clientId": "...", "clientSecret": "...", "refreshToken": "..."}}` |
| `SOURCE_SLACK` | `{"default": {"signingSecret": "..."}}` |
| `SOURCE_FREEE` | `{"default": {"clientId": "...", "clientSecret": "...", "refreshToken": "..."}}` |

- `env.ts`に3つを`string().optional()`で足す。値の無い導入先のデプロイを止めないためである
- Phase 2の`HOOK_SECRETS`とは分ける。Hookの`{{secret.*}}`は`HOOK_SECRETS`しか読まないので、Hookの定義からSourceの認証の値は読めない
- 1つにまとめず種類ごとに分けるのは、1つのサービスの値を入れ直すときに、ほかのサービスの値を入れ直さずに済むようにするためである。Phase 2の6.2のとおり、公開のrepoの`env.ts`に導入先ごとの名前は書けないので、名前は種類で決める
- 秘密の値は、Workerのログ、`last_error`、`position`、Eventのどれにも書かない

### 5.2 Google

比べた案。

| 軸 | (a) 自分のOAuthクライアント、Personal | (b) 自分のOAuthクライアント、External、本番、未確認 | (c) Apps Scriptから`POST /api/events` | (d) External、Testing |
| --- | --- | --- | --- | --- |
| Google側の手間 | Personal modeの画面でプロジェクトとクライアントを一度に作る。APIを2つ有効にする | 同意画面を作り、本番にする。認可のときに警告の画面を押して進む | スクリプトを作り、貼り、プロパティとトリガーを足し、認可する | (b)と同じで、本番にしない |
| こちら側の手間 | 手元の台本で更新トークンを取り、`void secret put` | 同じ | Accessのサービストークンを作り、`access.eventClients`に足して出し直す | (a)と同じ |
| 期限 | 6か月使わないとき、Gmailのスコープでパスワードを変えたとき | 同じ | 無い | 7日で切れる |
| 失効したときの見え方 | `invalid_grant`で止まり、`source.stopped`が出る | 同じ | 届かなくなるだけで、理由は見えない | 毎週止まる |
| コードの置き場 | repoの中で、`bun test`で試せる | 同じ | repoの外のApps Scriptで動き、更新は手で貼り直す | (a)と同じ |
| データ境界 | Workerで決まりどおりに絞る | 同じ | Apps Scriptが送る項目で決まる | (a)と同じ |
| 上限 | Gmailは1ユーザー1分6,000 units | 同じ | gmail.comではトリガーが1日90分、URL Fetchが1日2万回 | (a)と同じ |
| 使える人 | 作った本人のアカウントだけ。gmail.comで使えるかは確かめていない | 誰でも | 誰でも | 誰でも |

(a)を採る。(a)が使えないアカウントでは(b)を使う。どちらも、1人の導入でGoogleの確認を受けずに使え、更新トークンが7日で切れない。(c)は採らない。対応の決まり、重複の鍵、データ境界がrepoの外のコードに分かれ、失効したことがWorkerから見えないためである。(d)は毎週止まるので使わない。READMEに、Testingのままにしないことを書く。

- スコープは、Gmailと議事録が`gmail.readonly`、Calendarが`calendar.readonly`である。設定にある種類の分だけを求める。`gmail.metadata`では議事録の本文と検索の`q`が使えないので、使わない
- `scripts/google-auth.ts`が、手元の`127.0.0.1`へのリダイレクトで認可し、`access_type=offline`で更新トークンを受け取り、`SOURCE_GOOGLE`に入れるJSONを出す。`void secret put`は人が打つ
- アクセストークンは、pollのたびに`https://oauth2.googleapis.com/token`へフォームのPOSTで取る。1回の外への要求で済み、D1に置かずに済む。標準の`fetch`だけで書け、ライブラリは足さない
- トークンのエンドポイントが`invalid_grant`を返したら`PollError`の`auth`、429か5xxなら`limited`か一時的なエラーにする
- 失効は、`source.stopped`のEventと`GET /api/sources`の`stoppedReason`で見える。入れ直すと、指紋が変わって戻る（4.2）

### 5.3 Slack

- 使う値はSigning Secretだけである。Web APIを呼ばないので、Botのトークンは要らない
- アプリは、repoに置くmanifestの雛形（`docs/sources/slack-manifest.yml`）から、自分のワークスペースにだけ作る。自分のorgの外に入れないので、Marketplaceの外のアプリの上限の対象にならない（2章）
- アプリを1つのワークスペースにだけ入れることを前提にする。設定の`workspace`はURLを作るためのサブドメインで、eventにあるのは`team_id`なので、照らせない。記録するかは、署名と`channels`の一致で決める。`docs/sources/slack*.md`にも書く（#51）
- Signing Secretに期限は無い。作り直して入れ直さなかったときは、全部の要求が401になる。Slackは送り直し、続けば購読を止めて作った人にメールを送る。こちらでは`GET /api/sources`の最後に受けた時刻が古くなる

### 5.4 freee

freeeの更新トークンは1回しか使えない。使うたびに新しい値が返るので、secretに置いた値は1回目の更新で使えなくなる。Workerはsecretを書き換えられないので、新しい値はD1に置く。

`source_credentials`の表を足す。

| 列 | 型 | 中身 |
| --- | --- | --- |
| name | text、主キー | `<種類>:<credentialの名前>`。例`freee:default` |
| version | integer NOT NULL | 書くたびに1を足す |
| secret_fingerprint | text NOT NULL | 元にしたsecretの値の指紋（4.2と同じ作り方） |
| ciphertext | text NOT NULL | `{"refreshToken", "accessToken", "accessExpiresAt"}`のAES-GCMの暗号文（base64） |
| iv | text NOT NULL | 暗号の初期値（base64） |
| updated_at | integer NOT NULL | |

- 鍵は、そのcredentialの`clientSecret`からHKDF（SHA-256）で作る。新しいsecretは要らない。D1の写しだけが漏れても、更新トークンは読めない。`clientSecret`を作り直したときは、どのみち認可し直すので、読めなくなってよい
- pollの始めに行を読む（D1を1回）。行が無いか、`secret_fingerprint`がいまのsecretの指紋と違えば、secretの`refreshToken`を使う。入れ直した値を優先するためである
- アクセストークンが5分以上残っていれば、それを使う。残っていなければ、次の順で更新する（#52）
  1. 同じ更新トークンのまま、`accessToken`を空、`accessExpiresAt`を3分後にして行を書く。「使用中」の印である。書けなければ、更新トークンは使わない
  2. トークンのエンドポイントを呼ぶ。応答を受け損ねると新しい更新トークンを失うので、この要求だけは20秒まで待つ
  3. 新しい値を、応答を受けたらすぐ書く。書けなければ、もう1回だけ書く
- 更新したpollは取引を読まず、`more`で次のtickに回す。次のtickは、D1から読み直した値を使う。読み取りを分けると、印と書き直しを入れてもD1の問い合わせが4回に収まる
- 書く文は、読んだ`version`のときだけ書き換える。印の文が0行なら、ほかのtickが先に印を付けているので、更新トークンを使わずに次のtickに回す。印の付いた行を読んだときも同じである
- 印を付けた後、使う前に止まることがある。3分を過ぎた印は無かったものとし、残っている更新トークンでもう1度試す。3分は、D1の問い合わせの上限（30秒）の3回と、要求の20秒より長い
- 更新が`invalid_grant`を返したら、行を1回だけ読み直す。自分の印から版が進んでいれば、ほかのtickが更新を終えているので止めない。進んでいなければ`auth`で止める
- 更新トークンを失うのは、freeeが新しい値を返してから、D1に書き終えるまでに止まったときと、書き込みが2回とも失敗したときである。次の更新が`invalid_grant`になって`auth`で止まり、認可し直すことが`last_error`に出る
- 期限の残ったアクセストークンが401（`expired_access_token`か`invalid_access_token`）で断られたら、1時間以上前に取ったものなら行の期限を0にし、次のpollで取り直す。取ったばかりなら、取り直しても同じなので何もしない。どちらもふつうの失敗にして、間隔を伸ばす。更新だけのpollは成功として数えるので、断られ続けると、更新のたびに間隔が30分へ戻る。それでも1日の要求は30回、更新は10回までに収まる
- 問い合わせは、更新するpollで、読む、印を書く、書く、書き直すか読み直すの4回まで、読み取るpollで、読む、`ctx.previous`、期限を0にするの3回までである。`cost.queries`は4にする
- 更新は6時間に1回ほどになる。2026-12-15からトークンのエンドポイントにも429があるので、pollのたびに更新しない
- 更新トークンの期限（90日）は、6時間ごとの更新で延び続ける。読んだ文書の範囲では、90日は発行から数える
- `auth`で止まったら、人が`scripts/freee-auth.ts`で認可し直し、`SOURCE_FREEE`を入れ直す。指紋が変わって戻る

### 5.5 失効したときの見え方

| Source | 失効の例 | Workerが受ける応答 | 見え方 |
| --- | --- | --- | --- |
| Gmail、Calendar、議事録 | アクセスの取り消し、パスワードの変更、6か月の未使用 | トークンのエンドポイントの`invalid_grant` | `source.stopped`（`auth`）、`GET /api/sources`の`stopped` |
| freee | 更新トークンの保存の失敗、アプリの削除 | 401の`invalid_grant` | 同じ |
| Slack | Signing Secretの作り直し | 届いた要求の署名が合わない | Workerは401を返す。最後に受けた時刻が古くなる |
| Gmail、Calendar、議事録 | 認可のときに許したスコープが足りない | 403の`insufficientPermissions` | `source.stopped`（`auth`） |
| Gmail、Calendar、議事録 | Googleの側でAPIを有効にしていない | 403のほかの理由 | 止めない。間隔を伸ばして続け、理由が`last_error`に残る（4.2） |
| どれも | 設定の値が読めない、secretに`credential`の名前が無い | Adapterが`config`と決めたもの | `source.stopped`（`config`） |
| Calendar | 設定のカレンダーが無いか、共有されていない | 404 | 止めない。Googleの側で共有を直すと、指紋が変わらないまま戻る必要があるため（#53） |

## 6. Eventのtypeと重複の鍵の決まり

- typeは、Phase 1の6.1のとおり`<種類>.<Resourceのtype>.<動き>`にする。Resourceに結びつかないEvent（同期のやり直しなど）は`<種類>.sync.<動き>`にする
- 重複の鍵は、外部サービスが付けた変わらないidと、変化を表す値から作る。届き方（Webhook、Polling、やり直しの全件の取り直し）にかかわらず、同じ変化から同じ鍵ができるようにする。後から取りこぼしを埋める道を足しても、二重に積まないためである
- 鍵とexternal_idの形は、後から変えない。変えると、変える前と後の同じ変化が別のEventになり、Hookが2回動く。`(source, dedup_key)`の一意の索引は、形が違う鍵を止めないためである
- Resourceの`updatedAt`には、外部サービスの更新時刻を使う。無いときは、変化を見つけたpollの時刻を使う

## 7. Sourceごとの観測

各表の「既定で出す」は、Hookの差し込みとAIに渡す値の既定である。「未信頼」は、送り手か第三者が書ける値である。どちらも8章で使う。

### 7.1 Gmail

| 項目 | 決めた形 |
| --- | --- |
| 方式と間隔 | Polling。既定5分、下限5分 |
| 取得範囲 | `labels`（ラベルのid、1〜3個）。必ず書く |
| Resource | type `thread`。external_idはスレッドのid。titleは最後のメッセージの件名。urlは`https://mail.google.com/mail/#all/<スレッドのid>`。stateは`received`（最後がほかの人から）か`sent`（最後が自分から） |
| Event | `gmail.thread.received`、`gmail.thread.sent`、`gmail.sync.reset` |
| 重複の鍵 | `<メッセージのid>:received`、`<メッセージのid>:sent`、`reset:<古いhistoryId>` |
| before、after | beforeはnull。afterは`{"subject", "from", "direction"}` |
| 初めて | `getProfile`の`historyId`を位置に覚え、Eventを作らない |

ResourceをメッセージでなくスレッドにするのはREQ-10の「3日以上返信がない」を表すためである。`gmail.thread.received`に`delayMinutes`を付け、`resource.state`が`received`のままかを見れば書ける。typeの真ん中は、Phase 1の6.1に合わせてResourceのtypeの`thread`にする。要件の6章の例`gmail.email.received`とは名前が違う（16.2）。

1回のpollの手順。

1. アクセストークンを取る
2. `labels`のそれぞれについて、`history.list`を`startHistoryId`、`labelId`、`historyTypes=messageAdded`、`maxResults=100`で1ページずつ呼ぶ。`labels`を最後のページまで読んでから、`SENT`を同じように読む。返信の元のメールを、返信より先に見つけるためである
3. 見つけたメッセージのidを、`SENT`だけで見つけたかの印を付けて`position`の`pending`に足す。`pending`は500件までにし、超えそうなら`history`を読み進めない
4. `pending`の先頭から順に見る。`SENT`だけで見つけたものは、スレッドのidで`ctx.previous`を引く。観測済みのスレッドでも、同じpollで残すスレッドでもなければ、`messages.get`を呼ばずに捨てる。自分が送ったメールの全部は読まない
5. 残ったものを10件まで、`messages.get`の`format=metadata`で読む。headerは`From`、`To`、`Cc`、`Subject`、`Date`、`Message-ID`、`In-Reply-To`、`List-Id`だけを求める。404と下書きは捨てる
6. `pending`か次のページが残れば`more`をtrueにする。どの流れも最後まで読めたら、その間に受けた`historyId`のうち最小の値を次の位置にする。後の応答の値を使うと、先に読んだラベルへその間に届いたメールが落ちる

| path | 残す | 既定で出す | 未信頼 |
| --- | --- | --- | --- |
| `event.payload.messageId`、`threadId`、`labelIds`、`internalDate`、`direction`、`event.after.direction` | 残す | 出す | いいえ |
| `event.after.oldHistoryId`、`newHistoryId`、`added`、`truncated`（gmail.sync.resetの位置と件数） | 残す | 出す | いいえ |
| `resource.url` | 残す | 出す | いいえ |
| `event.payload.subject`、`event.after.subject`、`resource.title` | 残す | 出さない | はい |
| `event.payload.from`、`to`、`cc`、`event.after.from`、`event.actor` | 残す | 出さない | はい |
| `event.payload.rfc822MessageId`、`inReplyTo`、`listId` | 残す | 出さない | はい |
| `resource.data`の`lastMessageId`、`labelIds` | 残す | 出す | いいえ |
| 本文、snippet、添付 | 残さない | | |

- 取りこぼし: `history.list`が404か400を返したら、残りの`history.list`と`messages.get`を呼ばない。新しい位置を`getProfile`で取ってから、`labels`のそれぞれと`SENT`を、`messages.list`の`q=newer_than:<最後に成功してからの日数+1>d`で100件まで読み、`pending`に足す。足したものがあれば`more`をtrueにする。位置を先に取るのは、検索との間に届いたメールを落とさないためである
- 取り直しのpollの外への要求は、トークン1、`history.list`4まで、`getProfile`1、`messages.list`4までで、10までになる
- 取り直しで足したメールは、最後に成功した時刻の1時間前か、観測を始めた時刻の、新しいほうより後に届いたものだけをEventにする。重複の鍵がメッセージのidなので、重なった分は二重にならない。足した分を読み終えるまで、`history.list`には戻らない
- `gmail.sync.reset`のEventの`after`に、古い位置、新しい位置、足した件数、100件で切ったかを書く
- `labels`のラベルが検索でも使えなければ`config`で止める。`history.list`の400だけでは、ラベルと位置のどちらが使えないかが分からない
- 遅れ: 届いてから最大で間隔とtickの分（約6分）
- 429: 429と、403の`rateLimitExceeded`、`userRateLimitExceeded`と、1日の上限（`dailyLimitExceeded`、`quotaExceeded`）は`limited`にする。`Retry-After`が無ければ、前の3つは5分後、1日の上限は1時間後にする
- 1日の回数: 5分おきの288回に、トークン1回と`history.list`2回（`INBOX`と`SENT`）。1日100通なら`messages.get`が100回。合わせて約960回で、unitsは約3,200である。上限は1分6,000 unitsなので、1回のpollの最大（約216 units）でも届かない

### 7.2 Google Calendar

| 項目 | 決めた形 |
| --- | --- |
| 方式と間隔 | Polling。既定5分、下限5分 |
| 取得範囲 | `calendars`（カレンダーのid、1〜5個）。必ず書く。`primary`は断る。後で実際のidに書き換えると、Resourceのidが変わるためである |
| 種類ごとのキー | `minutesSource`（省ける）。議事録の実体のid。10章の関連に使う |
| Resource | type `event`。external_idは`<カレンダーのid>/<予定のid>`。titleは`summary`、urlは`htmlLink`、stateは`status`（`confirmed`、`tentative`、`cancelled`）。createdAtは`created`、updatedAtは`updated` |
| Event | `gcal.event.created`、`gcal.event.updated`、`gcal.event.cancelled`、`gcal.event.started`、`gcal.event.ended`、`gcal.sync.reset` |
| 重複の鍵 | created、updated、cancelledは`<カレンダーのid>/<予定のid>:<updated>`。`<updated>`は、UTCのISO 8601のミリ秒まで（`2026-12-17T01:02:03.456Z`）にそろえる。`updated`が無い予定では`<カレンダーのid>/<予定のid>:after:<前の行のupdatedAt>`にし、前の行も無ければ最後を`none`にする。startedは`<カレンダーのid>/<回のid>:started:<開始のミリ秒>`、endedは同じ形で`ended`。resetは`<カレンダーのid>:reset:<前に読み終えた同期の時刻のミリ秒>`。今の時刻にすると、tickが重なったときに2つできるためである |
| before、after | `ctx.previous`に前の行があれば、`summary`、`start`、`end`、`status`、`attendeeCount`のうち変わったものを、beforeとafterに入れる。前の行が無ければ、beforeはnull、afterは5つの全部。同じ時刻を別の時刻の帯で書いただけなら、変わったものに数えない |
| 初めて | 全体を取り、観測を始める前からある予定と変更からEventを作らない。取り終えるまでに何回ものtickがかかるので、その間に変わった予定は、観測を始めた後の変更としてEventにする |

createdとupdatedの分け方。次の全部に当たればcreated、それ以外はupdatedにする。

- 前の行が無い
- `created`が、このカレンダーの観測を始めた時刻（`position`の`since`）より後である。前の行の有無だけで分けると、始める前からある予定の初めての変更がcreatedになるためである
- `created`が、保持期間の始まりより後である。それより古い予定は、行が保持期間で消えただけかもしれない
- `recurringEventId`が無い。繰り返しの予定の1回だけを変えたときは、その回が初めて届くためである

`since`と、前に読み終えた時刻は、カレンダーごとに持つ。後から設定に足したカレンダーでも、前からある予定からEventを作らないためである。

取り消した予定は、`id`しか入っていないことがある。

- 足りない題、時刻、人数は、前の行から引き継ぐ
- `updatedAt`が無ければ、変化を見つけたpollの時刻にする
- 前の行が取り消し済みなら、Eventを作らない

1回のpollの手順。

1. アクセストークンを取る
2. カレンダーを順に、`events.list`を`syncToken`（全体を取っている間は`pageToken`）、`showDeleted=true`、`singleEvents=false`、`maxResults=100`で1ページ呼ぶ。変わった予定が合わせて100件に届いたら、残りのカレンダーは次のpollに回す。合わせて100件を超えるページは捨て、次のpollの先頭で読み直す。`maxResults`を残りの数に減らさないのは、同期のガイドが、最初の取得と差分で同じ引数を使うよう求めているためである。読み始めて35秒を過ぎたときも、残りを次のpollに回す。次のページか残りのカレンダーがあれば`more`をtrueにする
3. 変わった予定のidで`ctx.previous`を1回引く。2の決まりで100件を超えない
4. カレンダーごとに、`events.list`を`singleEvents=true`、`timeMin=<前に見た時刻>`、`timeMax=<今>`、`maxResults=100`で1ページ呼ぶ。開始か終わりがこの間に入る回から、startedとendedを作る。終日の予定と、自分が断った予定は除く。前に見た時刻は、24時間より前なら24時間前にする。Phase 2の5.5で24時間を過ぎたEventは送らないので、それより古い分は作らない
   - この手順は、そのpollで差分を最後のページまで読み終えたカレンダーだけで行う。回のResourceを差分より先に書くと、次の差分で、変わる前の値が失われるためである。同じ理由で、要求は2より先に送り、差分が残ったときは結果を捨てる
   - 次のページがあれば、同じ`timeMin`と`timeMax`で次のtickに続け、最後のページまで「前に見た時刻」を進めない
   - `timeMin`と`timeMax`は、その時刻ちょうどを含まず、ミリ秒を無視する。`timeMin`を1秒前にして呼び、開始と終わりが間に入るかはAdapterが見る
5. 3と4で見た予定のResourceを書く

startedとendedは、その回のResourceに付ける。`singleEvents=true`が返す1回ごとのidを、回のidと呼ぶ。

- 繰り返さない予定では、回のidは予定のidと同じである。startedとendedは、2の同期で書いたResourceに付く
- 繰り返しの予定では、回ごとに`<カレンダーのid>/<回のid>`のResourceを4で書く。元の予定の`<カレンダーのid>/<recurringEventId>`へ、type `instance_of`、origin `gcal.recurrence`の関連を書く。`recurringEventId`は予定のデータにある値なので、推測ではない
- 繰り返しの予定の1回だけを変えたときは、同期の応答に、`recurringEventId`を持つ別の予定として届く。この予定にも同じ関連を書く
- 元の予定に付けない理由は2つある。回ごとに題や時刻を変えられること、元の予定のResourceは変化が無ければ書き直さず、保持期間で先に消えうること（9.3）である

全体を取るとき。

- 初めてのときと、410（`fullSyncRequired`）のときに、`syncToken`無しで全体を取る。1回のpollで1ページずつ進め、最後のページの`nextSyncToken`を覚える
- Resourceは、終わりが30日前より後の予定と、繰り返しの元の予定だけを書く。何年分もの古い予定で、書く行を増やさないためである
- 410のときは、`updated`が前に読み終えた時刻の1時間前より後で、前の行より新しい予定のEventを作る。全体を取り直す間に起きた変化を落とさないためである。重複の鍵が`updated`を含むので、取り直す前に積んだ分とは重ならない。`gcal.sync.reset`のEventも書く。前の行と同じ版のResourceは書き直さない
- 410を受けたpollでは取り直しを始めず、`more`で次のtickに回す。外への要求の数を超えないためである
- 続きのページが400か410で断られたら、1ページ目から読み直す。断られ続けたときに毎分読み直さないよう、次の間隔まで待つ

繰り返しの予定で、1つの変更からEventが増えないようにする決まり。

- 同期は`singleEvents=false`で読むので、元の予定の変更は1件で届く
- 1回だけを変えたか取り消した予定が届き、前の行が無く、`updated`が前に読み終えた時刻の1時間前より前なら、Eventを作らない。`updated`が無ければ、その回が30日より前のときに作らない。元の予定の変更と一緒に、前からある分が届いたときのためである
- 元の予定の取り消しと、その回の取り消しが同じページで届いたら、Eventは元の予定の1つだけにする
- 空き時間だけを読める権限（応答の`accessRole`が`freeBusyReader`）では、`singleEvents`がtrueのように動き、期限の無い繰り返しが全部の回に広がって届く（[繰り返しの予定のガイド](https://developers.google.com/workspace/calendar/api/guides/recurringevents)）。この権限のカレンダーは、ふつうの失敗にする

| path | 残す | 既定で出す | 未信頼 |
| --- | --- | --- | --- |
| `event.payload.calendarId`、`eventId`、`recurringEventId`、`status`、`start`、`end`、`allDay`、`selfResponse`、`attendeeCount`、`hasConference` | 残す | 出す | いいえ |
| `event.before`と`event.after`の`start`、`end`、`status`、`attendeeCount` | 残す | 出す | いいえ |
| `resource.url`（`htmlLink`） | 残す | 出す | いいえ |
| `resource.title`、`event.payload.summary`、`event.before.summary`、`event.after.summary` | 残す | 出さない | はい |
| `event.payload.location` | 残す | 出さない | はい |
| `event.payload.organizer`、`attendees`（メールと返事、50人まで） | 残す | 出さない | はい |
| `event.payload.conferenceId`、`hangoutLink` | 残す | 出さない | いいえ |
| `event.payload.attachments`（`fileId`、`title`、`mimeType`） | 残す | 出さない | `title`だけはい |
| `description` | 残さない | | |

- `fields`で上の項目だけを頼む。`description`はWorkerにも届かない
- `resource.data`には、`event.payload`の既定で出す項目だけを残す
- 予定の題、場所、参加者は、招待を送った人が書けるので未信頼にする。会議のリンクは、知っている人が入れるので既定では出さない
- 取りこぼし: 410のときは上のとおり埋める。startedとendedは、Pollerが24時間を超えて止まると、その分を作らない
- 遅れ: 最大で約6分。startedとendedも同じだけ遅れる
- 429: 403と429の`usageLimits`（`rateLimitExceeded`）は5分後の`limited`、403の`quotaExceeded`は1時間後の`limited`にする
- 止める失敗: スコープの不足の403は`auth`にする。404と401と、APIを有効にしていない403は、ふつうの失敗にして間隔を伸ばす。止めると、Googleの側で直しても指紋が変わらず、戻らないためである。失効は、次のアクセストークンの取得の`invalid_grant`で分かる
- 1日の回数: カレンダー2つなら、288回に、トークン1回と`events.list`4回。約1,440回である。上限は1ユーザー1分600回である

### 7.3 議事録

| 項目 | 決めた形 |
| --- | --- |
| 方式と間隔 | Polling（Gmailの検索）。既定10分、下限5分 |
| 取得範囲 | `senders`（議事録のメールの送り主のアドレス、1〜10個）。必ず書く。`subjectIncludes`（件名に含む文字列）は省ける |
| Resource | type `transcript`。external_idは、本文にGoogleドキュメントのリンクがあれば`doc/<文書のid>`、無ければ`mail/<メッセージのid>`。titleは件名、urlは文書かメールのリンク、stateは`ready` |
| Event | `meeting.transcript.ready` |
| 重複の鍵 | `<メッセージのid>` |
| before、after | beforeはnull。afterは`{"title"}` |
| 初めて | 2日分を検索し、見たidを覚えるだけで、Eventを作らない。観測を始めた時刻より前に届いたメールからは、後で見つけてもEventを作らない |

`senders`を必ず書かせるのは、どのサービスの公式文書も送り主のアドレスを書いていないためである（2章）。導入する人は、届いた1通のheaderから写す。READMEにその手順を書く。

1回のpollの手順。

1. アクセストークンを取る
2. `messages.list`を`q=from:(<senders>をORでつないだもの) newer_than:<n>d`と`maxResults=50`で呼ぶ。`n`はふだん2で、最後に成功してから1日を超えていれば、日数を切り上げて1を足した値（30まで）にする。続きのページがあれば`more`で読む
3. `position`の`seen`に無いidを、`messages.get`の`format=metadata`で`From`と`Subject`だけ読む。検索の`from:`は表示名にも当たるので、`From`のアドレスが`senders`のどれかと同じで、件名が`subjectIncludes`に合うものだけを残す
4. 残ったものだけを`format=full`で読む。`messages.get`は合わせて5件までにし、残りは`more`で次のtickに回す。1通に2回使うので、1回のpollで2通までになる
5. 本文は`text/plain`の部分を使い、無ければ`text/html`からタグを除く。base64urlを戻し、UTF-8で64KBまでにする。超えたら切って`truncated`をtrueにする。応答が2MBを超えるか読めないメールは、`text`を空、`truncated`をtrueにして残す。1通のために後の議事録を止めないためである
6. 本文かリンク先にある最初の`https://docs.google.com/document/d/<id>`を文書のidにする。`documentUrl`は本文から写さず、idから作る。既定でHookに出す値に、送り手の書いた文字を入れないためである
7. 本文のURLが観測しているissueかPRを指せば、関連（10.2）を50件まで書く
8. `seen`には、届いてから`n+1`日までのidだけを、新しいほうから500件まで残す

| path | 残す | 既定で出す | 未信頼 |
| --- | --- | --- | --- |
| `event.payload.messageId`、`threadId`、`receivedAt`、`documentId`、`documentUrl`、`truncated` | 残す | 出す | いいえ |
| `resource.url` | 残す | 出す | いいえ |
| `event.payload.subject`、`event.after.title`、`resource.title` | 残す | 出さない | はい |
| `event.payload.from`、`event.actor` | 残す | 出さない | はい |
| `event.payload.text`（本文） | 残す | 出さない | はい |
| 添付 | 残さない | | |

- 本文はメールに入った要約と次の作業で、文字起こしの全文ではない。全文はGoogleドキュメントにあり、読むにはDriveのスコープが要る（16.2）
- 要件の14章の例`{{event.payload.transcript}}`は、この設計では`{{event.payload.text}}`になる。本文を出すには、設定の`expose`に`event.payload.text`を書く
- 取りこぼし: 2日より長く止まったときは、止まっていた日数まで検索を広げる。30日を超えた分は読まない
- 遅れ: サービスがメールを送るまでの時間（Firefliesは10分以内、Otterは2時間以内と書かれている。MeetとZoomは書かれていない）に、最大で約11分を足した時間
- 429: Gmailと同じ
- 1日の回数: 10分おきの144回に、トークン1回と`messages.list`1回。議事録が1日3通なら`messages.get`が3回。約290回で、unitsは約900である

### 7.4 Slack

| 項目 | 決めた形 |
| --- | --- |
| 方式 | Webhook（Events API）。`POST /webhook/<id>` |
| 取得範囲 | `channels`（チャンネルのid、1〜50個）。必ず書く。ほかのチャンネルのeventは、200を返して書かない。DMは購読しない |
| 種類ごとのキー | `workspace`（URLを作るためのワークスペースのサブドメイン）、`includeBots`（既定false） |
| Resource | type `message`。external_idは`<チャンネルのid>/<ts>`。titleはnull。urlは`https://<workspace>.slack.com/archives/<チャンネル>/p<tsから.を除いた値>`。stateは`posted`、`edited`、`deleted`。updatedAtは、受けた変化の時刻（`event_ts`か`edited.ts`） |
| Event | `slack.message.received`、`slack.message.edited`、`slack.message.deleted`、`slack.delivery.rate_limited` |
| 重複の鍵 | `<チャンネル>/<ts>:received`、`<チャンネル>/<ts>:edited:<edited.ts>`、`<チャンネル>/<ts>:deleted`、`rate_limited:<minute_rate_limited>` |
| before、after | beforeはnull。afterは`{"state"}` |
| 初めて | 購読を始めた後のeventだけを受ける |

重複の鍵に`event_id`を使わないのは、送り直しで`event_id`が同じかを文書が書いていないためである。メッセージの`ts`はチャンネルの中で一意なので、送り直しでも、後から履歴のAPIで埋める道を足しても、同じ鍵になる。`event_id`はpayloadに残す。

`accept`の断る順番。

1. 503。`SOURCE_SLACK`に、このSourceの`credential`の値が無い
2. 401。`X-Slack-Request-Timestamp`が無いか、今と5分を超えてずれている
3. 401。`X-Slack-Signature`が、`v0:<timestamp>:<本文>`のHMAC-SHA256と合わない。`v0=`の後の16進をバイトに戻し、`crypto.subtle.verify("HMAC", ...)`で比べる。標準のWeb Cryptoだけで書け、WorkersとBunの両方で動く
4. 400。JSONでない
5. `type`が`url_verification`なら、`Rejection`の形で200と`{"challenge": ...}`を返す。何も書かない。`Rejection`は`{ status, body }`で、`ingest`はそのまま応答にするので、`ingest`を変えずに済む

`normalize`の扱い。

| 届いたもの | 扱い |
| --- | --- |
| `message`で、subtypeが無い、`thread_broadcast`、`file_share`、`me_message` | received |
| `message`の`bot_message`か、`bot_id`を持つもの | `includeBots`がtrueのときだけreceived |
| `message_changed`で、`message.edited`があるもの | edited。Resourceの本文を編集後の値にする |
| `message_changed`で、`message.edited`が無いもの | 書かない。重複の鍵を作る値が無い。人が本文を直したときは`edited`が付くと見ている（17章） |
| `message_deleted` | deleted。Resourceの`data.text`を消す |
| `channel_join`などほかのsubtype | 書かない |
| `app_rate_limited` | `slack.delivery.rate_limited`。上限で配送が止まったことを残す |

| path | 残す | 既定で出す | 未信頼 |
| --- | --- | --- | --- |
| `event.payload.channel`、`ts`、`threadTs`、`subtype`、`eventId`、`eventTime`、`user`、`botId`、`event.actor`、`event.after.state` | 残す | 出す | いいえ |
| `resource.url` | 残す | 出す | いいえ |
| `event.payload.text`、`resource.data.text` | 残す | 出さない | はい |
| 添付のファイル、リアクション | 残さない | | |

- `user`はSlackのユーザーのidで、名前ではない。名前を引くにはWeb APIとBotのトークンが要るので、Phase 4では引かない
- 取りこぼし: Workerが3回の送り直し（約6分）の間ずっと応答しなければ、そのeventは届かない。Phase 4では埋めない。Slackのアプリの設定のDelayed Eventsを有効にすると、24時間まで送り直す。READMEで勧める
- 遅れ: 数秒
- 429: こちらから呼ばないので無い。Slackからの配送が1時間30,000件を超えたら`slack.delivery.rate_limited`が残る
- 1日の回数: 外への要求は0。受ける要求は観測するチャンネルの投稿の数である
- 応答は3秒以内に返す。`ingest`はD1の`batch`1回で、Phase 1の5.4と同じく応答の前に書く

### 7.5 freee

| 項目 | 決めた形 |
| --- | --- |
| 方式と間隔 | Polling。既定15分、下限15分 |
| 取得範囲 | `companyId`（事業所のid）。必ず書く。`lookbackDays`（未決済の取引を見る日数、既定180） |
| Resource | type `deal`（収入の取引）。external_idは`<事業所のid>/deal/<取引のid>`。type `wallet_txn`（入金の明細）。external_idは`<事業所のid>/wallet_txn/<明細のid>`。どちらもtitleとurlはnull |
| Event | `freee.deal.unsettled`、`freee.deal.settled`、`freee.deal.removed`、`freee.wallet_txn.received` |
| 重複の鍵 | 取引は`<事業所>/deal/<取引のid>:<動き>:<回数>`。回数は、前の行の`data.transitions`に1を足した値。明細は`<事業所>/wallet_txn/<明細のid>:received` |
| before、after | settledは、beforeが`{"status": "unsettled", "dueAmount"}`、afterが`{"status": "settled", "dueAmount": 0, "paymentDate"}`。unsettledは、beforeが前の状態かnull、afterが`{"status", "amount", "dueAmount", "dueDate"}`。removedは、beforeがsettledと同じ、afterが`{"status": "removed"}`。明細は、どちらもnull |
| 初めて | 未決済の取引のidの集まりと、7日分の明細のidを覚え、EventもResourceも作らない。そのため、前からあった取引が決済済みになったときのbeforeはnullになる |

freeeの一覧には更新時刻が無い（2章）。そのため、状態で絞った一覧を毎回取り、前回のidの集まりと比べて変化を作る。

1回のpollの手順。

1. その日に送った要求の数を見て、日割りの量を超えていれば`limited`にする（下の「1日の回数」）
2. `source_credentials`を読み、要ればトークンを更新する（5.4）。更新したら、このpollは終わる
3. 口座の明細を`entry_side=income`、`start_date=<7日前>`、`sort_type=created_at_desc`、`limit=100`で1ページ読み、覚えていないidをreceivedにする。既定の並びは取引日の降順で、100件を超えると、日付の古い明細が1ページ目に出ないためである。前に読み終えたときのいちばん新しい明細がページに無ければ、続きの`offset`と`start_date`を`position`に持って`more`にする。途中で日本時間の0時を越えても、読み終えるまで同じ`start_date`を使う。読む間に増えた明細は後ろへずれるだけで、飛ばない
4. 取引の一覧を`type=income`、`status=unsettled`、`start_issue_date=<lookbackDays日前>`、`limit=100`で読む。5ページ（500件）までにする。`meta.total_count`が500を超えたら`config`で止める。`lookbackDays`を短くするよう`last_error`に書く。黙って切ると、切った分がsettledとして読まれるためである
5. 前回の集まりに無いidは、unsettledにする。1回のpollで95件までにし、超えた分は次の一覧で見つけ直す。次の2つはunsettledにしない
   - 発生日が、前回の一覧の初めの日より前のもの。`lookbackDays`を伸ばしたときに、前からある取引でEventを作らないためである
   - 前の行の`state`が`unsettled`のもの。状態は変わっていない
6. 前回の集まりにあって今回無いidは、`GET /api/1/deals/{id}`で1件ずつ読む。1回のpollで5件までにし、残りは`position`に持って`more`にする。残りがある間は、一覧を読み直さない。`settled`ならsettled、freeeのJSONの404ならremovedにする。未決済のままで発生日が範囲の中なら、ページの境目で飛んだとみて集まりに戻す。範囲の外に出ていれば、集まりから外すだけにする
7. 5と6のidで`ctx.previous`を引き、`data.transitions`を読んで重複の鍵を作る

日付は日本時間で数える。`companyId`を変えたら、初めてと同じに扱う。

重複の鍵に回数を入れるのは、同じ取引が決済済みから未決済に戻り、また決済済みになることがあるためである。回数はD1の前の行から決めるので、結果の`batch`が失敗して次のpollで同じ変化を見つけ直しても、同じ鍵になる。pollの時刻を鍵に入れると、見つけ直すたびに別のEventになる。

未決済のまま保持期間を過ぎた取引は、Resourceが先に消える。`lookbackDays`の既定180日は、`retentionDays`の既定90日より長いためである。その取引が後で決済済みになると、回数は1から数え直し、beforeはnullになる。重複の鍵は重ならない。9.3の消し方では、そのSourceの期間を過ぎたEventが残っている間はResourceを消さないので、Resourceが消えたときには、同じ取引の前の鍵のEventも消えている。

| path | 残す | 既定で出す | 未信頼 |
| --- | --- | --- | --- |
| 取引の`event.payload.dealId`、`companyId`、`status`、`issueDate`、`dueDate`、`paymentDate` | 残す | 出す | いいえ |
| 取引の`event.before`の`status`、`dueDate` | 残す | 出す | いいえ |
| 取引の`event.after`の`status`、`dueDate`、`paymentDate` | 残す | 出す | いいえ |
| 取引の`event.payload.amount`、`dueAmount`、`partnerId`、`refNumber` | 残す | 出さない | いいえ |
| 取引の`event.before`の`amount`、`dueAmount` | 残す | 出さない | いいえ |
| 取引の`event.after`の`amount`、`dueAmount` | 残す | 出さない | いいえ |
| 取引の`resource.data`の`amount`、`dueAmount`、`dueDate`、`transitions` | 残す | 出さない | いいえ |
| 明細の`event.payload.txnId`、`date` | 残す | 出す | いいえ |
| 明細の`event.payload.walletableType`、`walletableId` | 残す | 出さない | いいえ |
| 明細の`event.payload.description`（振込人の名前など） | 残す | 出さない | はい |
| 取引先の名前、品目、備考、口座の残高 | 残さない | | |

明細の`amount`と`status`は、取引と同じpathなので、表の上の行に従う。金額と口座は既定で出さない。後から`expose`で出せるが、送った値は取り戻せないためである（#52）。

- `freee.invoice.paid`（要件の6章の例）は、Phase 4では作らない。freee請求書の`payment_status`の`settled`は「決済済み」で、銀行の入金の消し込みで変わるかを文書が書いていない。請求書をどの製品で作るかで、読むAPIも変わる（16.2）
- 取りこぼし: 15分の間に未決済から決済済みになり、また未決済に戻った取引は見えない
- 遅れ: 最大で約16分
- 429: 429は`x-ratelimit-reset`の時刻まで`limited`、403の過度のアクセスは10分後の`limited`にする。トークンのエンドポイントの429も`limited`にし、`auth`にはしない
- 1日の回数: 15分おきの96回に、取引の一覧1〜2回と明細1回。決済が1日10件なら詳細が10回、トークンの更新が4回。約300回で、1日の上限の3,000回の1割である
- 1日の上限: `more`が続くと毎分12回まで送るので、日本時間の日付ごとに送った数を`position`に持ち、1日1,400回までにする。700回までは1日の初めから使え、残りの700回は時刻に比例して使えるようになる。超えそうなら、使える時刻まで`limited`で待つ。freeeが何時に数え直すか、日本時間かは、文書に書かれていない。どの時刻から24時間を数えても、またぐ2日の合計が2,800回までに収まるようにした。トークンの要求と、失敗したpollの要求は数えない。失敗すると間隔が伸びる。過度のアクセスの403が1日続いても、1つ目の要求で断られて10分おきに144回で、残りの200回に収まる

### 7.6 一覧

| Source | 方式 | 既定の間隔 | Resource | Event |
| --- | --- | --- | --- | --- |
| Gmail | Polling | 5分 | `thread` | `gmail.thread.received`、`sent`、`gmail.sync.reset` |
| Calendar | Polling | 5分 | `event` | `gcal.event.created`、`updated`、`cancelled`、`started`、`ended`、`gcal.sync.reset` |
| 議事録 | Polling | 10分 | `transcript` | `meeting.transcript.ready` |
| Slack | Webhook | | `message` | `slack.message.received`、`edited`、`deleted`、`slack.delivery.rate_limited` |
| freee | Polling | 15分 | `deal`、`wallet_txn` | `freee.deal.unsettled`、`settled`、`removed`、`freee.wallet_txn.received` |

## 8. データ境界と未信頼の印

### 8.1 3つの段

| 段 | 中身 | 決める所 |
| --- | --- | --- |
| 残す | Adapterの`normalize`か`poll`がCoreの表に書く項目。7章の各表にある項目だけを書く | Adapter |
| 出す | Hookの差し込み（Phase 2の6.3）、AIの判定（Phase 5）、人のブラウザの外へ返す読み取り（Phase 5のAPIとMCP）に渡してよい項目 | Adapterの決まりと、設定の`expose` |
| 条件に使う | Hookの条件（Phase 2の4.3）が読む項目。残した項目の全部 | なし |

- 条件は、残した項目を全部読める。条件の結果は宛先へ送らず、発火するかどうかにだけ使うためである
- 人のブラウザに返す画面（Phase 6）は、残した項目を全部見せてよい。Accessでログインした本人が見るためである
- 設定の`expose`には、7章の表で「残す」項目のpathだけを書ける。残していない項目のpathは、設定の検査で断る

### 8.2 決まりの形

`src/core/boundary.ts`に置く。Sourceの名前は書かず、決まりを引数で受け取る。

```ts
export type FieldRule = { path: string; exposed: boolean; untrusted: boolean }
export type Boundary = { rules: readonly FieldRule[]; expose: readonly string[] }
export type Boundaries = Record<string, Boundary>
export function exposeScope(scope: Scope, boundaries: Boundaries): { scope: Scope; untrusted: string[] }
```

- `path`は条件の`path`と同じ書き方である。`*`は1段の名前か番号に当たる。最後に置いた`**`は、その下の全部に当たる
- 決まりは、その`path`の値と、その下の全部に当たる。7章の表の`event.payload.organizer`のように、値がオブジェクトや配列の項目を1行で書くためである
- `event.`の値にはEventのsourceの決まり、`resource.`の値にはResource自身のsourceの決まりを使う。Phase 3の結果のEventはsourceが`execution`で、GmailなどのResourceを指すためである（Phase 3の設計の13章）。ほかのEventでは、2つのsourceは同じである
- 決まりの対象は、Sourceの中身を持つ値である。`event.actor`、`event.before`、`event.after`、`event.payload`、`resource.title`、`resource.url`、`resource.data`、`resource.detail`が当たる
- id、type、source、dedup_key、時刻、`resource.state`、`hook.*`、`execution.*`は、決まりにかかわらず出す。外部サービスの中身を持たないためである。ただし、`POST /api/events`では送り手が`type`、`dedup_key`、`resource.externalId`、`resource.state`を決めるので、未信頼かどうかは決まりに従う。`event.id`、`event.source`、`event.receivedAt`、`hook.*`、`execution.*`はObservationが付けるので、いつも未信頼にしない
- 値ごとに、当たる決まりのうちpathが最も長いもので、出すかと未信頼かの両方を決める。同じ長さの決まりが2つ当たるときは、どれかが出さなければ出さず、どれかが未信頼なら未信頼にする
- `expose`にあるpathの値と、その下の全部は出す。未信頼かどうかは変わらない。`expose`には、種類の決まりの`path`と同じ文字列だけを書ける
- 決まりの無いSourceは、対象の値を1つも出さない。既定を狭くするためである。いつも出す値のうち、Observationが付けない値は未信頼にする
- 照合はpathの文字列ではなく、段ごとに行う。`{"a.b": 1}`の値は、`a.b`の決まりに当たらない。`__proto__`や`constructor`という名前のキーも、ほかのキーと同じに見る
- 配列の中で出さない要素は`null`にし、後の要素の番号を変えない。出す値が1つも無いオブジェクトと配列は、決まりで出すものでなければ消す
- `exposeScope`は、出さない値をscopeから消したscopeと、残した値のうち未信頼の値のpathの一覧を返す。全部が未信頼のオブジェクトと配列は、そのpathの1つだけを返す

決まりの置き場は`src/sources/<kind>/boundary.ts`で、7章の表をそのまま書く。表と決まりが同じであることを、Adapterのテストで見る。`src/sources/boundaries.ts`の`sourceBoundaries(env)`が、varsの`SOURCES`の実体ごとに、種類の決まりと設定の`expose`を合わせて`Boundary`を作る。8.3のSourceの決まりも、この関数が足す。

### 8.3 Phase 2からあるSource

Phase 2のHookの動きを変えないよう、既にあるSourceには全部を出す決まりを明示して付ける。決まりの無いSourceは何も出さないので、ここから漏れたSourceのHookは、値を差し込めなくなる。いまEventを書くSourceが1つも漏れていないことを、`test/sources/boundaries.test.ts`で見る。

| source | 出す | 未信頼 |
| --- | --- | --- |
| `github`（と`github-`で始まる実体） | `**` | `event.payload`（下の値を除く）、`event.after.title`、`event.before.title`、`resource.title`、`resource.detail.labels` |
| `POST /api/events`の各sourceと`manual` | `**` | `**` |
| `watch` | `**` | `**` |
| `schedule`、`hook`、`source` | `**` | 無し |

- GitHubのpayloadは、既定で全部を未信頼にする。issueとPRの題と本文のほかに、branchの名前、labelの名前、commentなど、外の人が書ける項目が多く、GitHubが項目を足すこともあるためである。外の人が中身を自由に決められない値だけを、未信頼から外す。`action`、`number`、`issue`と`pull_request`の`id`と`number`、`comment.id`、`review.id`、`repository.id`、`repository.full_name`、`sender.id`、`sender.login`、`installation.id`である
- `resource.detail.labels`も、payloadの中のlabelの名前とそろえて未信頼にする。`resource.data`（repo、番号、作者のlogin）と`resource.detail.assignees`は、payloadで外した値と同じ種類なので信頼する
- Hookの要求の中身は変わらず、`x-observation-untrusted`のheaderだけが増える
- `POST /api/events`とwatchの中身は、何が入るかをObservationが知らないので、全部を未信頼にする。人が送った`manual`も同じ受け口を通るので、同じ扱いにする

### 8.4 未信頼の印の使い方

印は8.2の決まりの`untrusted`の1か所で付ける。

Hookの差し込み。

- `prepare`は、`body`の中で未信頼の値を差し込んだ文字列の位置を、JSON Pointer（RFC 6901）の一覧にする。文字列の一部だけを差し込んだときも、その文字列の全体を指す
- 送る要求に`x-observation-untrusted: /text,/context/transcript`の形で付ける。Pointerの各段は`encodeURIComponent`を通してから`,`でつなぐ。`executions.request`にも同じ一覧を残す。1つも無いときは、headerも一覧も付けない
- `body`の全体が1つの差し込みのときは、Pointerが空の文字列になり、headerの値も空になる。受け手は、`body`の全体が未信頼だと読む
- 未信頼の値を一部に含むオブジェクトを差し込んだときは、その差し込みの位置を1つ入れる。中のどの値が未信頼かは示さない
- `path`と`headers`に差し込んだ値は一覧に入れない。`path`はPhase 2の6.3で`encodeURIComponent`を通し、`headers`は改行と制御文字を断るので、中身が指示として読まれる場所ではないためである
- 受け手がAIのときは、一覧にある値を指示と分けて渡すことをREADMEに書く。Phase 2の6.3の注意と同じ場所に書く

AIの判定（Phase 5で作る。ここでは決まりだけを決める）。

- AIに渡す値は、`exposeScope`を通した後の値だけにする
- 未信頼の値は、指示の部分に入れず、印を付けたデータの部分に入れる
- AIの答えは決まった形のJSON（真偽と理由）だけを受け取る。値の中の文で、宛先、承認、使う道具が変わらないことを、Phase 5の試験で見る

## 9. 取得範囲、保持期間、削除

### 9.1 取得範囲

| 種類 | 範囲を決めるキー | 範囲の外のもの |
| --- | --- | --- |
| Gmail | `labels` | 読まない。`SENT`は、観測済みのスレッドへの返信だけを残す |
| Calendar | `calendars` | 読まない |
| 議事録 | `senders`、`subjectIncludes` | 検索に当たらないので読まない |
| Slack | `channels` | Slackからは届くが、書かない |
| freee | `companyId`、`lookbackDays` | 読まない |

どの種類でも、範囲のキーを書かなければ設定の検査で止める。

### 9.2 保持期間

- `retentionDays`で決める。既定は90日、1〜3650日である
- 消すのは、`sources`にあるSourceの行だけである。`github`と、Phase 2からあるsource（`schedule`、`watch`、`manual`、`hook`、`POST /api/events`の各source）の行は、今までどおり消さない
- 90日にするのは、四半期ごとの振り返りと、Phase 5の横断の分析に3か月分あれば足りると見たためである
- Hookの送信は、`delayMinutes`で待った後の24時間で切れる（Phase 2の5.5）。`delayMinutes`は30日まで書けるので、`retentionDays`がそれより短いと、待っている間にEventが消え、送られずに`expired`になる。既定の90日なら起きない。設定の検査はHookを読めないので止めず、READMEに書く

### 9.3 消し方

`src/core/retention.ts`の`purgeExpired(exec, rules, now)`が、1回に次の文を1つの`batch`で流す。`rules`は`{ source, retentionDays }`の一覧である。

```sql
DELETE FROM observation_events WHERE rowid IN (
  SELECT rowid FROM observation_events WHERE source = ? AND received_at < ? ORDER BY received_at LIMIT 200);

DELETE FROM resource_relations WHERE from_id IN (
  SELECT id FROM resources WHERE source = ? AND observed_at < ? ORDER BY observed_at LIMIT 100)
  AND NOT EXISTS (SELECT 1 FROM observation_events WHERE source = ? AND received_at < ?);

DELETE FROM resources WHERE id IN (
  SELECT id FROM resources WHERE source = ? AND observed_at < ? ORDER BY observed_at LIMIT 100)
  AND NOT EXISTS (SELECT 1 FROM observation_events WHERE source = ? AND received_at < ?);
```

- `batch`の文は順に流れるので、2つ目と3つ目の`NOT EXISTS`は、1つ目で消した後の表を見る。期間を過ぎたEventが残っている間は、Resourceと関連を消さない。EventはResourceを書いたときか、その前に受けたものなので、Resourceを消す時点で、そのResourceのEventは消えている。7.5の回数は、この順番を前提にする

- `resources`に`(source, observed_at)`の索引を足す。`observation_events`の`(source, received_at)`は4.4で足す
- 1つのsourceで、Eventを200件、Resourceを100件まで消す。消した数が上限に届いたら、次のtickでまた動く。上限の無いループは作らない
- 消す処理は、Eventを返さないPoller（name `retention`、`everyMinutes` 60）として登録する。`src/core/retention.ts`の`retentionPoller(rules)`が作る。`cost.queries`は消す`batch`の1回である（12章）。消した数が上限に届いたら`more`をtrueにする
- Resourceは、最後に観測した時刻（`observed_at`）が期間より古いものを消す。動き続けているSlackのスレッドやCalendarの予定は、観測のたびに`observed_at`が新しくなるので残る
- 関連は、消したResourceが`from_id`のものだけを消す。ほかのSourceが、消したResourceを指す関連は残す。それはほかのSourceの言い分で、そのSourceの保持期間で消える
- `executions`は消さない（Phase 2の18.2）。`event_id`が消えたEventを指すことになるが、`retry`は`executions.request`を送るので動く
- 4.4と9.3の索引を使い、`observation_events`と`resources`を全部読む文が無いことを、`EXPLAIN QUERY PLAN`のテストで見る

`github`の行は消さないが、webhookの本文は次の節の設定で空にできる。

### 9.3.1 GitHubのwebhookの本文

`events`の表は本文が大半を占め、行を足し続ける。設定の`githubPayloadRetentionDays`（31〜3650日。省くと何もしない）を過ぎた行は、`payload`だけをNULLにする。配送の重複の防止と、一覧と統計に使う列は残す。

`sources`の`retentionDays`には乗せない。あちらはSourceの行を消す設定で、`github`は予約した名前であり`sources`に書けないためである。

- Pollerのname`payload:github`として登録する（`src/sources/github/payload-retention.ts`）。`:`はSourceのidに使えないので重ならない。`everyMinutes`は60、`cost.queries`は1である
- `jobs.position`に、読み終えた最後の行の`received_at:id`を持つ。`events_received_idx`を位置と期限の間だけ読み、終えた行と期限内の行を読まない
- 1回に100行まで空にする。100行あれば`more`をtrueにして、次のtickで続ける
- 下限の31日は、`delayMinutes`の上限30日と、送る期限の24時間の和である。待つ実行は、送る前に本文を読んで要求を組み立てる。設定の検査と、Pollerの中の両方で断る
- 下限より古いEventを読むのは、人やAIが試す操作と手動の実行だけである。900KBを超えて本文が無い行と同じく、`event.payload`は無いものとして扱う。送り直しは`executions.request`を使う
- tickが保持の日数より長く止まった後は、本文を空にしてから`dispatch`が条件を判定する。その時点で送る期限は過ぎているので、要求は送らない。`event.payload`の値を求める条件は当たらず、無いことを求める条件は当たる。そのため`expired`の行と`execution.expired`の`count`は、本文がある場合と変わりうる

### 9.4 Sourceを設定から外したとき

- 設定から外したSourceの行は、自動では消さない。消す処理は、`sources`にあるSourceだけを対象にするためである
- 消すときは`bun scripts/purge-source.ts --source <id> [--remote] [--apply]`を流す。`--apply`が無ければ数えるだけである。9.3と同じ形の文を、0件になるまで1文ずつ流す
- `github`と、`sources`にまだあるidは断る。`jobs`の`poll:<id>`の行と、`source_credentials`の行も消す

### 9.5 サービスの側で消されたもの

- Slackで消されたメッセージは、Resourceの`state`を`deleted`にし、`data.text`を消す。Gmailで消されたメッセージと、Calendarで取り消された予定は、`state`だけを変える
- 前に積んだEventのpayloadの本文は、書き換えない。Eventは観測した記録として追記し、消すのは保持期間だけにするためである。急いで消すときは、9.4の台本でSourceごと消す

## 10. サービスをまたぐ関連

### 10.1 決まり

- 関連を書くのはAdapterだけである。両方のデータにある同じid（URL、ファイルのid、スレッドの`ts`）を根拠にする。題や時刻が近いといった推測では結ばない
- 根拠の値を持つ側が`from`になる。originは`<種類>.<名前>`にする（Phase 1の4.3）
- 指す先のResourceがまだ観測されていなくても、idを作って指してよい（Phase 1の4.1）

### 10.2 Phase 4で書く関連

| from | to | type | origin | 根拠 |
| --- | --- | --- | --- | --- |
| Calendarの予定 | 議事録`<minutesSource>:doc/<fileId>` | `attached` | `gcal.attachments` | 予定の`attachments[]`のGoogleドキュメントの`fileId` |
| Slackのメッセージ | 同じチャンネルのスレッドの親 | `reply_to` | `slack.thread` | `thread_ts` |
| Slackのメッセージ | GitHubのissueかPR | `mentions` | `slack.links` | 本文のGitHubのURL |
| 議事録 | GitHubのissueかPR | `mentions` | `meeting.links` | 本文のGitHubのURL |

- Meetのメモは、予定に添付され（2章）、メールにも同じ文書のリンクが入る。議事録のexternal_idを`doc/<文書のid>`にしているので、Calendarの側が添付の`fileId`から同じidを作れば、予定と議事録がつながる。CalendarはMeetのメモ以外の文書も添付として指すが、それは「添付がある」という事実で、誤りではない
- typeを要件の5章の例`generated`にしないのは、添付だけでは「会議がその文書を生んだ」とまでは言えないためである
- Calendarの側が議事録のidを作るには、議事録の実体のidを知る必要がある。設定の`minutesSource`に書く
- GitHubのURLからidを作る関数（Phase 1の7.3の申し送り）は、`src/sources/github/url.ts`の`githubIdFromUrl(url, rules)`に置く。`https://github.com/<owner>/<repo>/(issues|pull)/<番号>`だけを読み、`REPO_ALIASES`のstoredの名前にする。番号の後の`/files`、`?`、`#`は読み飛ばす。ownerが`ALLOWED_ACCOUNTS`に無いURLは指さない。改名した先のownerが違うときは、受け口と同じく、いまの名前のownerで見る。別名に無いrepoの大文字と小文字は、URLに書いてあるまま使う。SlackとMeetの側は、`src/sources/registry.ts`から渡された関数を使い、`src/sources/github/`を直接importしない

### 10.3 書かない関連

- ZoomやOtterの議事録のメールと、Calendarの予定。メールに予定のidも会議のidも入ることを文書が書いていない（2章）。題と時刻で結ぶのは推測である
- メールとfreeeの取引。取引先の名前や金額で結ぶのは推測である
- freee請求書と取引。請求書の`deal_id`で結べるが、Phase 4では請求書を観測しない（16.2）

推測の候補はPhase 5のAIが示せる。人が確かめて書く道（REQ-02のManualの関連）は、Phase 5かPhase 6で作る。

## 11. GET /api/sources

```json
{
  "sources": [
    {
      "id": "gmail",
      "kind": "gmail",
      "method": "poll",
      "everyMinutes": 5,
      "scope": { "labels": ["INBOX"] },
      "retentionDays": 90,
      "state": "active",
      "lastRunAt": "2026-12-17T00:05:00.000Z",
      "lastSuccessAt": "2026-12-17T00:05:00.000Z",
      "nextAt": "2026-12-17T00:10:00.000Z",
      "failures": 0,
      "lastError": null,
      "stoppedReason": null,
      "stoppedAt": null,
      "lastEventAt": "2026-12-16T23:58:12.000Z"
    },
    { "id": "slack", "kind": "slack", "method": "webhook", "scope": { "channels": ["C0123456789"] }, "retentionDays": 90, "state": "active", "lastEventAt": "2026-12-17T00:04:41.000Z" },
    { "id": "github", "kind": "github", "method": "webhook", "state": "active", "lastEventAt": "2026-12-17T00:01:02.000Z" }
  ],
  "tick": { "lastAt": "2026-12-17T00:05:00.000Z" }
}
```

- 載せるのは、`sources`の実体、`github`、Phase 2のwatch、`access.eventClients`のsource、`manual`である。`schedule`、`hook`、`source`は載せない
- `state`は、`stopped`（止まった）、`failing`（`failures`が1以上）、`active`のどれかである
- 1回の`batch`で読む。`jobs`の`tick`と`poll:<id>`の行を主キーで引く文と、4.4の`lastReceivedStatements`の文である。`observation_events`を全部読む文は無い
- `lastError`は4.2のとおり200文字までで、トークンと応答の本文を含まない
- 権限はPhase 2の10.2の表に1行足す。GETは、人、`apiClientIds`、`hookClientIds`が読める。`eventClients`は読めない
- `scope`は設定の値を返す。ただし`@`を含む値（カレンダーのid、議事録の送り主）は、`@`の前を先頭1文字と`***`にする。トークンの利用者（Phase 5のAIとMCPを含む）も読むので、設定の値でもメールアドレスを出さない。全部を見せるのはPhase 6の画面にする（#53）。`lastError`の中のメールアドレスも同じく伏せる

## 12. 枠と費用

### 12.1 1回のtick

Phase 2の8.2の表を次のように変える。ほかの段は変えない。

| 段 | Phase 2の問い合わせ | 変えた後 | 変える所 |
| --- | --- | --- | --- |
| Pollingと保持期間 | 5 | 8 | 4.2の量。`jobs`を読む1回と取り合いの1回に、Pollerごとの`2 + cost.queries`を足し、8回までにする |
| 送信 | 20（10件） | 16（8件） | `SENDS_PER_TICK`を10から8に減らす |
| Phase 3の結果の読み取り | | 2 | Phase 3で足す |
| 1回のtickの合計 | 47 | 48 | |

無料プランの50に収まる。Pollingだけを8にすると50になり、Phase 3の分が入らない。そのため15章のBが送信を減らす。送信の上限は1時間300件で、1分に5件である。8件でも足りる。

8回には、結果を書けなかったときに理由を書く1回が、Pollerごとに入っている。取り合いをPollerごとに分けず1つの`batch`にまとめて、その分を空けた（#48）。Phase 3の2回を除いた46回を、`test/tick.test.ts`が、全部の段が上限まで動き、Pollingの結果と送信の結果が書けないときに数えている。

全部のSourceの期限が来たときにこの数を超えないことを、15章のGのテストで見る。

Pollerごとの量。

| Poller | D1（`cost.queries`） | 結果と理由の書き込みを足した数 | 外への要求（`cost.requests`） |
| --- | --- | --- | --- |
| Gmail | 1（`ctx.previous`） | 3 | 15（トークン1、`history.list`4まで、`messages.get`10まで。取り直しのpollは10まで） |
| Calendar | 1（`ctx.previous`） | 3 | 11（トークン1、カレンダー5つまでの2回ずつ） |
| 議事録 | 0 | 2 | 7（トークン1、`messages.list`1、`messages.get`5まで） |
| freee | 4（更新するpollの、読む、印を書く、書く、書き直すか読み直す。取引を読むpollは3まで） | 6 | 12（トークン1、取引の一覧5まで、詳細5まで、明細1） |
| 保持期間 | 1（消す`batch`） | 3 | 0 |
| Phase 2のwatch | 0 | 2 | 1 |

- `jobs`を読む1回と取り合いの1回を足すと、同じtickに入るのは、GmailとCalendar（8回）か、Gmailと議事録（7回）、議事録とwatch2つ（8回）のような組である。freeeは1つで8回なので、ほかと同じtickには入らない
- 外への要求は、送信の8と、Pollingの30で、38になる。無料プランの50に収まる。Phase 3で足す分は入れていない
- 期限の来たPollerが量を超えて溜まっても、次のtickに回るだけである。1日のtickは1,440回で、1回に2つ動けば2,880回になる。5つのSourceの1日のpoll（Gmail 288、Calendar 288、議事録144、freee 96、保持期間24）の合計は840回である
- 無料プランのCPU時間（1回10ミリ秒）に収まるかは、確かめていない。`messages.get`の10件と、Calendarの200件までのJSONを読むためである（17章）

### 12.2 1日の量

1日にGmail 100通、Slack 500件、Calendarの変化50件と開始と終わりの40件、議事録3通、freee 20件と仮に置く。

| 項目 | 1日あたり |
| --- | --- |
| 外部のAPI | Gmail約960回、Calendar約1,440回、議事録約290回、freee約300回 |
| 積むEvent | 約710件 |
| D1の書く行 | Eventが1件5行（表、索引3つ、AUTOINCREMENT）で約3,600、Resourceが1件2〜3行で約2,000、`jobs`の書き込みが約840。合わせて約6,400 |
| D1の読む行 | `ctx.previous`と`lastReceivedStatements`で数千 |

- 無料プランの1日の書く行（10万）の約6%である。Phase 2の8.2の約3,700と合わせても約10%である
- `sources`を書かない導入先でも、足した2つの索引の分だけ、書く行が増える。手元のD1の`meta`では、Eventの1件の書き込みが4行から5行に、Resourceの1件の更新が1行から2行になった

## 13. 新しいAdapterの足し方

### 13.1 文書と見本の置き場

| 置き場 | 中身 |
| --- | --- |
| `docs/adding-a-source.md` | 足し方の手順と、決めることの一覧（13.2） |
| `test/fixtures/example-source/` | `src/core/`だけをimportする、PollerとWebhookのAdapterの見本 |
| `test/sources/example.test.ts` | 見本を偽のサービスに当て、`runPollers`と`ingest`でEventとResourceと関連ができることを見る |
| `docs/sources/<kind>.md`、`<kind>.ja.md` | 種類ごとの導入の手順。外部サービスの画面での作業、secretの形、設定の例 |

見本を`src/sources/`でなく`test/fixtures/`に置くのは、導入先のWorkerに入れないためである。Phase 1の9.3の`test-adapter.ts`と同じ扱いである。

### 13.2 足す人が決めること

1. 種類の名前。typeとoriginの頭になる。3.2の予約に足し、`POST /api/events`から名乗れないようにする
2. WebhookかPollingか。3.4の表と同じ軸で決める
3. 設定のキーと、取得範囲のキー。範囲のキーは必ず書かせる。`src/sources/<kind>/settings.ts`に検査を書く
4. secretの形。`SOURCE_<種類>`を`env.ts`に足す
5. Resourceのtypeとexternal_id、Eventのtype、重複の鍵（6章の決まり）。後から変えられないので、取りこぼしを埋める道を後で足しても同じ鍵になる形にする
6. 7章と同じ形の表（残す、既定で出す、未信頼）と、`boundary.ts`
7. 429、認証の失効、設定の誤りを、`PollError`のどれにするか
8. `cost`。12.1の量に収まるか
9. 関連（10章）。根拠のidがあるものだけ

テストに入れること。`normalize`か`poll`の対応、表と`boundary.ts`が同じこと、`cost`を超えないこと、`PollError`の分け方、初めてのときにEventを作らないこと、`src/sources/<kind>/`が`fetch(`を直接呼ばないこと。偽のサービスを相手にした台本は、`verify-observation`に足す。

## 14. 表

マイグレーションは1本にする。中身は次のとおりで、CREATE TABLE、CREATE INDEX、nullを許すADD COLUMNだけである。

| 変更 | 中身 | 章 |
| --- | --- | --- |
| `source_credentials`の表 | 5.4の6列 | 5.4 |
| `observation_events_source_received_idx` | `observation_events (source, received_at)` | 4.4、9.3 |
| `resources_source_observed_idx` | `resources (source, observed_at)` | 9.3 |
| `jobs`の4列 | `stopped_reason`（text）、`stopped_at`（integer）、`stopped_fingerprint`（text）、`last_success_at`（integer） | 4.2 |

- 既存の`observation_events`と`resources`に索引を張るので、マイグレーションは両方の表の行を1回読み、行の数だけ索引に書く
- 索引を張る時間を、手元のD1（workerd）で測った。下の表は中央値で、カッコの中は範囲である。`resources`の行は`observation_events`の1割にした。どの回もエラーは無かった。1台の開発機で、ほかの処理で混んだまま（loadは10〜20、10コア）測った

| `observation_events`の行 | 回数 | Eventの索引 | Resourceの索引 | マイグレーションの全部 | Eventの索引の書く行 |
| --- | --- | --- | --- | --- | --- |
| 7千 | 5 | 12ミリ秒（9〜14） | 7ミリ秒（6〜10） | 77ミリ秒（63〜84） | 7,001 |
| 10万 | 5 | 73ミリ秒（63〜80） | 16ミリ秒（14〜19） | 157ミリ秒（153〜178） | 100,001 |
| 100万 | 5 | 785ミリ秒（656〜844） | 112ミリ秒（85〜119） | 961ミリ秒（804〜1,021） | 1,000,001 |
| 100万（1件に1KBのpayload） | 3 | 1,218ミリ秒（1,114〜1,313） | 115ミリ秒（111〜116） | 1,415ミリ秒（1,299〜1,493） | 1,000,001 |

- 手元の値は、ネットワークと複製の書き込みを含まないので、本番の下限と見る。100万行で1.5秒なので、D1の1回の問い合わせの上限の30秒までは約20倍ある
- 先に当たるのは時間でなく、無料プランの1日の書く行（10万）である。D1の料金の文書は、索引を作る問い合わせも書く行に数えると書いている。行の多い導入先では、`observation_events`と`resources`の行の合計が、その日の残りの枠に収まるかを、デプロイの前に見る。枠は00:00 UTCに戻る。有料プランの月の込みの量（5,000万行）には届かない
- 前の版に戻しても、前の版はこの表と索引と列を読まないので、そのまま動く

## 15. 実装の分け方

### 15.1 始める時点

Phase 4の単位は、同じファイルを触るPhase 2の単位の後に始める。Phase 2のAは#37でマージ済みである。

| Phase 4 | 先に要るPhase 2の単位 | 重なるファイル |
| --- | --- | --- |
| A | B、F、H | `lib/settings.ts`、`env.ts`（B）、`src/core/store.ts`（F）、`src/core/poll.ts`（H） |
| B | C、D、F、H | `hooks/template.ts`、`dispatch.ts`、`try.ts`（C）、`hooks/send.ts`（D）、`store.ts`（F）、`poll.ts`（H） |
| C〜F、H | なし（Phase 4のAの後） | |
| G | B、E、F | `middleware/01.access.ts`、`src/server/access.ts`（B）、`src/server/tick.ts`、`src/sources/registry.ts`（E）、`src/sources/push/adapter.ts`（F） |

マージを待たずに、先に要る単位のブランチをbaseにして始めてよい。つなぎ方は、stackにしたPRの決まりに従う。

### 15.2 単位

Aの後に、B、C、E、Fの4人が同時に始める。DとHも同時に始められる。5人目がいなければ、先に終わった人がDを取る。Gは、Bの後に始める。

| | 仕事 | 触るファイル | 依存 |
| --- | --- | --- | --- |
| A | 骨組み | `db/schema.ts`、`db/migrations/`、`env.ts`、`lib/settings.ts`、`lib/checks.ts`（設定の検査の部品）、`observation.config.example.json`、`test/settings.test.ts`、`src/core/poll.ts`・`boundary.ts`・`retention.ts`・`store.ts`・`hooks/types.ts`（型と関数の形だけで、中身は投げる）、`src/sources/<kind>/`の`settings.ts`と`boundary.ts`（中身まで）と`adapter.ts`の形、`src/sources/settings.ts`・`rules.ts`・`kinds.ts`・`boundaries.ts`（中身まで）、`src/sources/google/oauth.ts`の形、`src/sources/credentials.ts`（secretの読み方と指紋は中身まで、D1の読み書きと暗号は形だけ）、`src/sources/github/url.ts`（中身まで）と、それぞれのテスト、`test/core/schema.test.ts`、`README.md`と`README.ja.md`（設定のキーの行だけ） | 15.1の表 |
| B | Core | `src/core/poll.ts`、`store.ts`、`boundary.ts`、`retention.ts`、`hooks/types.ts`（`boundaries`を必須にする）、`hooks/template.ts`、`hooks/dispatch.ts`、`hooks/try.ts`、`hooks/send.ts`（`SENDS_PER_TICK`を8にする分も）、`hooks/store.ts`（`runHook`）、`hooks/definition.ts`（断るheaderの名前）と、`test/core/`の同じ名前のテスト、`src/server/hook-env.ts`（`boundaries: sourceBoundaries(env)`の1行）、`src/server/hook-api.ts`（渡す値）、`src/sources/boundaries.ts`（GitHubの決まり）、READMEの2つ（未信頼の印） | A |
| C | Gmailと議事録 | `src/sources/google/oauth.ts`、`src/sources/gmail/`、`src/sources/meeting/`、`scripts/google-auth.ts`、`test/sources/gmail/`、`test/sources/meeting/`、`docs/sources/gmail*.md`、`meeting*.md` | A |
| D | Calendar | `src/sources/gcal/`、`test/sources/gcal/`、`docs/sources/gcal*.md` | A。トークンはAの`oauth.ts`の形を使い、テストでは偽の関数を渡す |
| E | Slack | `src/sources/slack/`、`test/sources/slack/`、`docs/sources/slack*.md`、`docs/sources/slack-manifest.yml` | A |
| F | freee | `src/sources/freee/`、`src/sources/credentials.ts`、`scripts/freee-auth.ts`、`test/sources/freee/`、`docs/sources/freee*.md` | A |
| G | つなぎと読み取り | `src/sources/registry.ts`、`routes/webhook/[source].ts`、`middleware/01.access.ts`、`src/server/access.ts`、`src/server/tick.ts`、`routes/api/sources.ts`、`src/sources/push/adapter.ts`（3.2のtypeの頭の予約）、`scripts/purge-source.ts`、`docs/adding-a-source.md`、`test/fixtures/example-source/`、`test/sources/example.test.ts`、`test/access.test.ts`、`README.md`、`README.ja.md`（Sourceの章）、`AGENTS.md` | Bと15.1の表。通すにはC〜Fが要る |
| H | 偽のサービスの台本 | `.claude/skills/verify-observation/`（`sources-local.sh`、偽のGoogle、Slackの送り手、偽のfreee、`SKILL.md`、`features/sources.md`） | 書くのはなし。通すにはC〜Gが要る |

- `src/sources/github/url.ts`は小さい純粋な関数で、CとEが使うので、Aが中身まで書く
- `src/sources/boundaries.ts`も、Aが中身まで書く。Bが`exposeScope`をつなぐ時点で、8.3のSourceの決まりが要るためである
- C〜Fの`adapter.ts`が受け取るもの（トークンを取る関数、認証の値、URLからidを作る関数）は、Aが型で決める。Gが`registry.ts`で渡す
- 設定のキーを足すときはREADMEの2つもそろえる決まりなので、Aが`sources`のキーの行を書く。Gは、その後にSourceの章を足す
- C〜Fは、`src/sources/registry.ts`に登録しないので、マージしても動かない。登録はGが行う
- `src/server/tick.ts`は、Phase 2の骨組みでは`targets`が空だとPollerの前で返る。Hookの宛先を持たずに観測だけする導入では、何も読まれない。Gが、`targets`と`sources`の両方が空のときだけ返す形に直す（16.2）

### 15.3 完了条件

| | 完了条件 |
| --- | --- |
| A | マイグレーションが14章のとおりで、`void db generate`を流し直しても差分が出ない。`replay-compare.sh`と`core-compare.sh`がPASS。`sources`を書かない設定から、いまと同じvarsができ、`SOURCES`は`[]`になる。3.2の検査（予約の名前、範囲のキーが無い、5KBを超える）を`settings.test.ts`で見る。`githubIdFromUrl`が、改名したrepo、許していないowner、issueとPR以外のURLを正しく扱う |
| B | 4.2の表の全部の行、`fingerprint`が変わったときの戻り、`source.stopped`が1回だけ書かれること、`cost`を超えた`ctx.exec`と`ctx.fetch`が投げること、1回のtickの量（8回、30）を超えるPollerを次に回すことをテストで見る。`exposeScope`の`*`と`**`、最も長いpath、`expose`、決まりの無いSourceを見る。8.3の決まりで、Phase 2のHookの要求が`x-observation-untrusted`のほかは変わらないことを、変える前と比べて見る。`purgeExpired`が`sources`に無いsourceの行を消さず、1回の数が上限を超えず、`EXPLAIN QUERY PLAN`に`SCAN`が出ないことを見る。送信が1回のtickで8件までになることを見る |
| C | Gmail。初めてのときにEventを作らない。`SENT`は観測済みのスレッドの分だけになる。404で検索から埋め、`gmail.sync.reset`を書く。`pending`の上限で読み進めを止める。403と429が`limited`、`invalid_grant`が`auth`になる。`cost`を超えない。議事録。`senders`の検索、`seen`の刈り込み、本文の取り出し（`text/plain`、`text/html`、base64url、64KBで切る）、文書のid、GitHubへの関連。どちらも、7章の表と`boundary.ts`が同じ |
| D | 全体の取得が1ページずつ`more`で進み、Eventを作らない。差分でcreated、updated、cancelledとbeforeができる。410でやり直し、`updated`が新しい分のEventだけを作る。startedとendedが、終日、断った予定、24時間の切り捨てのとおりになる。`minutesSource`で添付の関連ができる。`cost`を超えない |
| E | 7.4の断る順番の全部、`url_verification`が署名の後だけで答えること、送り直し（`event_id`が違っても同じ鍵）、`channels`の外を書かないこと、subtypeの表の全部、スレッドとGitHubの関連、`app_rate_limited` |
| F | 5.4の認証の値の読み書き（暗号、版の比べ、secretの入れ直し）、期限内なら更新しないこと、`invalid_grant`が`auth`、トークンのエンドポイントの429が`limited`になること。取引の集まりの比べ、詳細の読み残しの持ち越し、500件を超えたときの`config`、結果の`batch`が失敗した後に同じ鍵ができること、明細 |
| G | `POST /webhook/<id>`が設定の実体だけに届き、`%`を含むpathとPOSTのほかを断る。`/webhook/github`の応答が変わらない（`replay-compare.sh`がPASS）。`GET /api/sources`の形と、Phase 2の10.2の表に足した行の権限をテストで見る。`POST /api/events`が、3.2で予約したtypeの頭を断る。`targets`が空で`sources`があればPollerが動き、両方が空ならtickがD1を1回も呼ばない。全部のSourceの期限が来たtickで、`batch`が50回以内である。`purge-source.ts`の数えると消す。見本のテストが、`src/core/`を変えずに通る。READMEの英日に、Sourceの章、Accessのpathの足し方、保持期間、境界の`expose`の書き方を書く。Hの台本がPASS |
| H | Adapterごとに、偽のサービスを相手に手元の開発サーバーで、初めて、変化、変化なし、429、認証の失効と入れ直しによる戻り、取りこぼしを埋める道を判定する。Slackは署名つきの要求を送る。判定を1か所変えた版でFAILになる |

### 15.4 マージの順

1. A。表、索引、列ができるだけで、誰も読まない
2. B、C、D、E、F。互いに同じファイルを触らないので、順番は問わない。C〜Fは登録されないので、入れても動かない
3. H。台本は先に書き始め、Gのブランチで流して直す
4. G。`src/sources/registry.ts`に登録した時点で、設定に書いたSourceが動き始める
5. 本物のサービスで1つを通す（#26の完了条件3）

- どの段階でmainを出しても、Sourceは動かないか、設定に書いた分が全部動くかのどちらかになる
- `db/migrations/`はAだけが作る。列を足す必要が出たら、Aの担当が別のPRで足す
- 型を変える必要が出たら、変える人がその変更だけのPRを先に出す
- どのissueもD1を読み書きするので、PR本文のcloudflare-do-safetyの欄に、全件の読み取り、上限の無いループとやり直しが無いことを書く。B、C、D、F、Gは、Phase 2の8.3の表と照らした結果も書く

## 16. 決めた点と、聞く点

### 16.1 決めた点

| 点 | 決めた形 | 理由 |
| --- | --- | --- |
| 作るSource | Gmail、Calendar、議事録、Slack、freeeの5つ | 依頼の仮の決定のとおり。どれも1人の導入で、確認や審査を受けずに使える（2章） |
| 議事録の読み方 | 専用のAPIを使わず、議事録のメールをGmailの検索で読む別のPoller | 依頼の仮の決定のとおり。Gmailを観測しない人も議事録だけを読める |
| Googleの認証 | 自分のOAuthクライアント。Personalが使えなければExternalの本番 | 5.2 |
| Slackの方式 | Webhook | 3.4 |
| freeeの更新トークン | D1に暗号文で置く。使う前に印を書き、更新の直後に新しい値を書く | 5.4 |
| 秘密の値 | 種類ごとのsecret。`HOOK_SECRETS`と分ける | 5.1 |
| Coreの不足 | 4章の10個を、Adapterより先に1本のPRで入れる | REQ-03 |
| 境界の置き場 | 決まりを当てる関数は`src/core/boundary.ts`、Sourceごとの決まりを集める関数は`src/sources/boundaries.ts`。HookとAIの前で同じ関数を通す | 8.2 |
| Phase 2からあるSource | 全部を出す決まりを明示して付ける | Hookの動きを変えない（8.3） |
| 保持期間 | 既定90日。`sources`の実体だけを消す | 9.2 |
| 関連 | 同じidを根拠に、Adapterだけが書く | 10.1 |
| 重複の鍵 | 届き方によらず同じ変化から同じ鍵ができる形 | 6章 |
| Slackの`credential` | 省けて、省くと`default` | 3.2 |
| 1回のtickの枠 | Pollingを8回、送信を8件にし、Phase 3の2回と合わせて48回 | 12.1 |

### 16.2 設計の後に決めた点

#26で決めた。

| 点 | 決めた形 | 理由 |
| --- | --- | --- |
| 4.5の境界の型（`HookDeps.boundaries`、`PreparedRequest.untrusted`）を入れる時期 | Phase 4で後から足す。型はA、つなぐのはB | Phase 2を止めないためである |
| `src/server/tick.ts`の、`targets`が空ならPollerの前で返る行 | Phase 4のGで、`targets`と`sources`の両方が空のときだけ返す形に直す | Phase 2の間は、Hookの宛先の無い導入にPollerが無い。Phase 2のwatchも`targets`を使うので困らない |
| Gmailのtype | `gmail.thread.received` | Phase 1の6.1の決まり（真ん中はResourceのtype）に合わせる。要件の例の`gmail.email.received`とは名前が違う |
| freeeの請求書（`freee.invoice.paid`） | Phase 4では観測しない。取引と入金の明細だけにする | freee請求書の`settled`が入金の消し込みで変わるかを、文書が書いていない（7.5） |
| 議事録の全文（Googleドキュメント） | 読まない。メールの本文（要約と次の作業）だけにする。Driveのスコープは求めない | Driveの`drive.readonly`はrestrictedで、読める範囲が全部のファイルに広がる |
| 議事録のメールの送り主のアドレス | 設定で必ず書かせる。試験は`notes@example.com`で作る | 公式文書に送り主が無い。導入する人が、届いた1通から写す |
| 本物のサービスで通す1つ（#26の完了条件3） | Google Calendarを先にする。できなければ、Slackの空のワークスペースで通す | 導入する人の認可が要るので、その時点で本人に頼む |

### 16.3 本人に聞く点（お金と規約）

| 点 | 仮の答え | 理由 |
| --- | --- | --- |
| Googleで、自分専用のOAuthクライアント（Personal）を作り、Googleの確認を受けずに自分のGmailとCalendarを読む | 使う | Googleの文書が、Personalには確認も警告の画面も要らないと書いている（2章）。Workspaceの組織のアカウントなら、管理者の設定が要ることがある |
| 2027-02-01からのWorkspace AI Tools Addendumに、Phase 5のAIの判定が当たるか | Phase 4のPollingは当たらない。Phase 5の設計で判断する | Phase 4のPollerはAIに動かされない。Phase 5でAIがGmailの中身を判定するときに、規約の読み方が要る |
| freeeのAPIの1日の上限（3,000回）の中で使うか | 使う | 1日約300回で、上限の1割である（7.5）。プランを上げる必要は無い |
| Slackのワークスペースに、自分用のアプリを作る | 作る | ワークスペースの方針で、管理者の承認が要ることがある |

## 17. 確かめていないこと

- 個人のgmail.comでPersonalのクライアントを作れるか。文書は「作った1つのアカウント」としか書いていない
- Googleのトークンのエンドポイントが、失効のときに返すHTTPのstatus。JSONの`error`はRFC 6749の5.2で決まっているので、statusでは分けずに`error`で見る
- Gmailの`messages.get`のheaderの値が、RFC 2047の符号を戻した文字で返るか。`data`の文字コードが元のままか、UTF-8に直した値か
- Gmailの検索の`newer_than:`と`from:(a OR b)`を、APIの`q`で使ったときの動き。Gmailの検索窓と同じ書式とだけ書かれている
- Gmailの`history.list`を`labelId`で絞ったとき、ラベルが後から付いたメッセージが`messageAdded`に出るか
- Calendarの`events.list`の応答に、Meetのメモが`attachments[]`のどの`title`と`mimeType`で入るか。本物の予定を読む必要がある
- Calendarの`syncToken`で、`singleEvents=false`のまま繰り返しの予定の1回だけを変えたときに、どの形で届くか。その予定のidが、`singleEvents=true`で返る回のidと同じか。違えば、同じ回のResourceが2つになる
- Calendarで繰り返しの元の予定を変えるか消したときに、前からある例外の回が一緒に届くか。届く形と数
- Calendarのスコープの不足の403の`reason`。Calendarのエラーのページに無いので、Googleのほかの文書にある名前で書いた
- Slackの送り直しで`event_id`が同じか。1時間30,000件を超えた間のeventが捨てられるか
- Slackの`message_changed`で、人が本文を直したときに必ず`message.edited`が付くか。リンクの展開だけのときに付かないか
- Slackのmanifestに受け口のURLを書いたとき、`url_verification`がいつ走るか。Delayed Eventsをmanifestで有効にできるか
- freeeの認可で、手元の台本のリダイレクト先に`127.0.0.1`を使えるか。文書は、手元の試験の外では自分の`https`のURLを使うよう書いている。freeeが公開する[freee-mcp](https://github.com/freee/freee-mcp)のREADMEは、`http://127.0.0.1:54321/callback`を登録するよう書いている
- freeeの1日の上限が何時に戻るか。上限を超えたときの応答
- freeeの過度のアクセスの403の本文。エラーの種類も、権限の文も無い403を、過度のアクセスとして読む
- freeeの取引の画面のURLの形。そのためurlをnullにした
- 無料プランのCPU時間（1回10ミリ秒）に、Gmailの10件とCalendarの250件のJSONの読み取りが収まるか
- 索引を張るマイグレーションの、本番のD1での時間と書く行の数。手元の値は14章にある。無料プランの1日の枠を途中で超えたときに、マイグレーションがどう終わるか
- Voidのroutingで、`routes/webhook/github.ts`が`routes/webhook/[source].ts`より先に当たるか
- どれも、この設計のために試作は作っていない。14章の索引の時間と、12.2の1件あたりの書く行のほかは、数を文書と見積もりから出した

## 18. 要件との対応

| 要件 | Phase 4での扱い | 章 |
| --- | --- | --- |
| REQ-01 | 作る。`sources`の設定で5つの種類を登録できる。表には置かず、設定ファイルを正にする | 3、7 |
| REQ-02 | 保つ。WebhookとPollingを、種類ごとに選ぶ | 3.4 |
| REQ-03 | 作る。4章の不足を入れた後は、`src/core/`を変えずに足せる。見本のテストで示す | 4、13 |
| REQ-04 | 保つ。Sourceごとの値は`resource.data`に置く | 7 |
| REQ-05 | 一部。同じidを根拠にした関連だけを書く。推測の関連は書かない | 10 |
| REQ-06 | 保つ。Sourceごとのtypeとbefore、after | 6、7 |
| REQ-08 | 保つ。届き方によらない重複の鍵 | 6 |
| REQ-10 | 使える形にする。Gmailのスレッドの状態、Calendarの開始と終わり | 7.1、7.2 |
| REQ-11 | Phase 5。AIに渡す値の決まりだけを決める | 8.4 |
| REQ-14 | 保つ。出してよい項目だけを差し込める | 8 |
| REQ-23 | `GET /api/sources`を作る | 11 |
| 12章の認証 | Sourceの種類ごとのsecret。入れ替わる更新トークンはD1の暗号文 | 5 |
| 12章のセキュリティ | Slackの署名の確かめ、Webhookの受け口の限定 | 3.5、7.4 |
| 12章のデータ境界 | 項目ごとの決まり。既定は狭く、決まりの無いSourceは何も出さない | 8 |
| 12章のAIセキュリティ | 未信頼の印と、`x-observation-untrusted` | 8.4 |
| 12章のデータ管理 | 取得範囲を必ず書かせ、保持期間で消し、外したSourceは台本で消す | 9 |
| 12章のコスト | 1回のtickの量と、Pollerごとの`cost` | 12 |
| 12章の後方互換性 | GitHubの行は消さず、Phase 2からあるSourceには全部を出す決まりを付ける | 8.3、9.2 |
| 14章「Webhook以外にPolling・Cronで観測できる」 | 4つのSourceをPollingで観測する | 7 |
