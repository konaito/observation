# Sourceの種類を足す

Sourceの種類は、Slackやfreeeのような1つの外部サービスを読み、変わったことをEventとResourceに書きます。種類ごとのコードは`src/sources/<kind>/`に置き、共通のコードは`src/core/`だけを使います。種類を足すときに、`src/core/`を変える必要はありません。

English: [adding-a-source.md](adding-a-source.md)

## 写して使う見本

`test/fixtures/example-source/`に、見本の種類を2つ置いています。Workerに入らないよう、`src/`の外に置きました。見本がimportするのは、`src/core/`と見本どうしだけです。

| ファイル | 見せていること |
| --- | --- |
| [`tracker.ts`](../test/fixtures/example-source/tracker.ts) | 課題管理を読むPollerです。要求は`ctx.fetch`だけで送ります。前の状態は`ctx.previous`で読んで比べます。429を`PollError("limited")`に、401を`PollError("auth")`にします。`cost`を書き、続きのページを`more`で読みます。初めて読むときはEventを作りません。課題と親の課題の関連を`relationSets`で書きます |
| [`chat.ts`](../test/fixtures/example-source/chat.ts) | チャットのWebhookのAdapterです。`accept`は、本文を読む前に、受けたままの本文でHMACの署名を確かめます。`normalize`は、本文にURLのある課題とメッセージの関連を書きます |
| [`boundary.ts`](../test/fixtures/example-source/boundary.ts) | 2つの種類の境界の決まりです。Hookに既定で渡す値と、外の人が書ける値を決めます |
| [`example.test.ts`](../test/sources/example.test.ts) | 2つの見本を、`fetch`の形の関数で書いた偽のサービスに当てます。手元のSQLiteで`runPollers`と`ingest`を流します |

見本で省いたことは、動いている種類で見られます。Pollerは`src/sources/freee/`、Webhookは`src/sources/slack/`を読んでください。

## 先に決めること

コードを書く前に、次の9つの答えを書き出します。導入先に行が積まれると変えられないものがあります。

1. **種類の名前。** Eventのtypeと関連のoriginの頭になります。たとえば`tracker.ticket.updated`と`tracker.parent`です。`KINDS`に足すと、`POST /api/events`はその名前で始まるtypeを断ります。外の道具がこのSourceを名乗れなくなります。
2. **WebhookかPollingか。** 1つの種類はどちらか一方です。サービスが変化の中身を送り、履歴のAPIでは一部を読めないときはWebhookにします。Slackの消されたメッセージがその例です。サービスにWebhookが無いとき、知らせに本文が無いとき、Cronで保てない常時の接続が要るときはPollingにします。
3. **設定のキーと、読む範囲を決めるキー。** `channels`や`companyId`のような範囲のキーは必須にします。既定で全部を読むSourceを作らないためです。検査は`src/sources/<kind>/settings.ts`に書きます。
4. **secretの形。** 種類ごとに1つのsecret`SOURCE_<KIND>`を読みます。中身は`{"<credential>": {"<鍵>": "<値>"}}`の形のJSONです。鍵の名前を決めます。
5. **Resourceのtypeとexternal_id、Eventのtype、重複の鍵。** Eventのtypeは`<kind>.<Resourceのtype>.<動き>`の形にします。重複の鍵は、サービスが変えないidと、版や更新時刻のような変化を表す値から作ります。Webhook、Polling、後から足す取りこぼしの埋め直しのどれで届いても、同じ変化は同じ鍵にします。公開した後は形を変えません。変える前と後の形が別のEventになり、Hookが2回動くためです。
6. **残す値、Hookに既定で渡す値、外の人が書ける値。** 表に書き、それを`boundary.ts`にします。残すのは要る値だけにします。Hookに既定で渡すのは、id、状態、日付だけにします。題、メッセージの本文、摘要のように持ち主のほかの人が書ける値は、どれも未信頼にします。
7. **どの失敗を、どの`PollError`にするか。** 429と量の上限は`limited`にします。サービスが待つ時刻を返すなら`retryAt`に入れます。`auth`と`config`は、直すと設定かsecretが変わる失敗だけに使います。止まったPollerは、設定とsecretから作る指紋が変わると戻ります。サービスの画面で直す失敗では指紋が変わらないので、ふつうの`Error`を投げます。そのPollerは、間隔を伸ばしながら試し続けます。
8. **`cost`。** 全部のPollerで、1回のtickにD1の`batch`を8回、外への要求を30回まで使えます。共通の読み取りに2回を使い、Pollerごとに2回と`cost.queries`を使います。そのため`cost.queries`は4までです。`cost`を超えたpollは投げます。
9. **関連。** 両方のデータに同じid（URL、ファイルのid、スレッドのid）があるときだけ結びます。題や時刻が近いことでは結びません。idを持つ側を`from`にし、originは`<kind>.<名前>`にします。

## 手順

### 1. 設定

`src/sources/<kind>/settings.ts`を書きます。Sourceの型と、`KindSettings`の値をexportします。`KindSettings`に書くのは、Pollingの間隔と下限、secretの名前と鍵、範囲のキー、ほかのキー、既定、境界の決まり、検査の関数`check`です。Webhookの種類では、間隔の代わりに`null`を書きます。Pollerは`src/sources/freee/settings.ts`、Webhookは`src/sources/slack/settings.ts`を写して始めます。

次に`src/sources/kinds.ts`に種類を足します。`KINDS`に1行を足し、型を`Source`と`SourceSetting`のunionに足します。`lib/settings.ts`は`KINDS`を読むので、変えません。

どの種類にも共通の設定のキーを足すときは、`lib/settings.ts`、`observation.config.example.json`、`test/settings.test.ts`、READMEの2つをそろえます。

### 2. secret

`env.ts`に`SOURCE_<KIND>: string().optional(),`を足します。このSourceを使わない導入先でもデプロイできるよう、optionalにします。`test/sources/kinds.test.ts`が、`KINDS`の全部の種類についてこの行を確かめます。

### 3. 境界の決まり

先に決めることの6番の表から、`src/sources/<kind>/boundary.ts`を書きます。決まりは`src/sources/rules.ts`の`exposed`、`withheld`、`withheldUntrusted`で作ります。見本は`src/sources/`をimportできないので、[見本の`boundary.ts`](../test/fixtures/example-source/boundary.ts)は同じ決まりを自前の関数で作っています。

### 4. Adapter

`src/sources/<kind>/adapter.ts`を書きます。importするのは、`src/core/`、自分のディレクトリ、`src/sources/`の直下の共通のファイルです。共通のファイルには、`rules.ts`、`settings.ts`、`credentials.ts`があります。同じログインを使う種類は、Googleの種類の`src/sources/google/`のように、ディレクトリを分け合います。ほかの種類が持つ関数はimportせず、registryから引数で受け取ります。たとえばSlackは、`src/sources/github/`をimportせず、`resourceIdFromUrl`を受け取ります。

Pollerは[`tracker.ts`](../test/fixtures/example-source/tracker.ts)から始めます。

- 要求は全部`ctx.fetch`で送ります。`ctx.fetch`は要求を`cost`に数え、転送を追わず、10秒で切ります。`src/sources/<kind>/`のファイルが`fetch(`を直接呼ぶと、`test/sources/kinds.test.ts`が落ちます
- 積んだResourceは`ctx.previous`で読み、`before`と、何が変わったかを決めます。1回に100件までのexternal_idを渡せて、`batch`の1回に数えます
- 初めて読むときは、Resourceだけを書き、Eventを作りません。前からあるものでHookが動かないようにするためです
- 1回のpollで読み切れないときは、`more: true`を返します。次のtickが、`everyMinutes`を待たずに続きを読みます
- `position`には秘密の値を入れません。エラーの文には、応答の本文とトークンを入れません。`GET /api/hooks`と`GET /api/sources`がどちらも返すためです

Webhookは[`chat.ts`](../test/fixtures/example-source/chat.ts)から始めます。

- `accept`では、本文を読む前に、受けたままの本文で署名を確かめます。secretが無ければ503、署名か時刻が合わなければ401で断ります
- エラーの文に本文を入れません。`JSON.parse`の例外の文は、本文の一部を含みます
- `normalize`はEventとResourceを返します。書くのは`ingest`で、断った要求では何も書きません

### 5. 登録

`src/sources/registry.ts`が、設定にあるSourceをPollerかWebhookのAdapterにします。

- Pollerは、`POLLING`の表に`<kind>: (source, credential, shared) => Poller`の1行を足します。`fingerprint`はregistryが付けるので、Adapterには書きません
- Webhookは、`WEBHOOKS`の表に`<kind>: (source, credential, shared) => SourceAdapter`の1行を足します

`credential`は、`readCredential(env, KINDS[kind].secret, source.credential)`の結果です。`{ ok: true, value }`か`{ ok: false, error }`のどちらかです。`shared`は`{ resourceIdFromUrl, now }`です。`resourceIdFromUrl`は、GitHubのissueかPRのURLを、そのResourceのidにします。

WebhookのSourceは、`POST /webhook/<id>`で要求を受けます。この受け口は、Cloudflare Accessの外にあります。導入先では、`webhook/<id>`のpathに**Bypass**のポリシーを付けたAccessのアプリを1つ足します。READMEの`webhook/github`と同じ手順です。

### 6. 文書

`docs/sources/<kind>.md`と`docs/sources/<kind>.ja.md`を書きます。中身は、サービスの側で用意すること、secretの形、設定の例、残す値、Hookに既定で渡す値です。READMEの2つからリンクを張ります。

## 試験

試験は`test/sources/<kind>/`に置きます。次の項目のうち、2番目を除く全部に、[`example.test.ts`](../test/sources/example.test.ts)の例があります。

- `normalize`か`poll`が、サービスのデータを、決めたEventとResourceにすること
- 先に決めることの6番の表と`boundary.ts`が同じで、Adapterが書く値の全部に決まりがあること。動いている種類の表は、`docs/design/phase-4-sources.md`の7章にあります。列は、path、残す、既定で出す、未信頼です。表は`test/sources/gmail/fake.ts`の`designRules`で読み、`test/sources/freee/adapter.test.ts`が`freeeRules`と比べています。見本の試験が見るのは、書いた値の全部に決まりがあることだけです
- pollが`cost`を超えないこと
- 失敗が、7番で決めた`PollError`になること
- 初めて読むときにEventを作らないこと
- `src/sources/<kind>/`のファイルが`fetch(`を直接呼ばないこと。`KINDS`の全部の種類を、`test/sources/kinds.test.ts`が既に見ています
- Webhookでは、署名の合わない要求で何も書かないこと

偽のサービスを相手に、手元の開発サーバーで種類を動かす台本も、`.claude/skills/verify-observation/`に足します。初めて読むとき、変化、変化なし、429、secretの失効と入れ直しによる戻り、取りこぼしを埋める道を見ます。台本の一覧は、スキルの`SKILL.md`にあります。

PRを出す前に、`bun run typecheck`、`bun test`、`bun run build`、`bun scripts/private-values.ts .`を通します。

## 設定から外したSourceの行を消す

保持期間のPollerが古い行を消すのは、設定にあるSourceだけです。Sourceを設定から外してデプロイした後は、`scripts/purge-source.ts`でその行を消します。

```sh
bun scripts/purge-source.ts --source <id>                    # 数えるだけ
bun scripts/purge-source.ts --source <id> --apply            # 消す
bun scripts/purge-source.ts --source <id> --remote --apply   # 導入先のD1から消す
```

消すのは、そのSourceのEventとResource、そのResourceから出る関連、Pollerの`jobs`の行です。ほかのSourceから、消したResourceを指す関連は残します。`--credential <kind>:<name>`を付けると、`source_credentials`に置いたトークンも消します。いまの設定のSourceがそのトークンを使っていれば断ります。

`github`と`github-`で始まる名前、Workerが自分で書くsourceの名前、いまの設定の`sources`と`access.eventClients`にあるidは断ります。`--remote`では`observation.config.json`が要ります。
