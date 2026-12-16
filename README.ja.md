# observation

observationは、[issue-observatory](https://github.com/konaito/issue-observatory)の写しから始めました。GitHubに限らず外部のシステムを観測し、状態が変わったら仕事を始める仕組みに広げる予定です。いま観測できるのはGitHubだけで、このREADMEもいま動く機能だけを書いています。GitHub以外を観測するための要件は[docs/requirements.md](docs/requirements.md)にあります。そこに書いた機能は、まだ使えません。

自分のGitHubのアカウントにある全部のリポジトリのissueとPRを、1か所で見るための道具です。自分で作ったGitHub Appが、自分のCloudflareアカウントのWorkerにwebhookを送ります。Workerはそれをデータベース（D1）に積みます。

- **要るもの**は、GitHubのアカウント、ドメインを入れてあるCloudflareアカウント、[Bun](https://bun.sh)です。[全部の一覧](#要るもの)
- **費用**は、CloudflareのWorkersとD1の料金です。どちらにも無料プランがありますが、無料プランでは試していません。Workers Paidは月5ドルからです。[内訳](#費用)
- **画面の言葉は、いまは日本語だけです。** 台本の出力と、APIのほとんどのエラーの文も日本語です
- **1つの導入は1人用です。** 複数人で使うサービスではありません

observationは非公式の道具です。GitHub、Cloudflare、Voidのどれとも関係がなく、承認や支援も受けていません。

English: [README.md](README.md)

## できること

- Appを入れた全部のリポジトリの、開いているissueとPRを、更新の新しい順に一覧します
- 1件のissueやPRの履歴を出します。届いたイベント、操作した人、受けた時刻が並びます
- [統計](#画面)を出します。日ごとの作成とcloseの件数、closeまでの時間、リポジトリごとと、人やbotごとの件数です
- 同じデータを[`/api/items`](#apiitems)からJSONで返します。リポジトリ、状態、ラベル、担当者で絞れます
- どのPRがissueを指しているか、PRがどのissueを指しているかを[`/api/links`](#apilinks)で返します
- issueに`yonabe`ラベルを付けると、[Yonabe](https://github.com/konaito/yonabe)にPRを頼めます。使わなくてもかまいません。[設定](#yonabeにprを頼む)

GitHubからは読むだけです。Appに書き込みの権限は付けません。

## 要るもの

| もの | 説明 |
| --- | --- |
| GitHubのアカウント | [自分のGitHub App](#5-自分のgithub-appを作る)を作ります。organizationに入れるには、そこにAppを入れる権限が要ります |
| Cloudflareアカウント | WorkersとD1を使います |
| そのCloudflareアカウントにあるドメイン | `observation.example.com`のようなホスト名を付けます。CNAMEレコードがすでにあるホスト名は使えません |
| Cloudflare Zero Trust | 無料プランは50人までです |
| [Bun](https://bun.sh)とGit | |

**ほかの人が作ったAppを入れても使えません。** GitHub Appがwebhookを送る先は、Appの持ち主が決めた1つのURLだけです。ほかの人のAppを入れると、あなたのイベントはその人のWorkerに届き、あなたのWorkerには届きません。そのため、自分のAppを作ります。

## 構成

```mermaid
flowchart LR
  G[GitHub<br>自分のApp] -->|"POST /webhook/github<br>署名つき"| W[Worker<br>署名を確かめる]
  B[ブラウザ] --> A[Cloudflare Access<br>ログイン]
  S[自分の台本<br>サービストークン] --> A
  A --> P[Worker<br>ログインをもう一度確かめる]
  W --> D[(D1)]
  P --> D
  W -.->|"yonabeラベル、任意"| Y[Yonabe]
```

[Void](https://void.cloud)のアプリです。`lib/settings.ts`が`observation.config.json`をWorkerの構成に直します。Cloudflare Accessの外にあるのは`POST /webhook/github`だけで、webhookのsecretで署名された要求だけを受け付けます。

## 導入

順番に意味があります。住所ができる前にログインを用意するため、最初のデプロイより先にCloudflare Accessを設定します。

例では`observation.example.com`を使います。自分のホスト名に読み替えてください。手順4の最初のデプロイが終わるまで、このホスト名をブラウザで開いたり、DNSで引いたりしないでください。先に開いたり引いたりすると、手元のDNSが「この名前は無い」という答えを覚え、デプロイが時間切れになることがあります。

### 1. コードを手元に置く

```sh
git clone https://github.com/konaito/observation.git
cd observation
bun install
```

### 2. Cloudflare Accessを前に置く

[Cloudflareのダッシュボード](https://dash.cloudflare.com/)で**Zero Trust**を開きます。初めてのときは、チーム名とプランを尋ねられます。Cloudflareは無料プランでも支払い方法の入力を求めますが、請求はしないと書いています。

1. **ログインの方法を決めます。** **Integrations** > **Identity providers**で、自分が使えるログインの方法があるかを見ます。新しいチームには、Cloudflare自身のログインが入っています。メールで届くコードを使うなら、**Add new identity provider** > **One-time PIN**を選びます
2. **デプロイ用のサービストークンを作ります。** **Access controls** > **Service credentials** > **Service Tokens**で**Create Service Token**を選びます。Client IDとClient Secretを控えてください。Client Secretが表示されるのは1回だけです。`void deploy`は、新しい版がAccessの裏で応答するかをこのトークンで確かめます
3. **ホスト名の全体を守ります。** **Access controls** > **Applications**で、**Create new application** > **Self-hosted and private** > **Add public hostname**を選びます。`observation.example.com`を入れ、パスは空のままにします。方針は2つ付けます

   | Action | Include | 通すもの |
   | --- | --- | --- |
   | **Allow** | **Emails**に自分のアドレス | 自分 |
   | **Service Auth** | **Service Token**に2で作ったトークン | `void deploy` |

4. **AUDタグを写します。** アプリを**Edit**で開くと、**Additional settings**に**Application Audience (AUD) Tag**があります
5. **webhookの道を開けます。** 同じホスト名で、パスを`webhook/github`にしたself-hostedのアプリをもう1つ作ります。方針は1つで、Actionを**Bypass**、Includeを**Everyone**にします。Accessはより具体的なパスの方針を先に使うので、ログインを飛ばすのはこのパスだけです

Bypassにしたパスでは、Accessは要求を確かめず、記録も残しません。そこではWorkerが確かめます。正しい署名の無い要求と、`POST`以外のメソッドは断ります。

### 3. 設定を書く

`package.json`と同じ場所に`observation.config.json`を作ります。

```json
{
  "name": "observation",
  "accountId": "00000000000000000000000000000000",
  "domain": "observation.example.com",
  "access": {
    "teamDomain": "https://example.cloudflareaccess.com",
    "aud": "0000000000000000000000000000000000000000000000000000000000000000"
  },
  "allowedAccounts": ["example"]
}
```

- `name`は、WorkerとD1のデータベースの名前になります。後で変えると、別のWorkerができます
- `domain`は、手順2で守ったホスト名です
- `accountId`は、CloudflareのアカウントIDです。探し方は[Cloudflareの文書](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/)にあります。サインイン済みなら、`bunx void cloudflare status`にも出ます
- `access.teamDomain`は、`https://`、チーム名、`.cloudflareaccess.com`をつないだものです。チーム名は**Zero Trust** > **Settings**に出ています
- `access.aud`は、1つめのアプリのAUDタグです。webhook用のアプリのものではありません
- `allowedAccounts`には、記録するGitHubのユーザーとorganizationを並べます。ほかのアカウントのイベントは捨てます

このファイルに秘密の値は入りません。Gitは無視します。全部のキーの例は`observation.config.example.json`に、説明は[設定](#設定)にあります。

### 4. デプロイする

Cloudflareにログインし、webhookのsecretを作ってWorkerに入れます。表示された値は次の手順で使うので、控えてください。

```sh
bunx void connect --platform cloudflare
WEBHOOK_SECRET=$(openssl rand -hex 32)
echo "$WEBHOOK_SECRET"
printf %s "$WEBHOOK_SECRET" | bunx void secret put GITHUB_WEBHOOK_SECRET
```

続けて、手順2のサービストークンを使ってデプロイします。

```sh
export CF_ACCESS_CLIENT_ID='自分のClient ID'
export CF_ACCESS_CLIENT_SECRET='自分のClient Secret'
export CF_ACCESS_READINESS_ORIGIN=https://observation.example.com
bunx void deploy --platform cloudflare
```

D1のデータベースを作り、`db/migrations/`のマイグレーションを当て、Workerを送り、ホスト名をつなぎます。最後に、新しいWorkerがそのホスト名で応答するかを確かめます。この確かめが時間切れになったら、次のようにします。

- `dig @1.1.1.1 observation.example.com`を打ちます。住所が返るなら名前はできていて、手元のDNSが「この名前は無い」という前の答えを覚えているのかもしれません。30分ほど待って、最後のコマンドをもう一度流してください。30分はゾーンのSOAレコードからの見積もりで、測った時間ではありません
- 住所が返らないなら、ホスト名の準備がまだ終わっていないのかもしれません。少し待って、最後のコマンドをもう一度流してください
- エラーの文が勧める`void db restore`は打たないでください。理由は[前の版に戻す](#前の版に戻す)にあります

**`void.lock.json`と`observation.config.json`を残してください。** `bunx void connect`が`void.lock.json`を作り、デプロイがデータベースのIDをそこに書きます。どちらもGitが無視するので、自分で控えを取ってください。更新のときに要ります。

ログインが前にあることと、webhookの道が開いていることを、外から確かめます。

```sh
curl -i https://observation.example.com/
# Accessのログイン画面への302
curl -i -X POST https://observation.example.com/webhook/github
# 401 {"error":"bad signature"}
```

2つめも302になるときは、Bypassのアプリが当たっていません。パスを見直してください。

### 5. 自分のGitHub Appを作る

GitHubで、**Settings** > **Developer settings** > **GitHub Apps** > **New GitHub App**を開きます。organizationが持つAppにするときは、そのorganizationの設定から始めます。先に**Confirm access**の画面で、本人の確認を求められることがあります。

| 欄 | 値 |
| --- | --- |
| GitHub App name | GitHubでまだ使われていない名前。34文字まで |
| Homepage URL | `https://observation.example.com` |
| Webhook | **Active** |
| Webhook URL | `https://observation.example.com/webhook/github` |
| Secret | 手順4で表示された値 |
| Repository permissions | **Issues**、**Metadata**、**Pull requests**。どれも**Read-only** |
| Subscribe to events | **Issues**、**Issue comment**、**Pull request**、**Pull request review**、**Pull request review comment**、**Pull request review thread** |
| Where can this GitHub App be installed? | アカウントが1つなら**Only on this account**。複数なら**Any account** |

非公開のAppは、それを持つアカウントにしか入れられません。自分のアカウントとorganizationを一緒に見るなら、**Any account**を選びます。その場合はGitHubの誰でもインストールできますが、記録するのは`allowedAccounts`のイベントだけです。ほかのアカウントがAppを入れたり、変えたり、外したりしたときは、アカウントの名前とインストールのIDだけを残します。

**Create GitHub App**を押します。「You must generate a private key in order to install your GitHub App」と出ますが、鍵が無くても入れられます。鍵は手順7で作ります。次に、Appの設定の**Install App**を開き、アカウントごとに**Install**を選びます。**All repositories**か、見たいリポジトリだけを選んでください。

### 6. 届いたことを確かめる

Appの設定の**Advanced**を開きます。**Recent deliveries**に、GitHubが送ったものとWorkerの応答が並びます。応答の中身は、配送の行の**…**を押し、出てきた**Response**を開くと見えます。

| 応答 | 意味 |
| --- | --- |
| 200、`"stored":true` | 記録しました |
| 200、`"reason":"duplicate delivery"` | 記録済みです。何も足していません |
| 202、`"reason":"account not allowed"` | アカウントが`allowedAccounts`にありません。足してデプロイし直します |
| 302 | Accessが止めています。Bypassのアプリを見直します |
| 401、`"error":"bad signature"` | webhookのsecretが、GitHubとWorkerで違います |
| 413 | 本文が5MBを超えています |
| 503 | `GITHUB_WEBHOOK_SECRET`が入っていません |

次に、どれかのリポジトリでissueを作り、`https://observation.example.com/`を開きます。一覧に出れば届いています。

GitHubが配送の記録を残すのは3日です。失敗した配送を自動では送り直しません。原因を直したら、その配送を開いて**Redeliver**を押してください。

### 7. 前からあるissueを足す

Appが知らせるのは、入れた後に起きたことだけです。その前から開いていたissueは、`scripts/backfill-items.ts`を1回流して足します。次のものが要ります。

- GitHubからissueを読むための、Appの秘密鍵。Appの設定の**Credentials** > **Key pairs** > **New key**で作ると、PEMファイルがダウンロードされます。ブラウザが保存するかを尋ねたら、保存してください
- App ID。Appの設定に出ています
- デプロイしたデータベースにつなぐための[`cf`](https://github.com/cloudflare/cf)。Cloudflareのコマンドラインの道具です

```sh
npm install -g cf
cf auth login

export GITHUB_APP_ID='自分のApp ID'
export GITHUB_APP_PRIVATE_KEY_PATH='PEMファイルのパス'
bun scripts/backfill-items.ts --remote
bun scripts/backfill-items.ts --remote --apply
```

1回目は、データベースに何も書きません。件数を表示し、SQLを`artifacts/backfill-items/`に保存します。`--apply`を付けると、そのSQLも流します。足りない行を足すだけなので、何度流してもかまいません。

| 引数 | 意味 |
| --- | --- |
| `--remote` | デプロイしたデータベースを使います。無ければ手元のものを使います |
| `--state all` | 閉じたissueと全部のPRも足します。既定は`--state open`で、開いているissueだけです |
| `--apply` | データベースに書きます |
| `--out <dir>` | 件数とSQLを保存する場所 |

issueを使わない設定のリポジトリは飛ばします。GitHubと食い違っている行は直さず、知らせるだけです。

Workerに秘密鍵は要りません。終わったら、鍵のファイルを消してかまいません。

最後に、足したissueを共通の形の表へ写します。写すまでは、それらのissueが`resources`にありません。台本の説明は[共通の形の表へ写す](#共通の形の表へ写す)にあります。

```sh
bun scripts/backfill-core.ts --remote --apply
```

## 画面

| 住所 | 出るもの |
| --- | --- |
| `/` | 開いているissueとPR。300件まで。`/?state=all`で、閉じたものなども出ます |
| `/item?repo=example/app&number=12` | 1件のissueかPRと、最近の500件のイベント |
| `/stats` | 直近30日の統計。イベントの件数は直近7日分です。`/stats?repo=example/app`で1つのリポジトリに絞れます |

画面の時刻は日本時間です。

## API

どちらも、画面と同じくAccessの裏にあります。ログイン済みのブラウザなら、そのまま開けます。台本から読むときは、サービストークンを使います。

### 台本から読む

1. [手順2](#2-cloudflare-accessを前に置く)と同じようにサービストークンをもう1つ作り、ホスト名全体のアプリの**Service Auth**の方針に足します
2. そのClient IDを、`observation.config.json`の`access.apiClientIds`に足します
3. [デプロイし直します](#更新)

```sh
curl "https://observation.example.com/api/items?repo=example/app&label=bug" \
  -H "CF-Access-Client-Id: $CLIENT_ID" -H "CF-Access-Client-Secret: $CLIENT_SECRET"
```

`apiClientIds`にあるサービストークンで読めるのは`/api/`だけです。画面はWorkerが断ります。

### /api/items

`GET /api/items`は、issueとPRのいまの状態を、更新の新しい順に返します。

| 引数 | 既定 | 意味 |
| --- | --- | --- |
| `repo` | 全部 | `owner/repo`。複数はカンマで区切ります |
| `state` | `open` | `open`、`closed`、`merged`、`deleted`、`transferred`、`all` |
| `kind` | `issue` | `issue`、`pr`、`all` |
| `label` | なし | ラベルの名前。`label=bug&label=urgent`のように重ねると、全部が付いたものに絞ります |
| `assignee` | なし | GitHubのユーザー名。重ねると、全員が担当のものに絞ります |
| `body` | 返さない | `body=1`で本文も返します |
| `limit` | `2000` | 1から2000 |

```json
{
  "items": [
    {
      "repo": "example/app",
      "number": 12,
      "kind": "issue",
      "title": "Login fails on Safari",
      "state": "open",
      "url": "https://github.com/example/app/issues/12",
      "author": "example",
      "labels": ["bug"],
      "assignees": [],
      "created_at": "2026-12-01T00:00:00Z",
      "updated_at": "2026-12-02T00:00:00Z",
      "closed_at": null
    }
  ],
  "count": 1,
  "truncated": false
}
```

続きのページはありません。当たる行が`limit`より多いと`truncated`が`true`になるので、条件を絞ってください。中身がまだ届いていない行では、`labels`と`assignees`が`null`です。

### /api/links

`GET /api/links`は、PRとissueのつながりを返します。PRの本文から読み取ります。

| 要求 | 返すもの |
| --- | --- |
| `/api/links?issue=12&repo=example/app` | このissueを指すPR |
| `/api/links?pr=example/app%2334` | このPRが指すissue。`%23`は`#`です |

`links.defaultIssueRepo`を設定すると、`repo`を省けます。設定が無いまま省くと400です。

```json
{
  "issue": { "repo": "example/app", "number": 12 },
  "prs": [
    {
      "repo": "example/app",
      "number": 34,
      "kind": "closes",
      "title": "Fix login on Safari",
      "state": "merged",
      "url": "https://github.com/example/app/pull/34",
      "updated_at": "2026-12-03T00:00:00Z"
    }
  ]
}
```

| `kind` | 当たる書き方 |
| --- | --- |
| `closes` | `Closes`、`Fixes`、`Resolves`などの語の後 |
| `refs` | `Refs`か`Ref`の後。または、それだけを書いた行 |
| `mention` | 本文のほかの場所 |

`owner/repo#12`とissueのURLは、どこに書いても数えます。番号だけの`#12`を数えるのは、上の語の後だけです。ほかの場所ではPRの番号のことも多いためです。本文のほかの場所の`#12`も数えるには、そのリポジトリを`links.bareRefRepos`に足します。そのときも、`PR`か`pull request`の直後の番号は数えません。

返すのは、webhookが届いたPRだけです。前からあるissueを足す台本は、つながりを足しません。

## YonabeにPRを頼む

[Yonabe](https://github.com/konaito/yonabe)は、自分のCloudflareアカウントでClaude Codeを動かし、issueからPRを作る道具です。つないでおくと、スマホのGitHubなどからissueに`yonabe`ラベルを付けるだけで、Yonabeが動き始めます。使わないなら、この節は飛ばしてください。

1. Yonabeの[APIでissueを直す](https://github.com/konaito/yonabe/blob/main/README.ja.md#apiでissueを直す)の用意をします。APIトークンと、サービストークンのClient IDとClient Secretが手に入ります
2. `observation.config.json`に、自分のYonabeと、頼める人を足します

   ```json
   "yonabe": { "url": "https://yonabe.example.com", "senders": ["example"] }
   ```

3. 3つの値をWorkerに入れます。コマンドごとに値を尋ねられます

   ```sh
   bunx void secret put YONABE_ACCESS_CLIENT_ID
   bunx void secret put YONABE_ACCESS_CLIENT_SECRET
   bunx void secret put YONABE_API_TOKEN
   ```

   Yonabeの既定と違うモデルを使うなら、`YONABE_MODEL`も入れます。例は`claude-haiku-5-5`です
4. [デプロイし直します](#更新)
5. リポジトリごとにラベルを作ります。Appは書き込めないので、自分の[GitHub CLI](https://cli.github.com)のログインを使います

   ```sh
   bun scripts/yonabe-label.ts example/app
   ```

   `bun scripts/yonabe-label.ts --list`は、Appから見えるリポジトリと、ラベルがあるかを一覧します。[手順7](#7-前からあるissueを足す)のApp IDと秘密鍵が要ります。既定は30件で、`--limit N`で変えられます

動き始めるのは、`senders`の人が、開いているissueにこのラベルを付けたときだけです。ほかのラベル、PR、閉じたissueでは動きません。もう一度頼むときは、ラベルを外して付け直します。

結果はissueの画面に出ます。受け付けたか、断られた理由、run、PRが並びます。Yonabeにつながらないときと5xxが返ったときは、3回まで試します。ほかのエラーでは試し直しません。

## 設定

`observation.config.json`を直したら、[デプロイし直してください](#更新)。知らないキーや形の違う値があると、エラーで止まります。

| キー | 既定 | 意味 |
| --- | --- | --- |
| `name` | 必須 | Workerの名前。導入した後に変えると、別のWorkerができます |
| `allowedAccounts` | 必須 | 記録するGitHubのユーザーとorganization |
| `accountId` | なし | CloudflareのアカウントID |
| `domain` | なし | 自分のホスト名。無ければworkers.devに出しますが、手元では試していません |
| `workersSubdomain` | なし | 自分のアカウントの`.workers.dev`の前の部分。`domain`を書くなら要りません |
| `database` | `name`と同じ | D1のデータベースの名前 |
| `access.teamDomain`、`access.aud` | なし | Accessのチームとアプリ。`access`が無い間は、Workerに外から届く住所を付けません |
| `access.apiClientIds` | なし | `/api/`を読めるサービストークンのClient ID |
| `access.hookClientIds`、`access.eventClients`、`targets`、`watches` | なし | まだ作っている途中のHookのためのキー。[Hookのためのキー](#hookのためのキー)を見てください |
| `yonabe.url` | なし | 自分のYonabeの住所 |
| `yonabe.senders` | なし | `yonabe`ラベルで頼めるGitHubのユーザー。`yonabe.url`を書くなら必須です |
| `repoAliases` | なし | 名前を変えたリポジトリ。データベースにある名前を`stored`に、新しい名前を`shown`に書きます |
| `links.defaultIssueRepo` | なし | `/api/links?issue=`で`repo`を省いたときのリポジトリ |
| `links.bareRefRepos` | なし | PRの本文の、番号だけの`#12`をissueとして数えるリポジトリ。[/api/links](#apilinks)を見てください |
| `links.ignoredPrefixes` | なし | 直後の`#12`を数えない語。例は、ほかの課題管理の名前です |
| `sources` | なし | まだ作っている途中の、GitHub以外の外部サービスを観測するためのキー。今は形を検査するだけで、書いても何も読みません。形は[設計](docs/design/phase-4-sources.md)の3.2と7章にあります |

GitHubでリポジトリの名前を変えると、イベントは新しい名前で届き、前の行とつながらなくなります。`repoAliases`に足すと、同じリポジトリとして扱います。住所とAPIでは、どちらの名前も使えます。

秘密の値はこのファイルに書きません。`bunx void secret put`でWorkerに入れます。

| 名前 | 要るとき |
| --- | --- |
| `GITHUB_WEBHOOK_SECRET` | いつも |
| `YONABE_ACCESS_CLIENT_ID`、`YONABE_ACCESS_CLIENT_SECRET`、`YONABE_API_TOKEN` | Yonabeを使うとき |
| `YONABE_MODEL` | Yonabeを使うとき。無くても動きます |
| `HOOK_SECRETS` | トークンや鍵を送るHookを使うとき。[Hookのためのキー](#hookのためのキー)を見てください |

### Hookのためのキー

Hookは、選んだイベントが届いたときにHTTPの要求を送る仕組みです。まだ作っている途中です（[#18](../../issues/18)）。次のキーは今から書けますが、使う処理はまだありません。書かなければ、何も変わりません。

```json
"access": {
  "teamDomain": "https://example.cloudflareaccess.com",
  "aud": "0000000000000000000000000000000000000000000000000000000000000000",
  "apiClientIds": [],
  "hookClientIds": ["00000000000000000000000000000000.access"],
  "eventClients": [{ "clientId": "00000000000000000000000000000000.access", "source": "ci" }]
},
"targets": { "notify": { "origin": "https://notify.example.com" } },
"watches": [{ "id": "status", "target": "notify", "path": "/status.json" }]
```

| キー | 意味 |
| --- | --- |
| `access.hookClientIds` | Hookを読み書きできるサービストークンのClient ID |
| `access.eventClients` | `/api/events`にイベントを送れるサービストークン。そのトークンが送ったイベントには、`source`の値が付きます。`github`、`github-`で始まる名前、`schedule`、`watch`、`manual`、`hook`、`source`は使えません |
| `targets` | Hookと`watches`が要求を送ってよい相手の一覧。自分で決めた名前と、`origin`を書きます。`origin`は`https://`とホスト名だけです。パス、ポート、IPアドレス、`localhost`、自分の`domain`は断ります |
| `watches` | 定期に読むURL。中身が変わると、イベントになります |

- `hookClientIds`と`eventClients`を書かなければ、Hookを変えられるのも、イベントを送れるのも、ブラウザでログインした自分だけです
- `apiClientIds`のトークンは、Hookを読めますが、変えられません。すでに配ったトークンに、書く権限は増えません
- 宛先がこのWorkerと同じCloudflareのゾーンにあると、要求はその宛先のAccessのログインとWAFの規則を通らずに届きます

`watches`の1件には、次のキーを書きます。

| キー | 既定 | 意味 |
| --- | --- | --- |
| `id` | 必須 | 自分で決める名前 |
| `target` | 必須 | `targets`にある名前 |
| `path` | 必須 | 読むパス。`/`で始めます |
| `everyMinutes` | `15` | 読む間隔（分）。最小は5です |
| `select` | 全体 | 応答のJSONのうち、比べる部分。例は`incidents`や`page.status`です。時刻のように毎回変わる値を外すために使います |
| `headers` | なし | 付けるheader。秘密の値は、値そのものではなく`{{secret.<名前>}}`と書きます |

秘密の値は、Workerの1つのsecret`HOOK_SECRETS`に、1行のJSONでまとめて入れます。外側のキーは`targets`の名前、内側のキーは`{{secret.<名前>}}`に書く名前です。要求に差し込めるのは、その宛先の値だけです。

```sh
bunx void secret put HOOK_SECRETS
```

値を尋ねられるので、`{"notify":{"token":"自分のトークン"}}`のように入れます。headerには`"authorization": "Bearer {{secret.token}}"`と書けます。

- 値に使えるのは、ASCIIの表示できる文字だけです。JSONの全体は5KBまでです
- もう一度流すと、全体が置き換わります。前の値はCloudflareから読み出せません。控えを安全な場所に残し、1つ足すときも全体を入れ直してください

## 保存するもの

全部、自分のCloudflareアカウントの1つのD1に入ります。

| 表 | 中身 |
| --- | --- |
| `events` | 自分のアカウントから届いた配送。1件が1行で、本文も900KBまで残します |
| `items` | issueとPRのいまの状態 |
| `item_meta` | ラベル、担当者、本文 |
| `links` | どのPRがどのissueを指すか |
| `yonabe_requests` | Yonabeに頼んだことと、その結果 |
| `foreign_installations` | Appを入れたほかのアカウントの名前と、インストールのID |
| `resources` | 観測した対象のいまの状態。[共通の形の表](#共通の形の表へ写す)です。いまはissueとPRです |
| `observation_events` | 観測した変化。1件が1行の、共通の形の表です。GitHubの本文は`events`にだけ残します |
| `resource_relations` | 観測した対象の間のつながり。共通の形の表です。いまは、どのPRがどのissueを指すかです |

- privateのリポジトリの題、本文、コメントも入ります
- 自動では何も消しません。GitHubでissueを消すと、ここでは`deleted`の印が付きますが、中身は残ります。Appを外しても残ります
- `events`は増え続けます。D1の1つのデータベースに入るのは、無料プランで500MB、Workers Paidで10GBです

## 費用

Cloudflareの[Workers](https://developers.cloudflare.com/workers/platform/pricing/)、[D1の料金](https://developers.cloudflare.com/d1/platform/pricing/)、[D1の上限](https://developers.cloudflare.com/d1/platform/limits/)、[Zero Trust](https://www.cloudflare.com/plans/zero-trust-services/)のページにある、2026年12月時点の値です。

| | 無料プラン | Workers Paid |
| --- | --- | --- |
| 基本料金 | 0ドル | 月5ドルから |
| Workerの要求 | 1日10万件 | 月1,000万件まで込み |
| WorkerのCPU時間 | 要求1件に10ミリ秒 | 月3,000万ミリ秒まで込み |
| D1の読んだ行 | 1日500万行 | 月250億行まで込み |
| D1の書いた行 | 1日10万行 | 月5,000万行まで込み |
| D1の容量 | 全部で5GB、データベース1つに500MB | 5GBまで込み、データベース1つに10GB |
| Zero Trust | 50人まで0ドル | 同じ |

- 配送1件が、Workerの要求1件です。D1は索引への書き込みも数えるので、1件で数行を書きます
- 無料プランで1日の上限に届くと、D1は00:00 UTCまで問い合わせを断ります。その間に失敗した配送は、自動では送り直されません
- 無料プランで足りるかは測っていません。特に、大きい配送がCPU時間の10ミリ秒に収まるかは分かりません
- ドメインの料金とYonabeの費用は別です

## 安全

- **何も設定しなければ、外からは届きません。** 設定に`access`が無い間は、Workerに外から届く住所を付けません。ログインの印が無い、期限切れ、別のアプリのもののどれかなら、Accessを通った要求でもWorkerが断ります
- **webhookの道は、インターネットの誰からでも届きます。** 記録するのは、`X-Hub-Signature-256`が正しい要求だけです。webhookのsecretを知っている人は偽のイベントを書けるので、パスワードと同じに扱ってください
- **Appにできるのは、** issue、PR、metadataを読むことだけです。秘密鍵があれば、Appを入れた全部のアカウントのそれらを読めます。サーバやリポジトリには置かないでください
- **誰がログインできるかは、** Accessの方針で決まります。このアプリでは決めません。通った人は、privateのリポジトリも含めて全部を見られます
- `apiClientIds`に無いサービストークンで届くのは、`/__void/`にあるVoidの状態の確認だけです

## 更新

```sh
git pull
bun install
export CF_ACCESS_CLIENT_ID='自分のClient ID'
export CF_ACCESS_CLIENT_SECRET='自分のClient Secret'
export CF_ACCESS_READINESS_ORIGIN=https://observation.example.com
bunx void deploy --platform cloudflare
```

設定を変えたときも、`git pull`を除いて同じコマンドを流します。新しいマイグレーションはデプロイの中で当たります。新しい版が応答しなければ、Voidが前の版に戻します。マイグレーションは戻しません。

別のコンピューターから更新するときは、先に`observation.config.json`と`void.lock.json`をそこへ写してください。

### 共通の形の表へ写す

`resources`、`observation_events`、`resource_relations`の3つは、GitHub以外の観測対象にも使う共通の形の表です。新しい版のWorkerは、webhookを受けるたびに、既存の表とこの3つの表の両方に書きます。この3つの表が無い版から更新したときは、前から積んである行を`scripts/backfill-core.ts`で写します。

```sh
bun scripts/backfill-core.ts --remote
bun scripts/backfill-core.ts --remote --apply
```

1回目は、データベースに何も書きません。写す件数を文ごとに数えて表示し、`artifacts/backfill-core/`に保存します。`--apply`を付けると、数えてから写します。既存の表は読むだけで、書き換えません。写した行は次から飛ばすので、何度流してもかまいません。2回目に写す件数は0になります。

次のときにも流します。

- `scripts/backfill-items.ts`か`scripts/backfill-links.ts`を`--apply`で流した後
- 前の版に戻した後、新しい版を出し直したとき
- Workerのログに、共通の形の表への書き込みの失敗が出たとき

| 引数 | 意味 |
| --- | --- |
| `--remote` | デプロイしたデータベースを使います。無ければ手元のものを使います |
| `--apply` | データベースに書きます |
| `--out <dir>` | 件数と流したSQLを保存する場所 |

`--remote`には`cf`が要ります。入れ方は「7. 前からあるissueを足す」にあります。

### 前の版に戻す

- Workerだけを戻すときは、端末から`bunx void project rollback --platform cloudflare`を打ちます。データベースは戻りません。2つの版でマイグレーションが違うと、その一覧を出して続けるかを聞きます。端末の無いところでは流せません
- コードだけを前のコミットに戻して、デプロイし直してもかまいません。そのときも、`db/migrations/`のSQLと`meta/`、`db/schema.ts`の表は、そろえて残します
- Cron Triggerのある版から戻すときは、`void project rollback`の出力に`This rollback keeps the current domains, routes, and schedules.`の行があるかを見ます
  - この行が無ければ、VoidはCron Triggerを戻す先の版に合わせます。戻す先の版に無ければ、Cron Triggerは消えます
  - この行があれば、Cron Triggerは残ります。2つの版のどちらかがtriggerの記録を持たないときに、こうなります。`void secret put`が作った版は、この記録を持ちません
  - 1つ上の手順でCron Triggerの無いコードを出し直すと、どちらの場合もCron Triggerは消えます
- Cron Triggerが消えた後も、数分の間はCloudflareが予定どおりにWorkerを呼びます。Cloudflareの文書では、最大15分かかります。Cron Triggerの無い版は、何もせずにエラー無しで終わります。2026-12-17にVoid 1.14.0で3回試すと、3分半から8分続きました。Cron Triggerが残っていれば、消すまで続きます
- 戻している間に届いたwebhookは、既存の表にだけ入ります。新しい版に戻したら、`scripts/backfill-core.ts`を流し直します
- `void db restore`は使いません。戻した時点より後に届いた行が消えます

## 片付け

`void project delete`は、Cloudflareにあるものを消しません。次の順に手で消します。

1. GitHubで、Appの設定の**Advanced** > **Delete GitHub App**を選びます。全部のアカウントから外れます。Appの名前を打って確かめると、数分かけて消えます
2. Cloudflareのダッシュボードで、Worker、D1のデータベースの順に消します。どちらも設定に書いた名前です。集めたデータは無くなります
3. Zero Trustで、Accessのアプリ2つを消します。次に、**Access controls** > **Policies**に手順2の方針3つが残っていれば消します。サービストークンは最後に消します。方針が使っているトークンは、Cloudflareが削除を断るためです
4. 手元のフォルダとAppの秘密鍵を消します。`artifacts/`にはissueの本文が入っていることがあります

Yonabeを使っていたなら、そちらのAPIトークンとサービストークンも消してください。

## できないこと

- 5MBを超える配送は断ります。900KBを超える配送では、状態は更新しますが、本文は残しません
- 失敗した配送は、3日のうちに**Redeliver**を押さないと失われます
- 画面は日本語で、時刻は日本時間です。どちらも設定では変えられません
- 試していないこと: 新しいCloudflareアカウント、Workersの無料プラン、独自ドメインの代わりのworkers.dev、手順2と[片付け](#片付け)をCloudflareのダッシュボードで行うこと。2026-12-16から17に、WorkersとZero Trustを使っているアカウントで、[導入](#導入)を最初から最後まで通し、[更新](#更新)のとおりにデプロイし直し、[片付け](#片付け)のとおりに消しました。手順2と片付けのCloudflareの操作は、ダッシュボードの代わりに`cf`で行いました

## 開発

手元で動かすだけなら、CloudflareのアカウントもGitHub Appも要りません。

```sh
bun install
printf 'DEV_NO_AUTH=1\nGITHUB_WEBHOOK_SECRET=local-test-secret\n' > .env
bunx void db migrate
bun run dev    # http://127.0.0.1:5317
```

別の端末から見本のイベントを送り、画面を読み込み直します。

```sh
WEBHOOK_SECRET=local-test-secret bun scripts/send-webhook.ts \
  http://127.0.0.1:5317/webhook/github issues test/fixtures/issues-opened.json
```

見本は、アカウント`example`から届いた形です。`observation.config.json`がすでにあり、そこに`example`が無いと、202が返って記録されません。

```sh
bun test
bun run typecheck
```

`DEV_NO_AUTH`が使えるのはlocalhostだけで、`.env`はデプロイされません。`db/schema.ts`を変えたら、`bunx void db generate`を流し、できたマイグレーションをコミットします。すでにあるものは書き換えないでください。

## ライセンス

[MIT](LICENSE)
