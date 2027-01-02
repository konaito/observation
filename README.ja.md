# observation

observationは、[issue-observatory](https://github.com/konaito/issue-observatory)の写しから始めました。GitHubに限らず外部のシステムを観測し、状態が変わったら仕事を始める仕組みに広げている途中です。このREADMEには、いま動く機能だけを書いています。この先の要件は[docs/requirements.md](docs/requirements.md)にあり、まだ使えない機能を含みます。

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
- issueに`action`ラベルを付けると、[action](https://github.com/konaito/action)にPRを頼めます。使わなくてもかまいません。[設定](#actionにprを頼む)
- イベントが届いたとき、決めたURLの中身が変わったとき、決めた時刻に、自分の選んだ相手へHTTPの要求を送れます。頼んだ仕事が終わるまで状態を読み、人の承認や答えを待つこともできます。使わなくてもかまいません。[Hook](#hook)
- Gmail、Googleカレンダー、議事録、Slack、freeeを観測できます。使わなくてもかまいません。[Source](#source)

GitHubとほかのサービスからは読むだけです。Appに書き込みの権限は付けません。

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
  W -.->|"actionラベル、任意"| Y[action]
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
| `/inbox` | 自分の番。[答えを待っているもの](#人の承認確認答えを待つ)の一覧です。1件を開くと、送ろうとしている要求と、答えるとどうなるかを見てから答えられます |
| `/overview` | 止まったHookとSource、直近の失敗、実行の状態ごとの件数。設定したAIの判定が動いていないときは、その理由も出ます |
| `/hooks` | [Hook](#hook)の一覧。見本から作り、過去のイベントで確かめ、有効にします。止める、直す、消すこともできます |
| `/executions` | Hookが送った要求の一覧。1件を開くと、要求と相手の応答が出ます。要求の見出しは「送る要求」か「送った要求」で、決まりは[設計](docs/design/phase-6-dashboard.md)の3.3にあります。失敗したものはやり直せます |
| `/events` | 届いたイベントの一覧。`source`と`type`で絞れます。1件を開くと、中身と、そのイベントで動いたHookが出ます。そのイベントをきっかけにするHookも作り始められます |
| `/resources` | 観測したもの（issue、メール、予定など）のいまの状態の一覧。題で探せます。1件を開くと、つながっているものと、最近のイベントが出ます。つながりは、人が足し、外すこともできます |
| `/settings` | 設定と秘密の値のうち足りないものと、その直し方。Source、宛先、AIの判定、Accessの設定も出ます。AIの判定は、動いているかと、直近24時間の回数と額が分かります。読むだけで、秘密の値は、あるか無いかだけを出します |

画面の時刻は日本時間です。

`/inbox`から下の画面には、次の決まりがあります。

- **ログインのcookieを持つものは、その人と同じことができます。** ブラウザを操作するAIや台本にログイン済みのブラウザを渡すと、画面に出る値を全部読め、承認も押せます。AIには、[`/mcp`](#mcpサーバー)か、読むだけの`apiClientIds`のトークンを渡してください
- 書き込みは、同じ画面から送られたものだけを通します。ほかのサイトが作ったフォームや、どこから送られたか分からない要求は、ログイン中のブラウザから届いても403です。ほかのサイトの枠の中では開きません
- JavaScriptを使わず、scriptと外の画像を全部止めています。CloudflareのゾーンでWeb Analyticsを使っていると、Cloudflareが足すscriptもここで止まり、ブラウザのコンソールに誤りが1つ出ます。画面の動きは変わりません
- 人の番が来た知らせから、答える画面を直に開けます。`/hooks/new`の見本「人の番を知らせる」で作ったHookは、その1件のURLを本文に入れて送ります
- `/resources`の1件の画面で、2つのものの間に関連を足せます。会議と案件のように、両方のデータに同じidが無いつながりを残すためのものです。足せるのも外せるのも、画面を開いた人だけです。サービストークンと`/mcp`からは書けません。外せるのは、人が足した関連だけです。足したことと外したことは、書いた人のメールと一緒に`manual.relation.added`と`manual.relation.removed`のイベントに残り、Hookのきっかけにも使えます
- 試したブラウザはChromeだけです。スマホの画面も、Chromeの幅を390にして試しました。iPhoneのSafariでは試していません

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

## actionにPRを頼む

[action](https://github.com/konaito/action)は、自分のCloudflareアカウントでClaude Codeを動かし、issueからPRを作る道具です。つないでおくと、スマホのGitHubなどからissueに`action`ラベルを付けるだけで、actionが動き始めます。使わないなら、この節は飛ばしてください。

1. actionの[APIでissueを直す](https://github.com/konaito/action/blob/main/README.ja.md#apiでissueを直す)の用意をします。APIトークンと、サービストークンのClient IDとClient Secretが手に入ります
2. `observation.config.json`に、自分のactionと、頼める人を足します

   ```json
   "action": { "url": "https://action.example.com", "senders": ["example"] }
   ```

3. 3つの値をWorkerに入れます。コマンドごとに値を尋ねられます

   ```sh
   bunx void secret put ACTION_ACCESS_CLIENT_ID
   bunx void secret put ACTION_ACCESS_CLIENT_SECRET
   bunx void secret put ACTION_API_TOKEN
   ```

   actionの既定と違うモデルを使うなら、`ACTION_MODEL`も入れます。例は`claude-haiku-5-5`です
4. [デプロイし直します](#更新)
5. リポジトリごとにラベルを作ります。Appは書き込めないので、自分の[GitHub CLI](https://cli.github.com)のログインを使います

   ```sh
   bun scripts/action-label.ts example/app
   ```

   `bun scripts/action-label.ts --list`は、Appから見えるリポジトリと、ラベルがあるかを一覧します。[手順7](#7-前からあるissueを足す)のApp IDと秘密鍵が要ります。既定は30件で、`--limit N`で変えられます

動き始めるのは、`senders`の人が、開いているissueにこのラベルを付けたときだけです。ほかのラベル、PR、閉じたissueでは動きません。もう一度頼むときは、ラベルを外して付け直します。

ラベルの名前は、変えなければ`action`です。別の名前にするときは、`action`に`label`を足して、[デプロイし直します](#更新)

```json
"action": { "url": "https://action.example.com", "senders": ["example"], "label": "acme-bot" }
```

大文字と小文字は区別しません。`scripts/action-label.ts`は`observation.config.json`から名前を読むので、ラベルを作る前に名前を書いてください。別の名前にすると、`action`という名前のラベルでは何も起きません。

結果はissueの画面に出ます。受け付けたか、断られた理由、run、PRが並びます。actionにつながらないときと5xxが返ったときは、3回まで試します。ほかのエラーでは試し直しません。

### ラベルをHookに任せる

ここまでの設定では、ラベルのwebhookを受けたWorkerが、その場でactionを呼びます。同じことを[Hook](#hook)でもできます。いまの形で困っていなければ、移さなくてかまいません。移すと、次のことができます。

- actionが429で断ったとき、時刻を待って送り直します。ラベルを付け直さずに済みます
- runが終わるまで、Workerが状態を読みます。PRができた、失敗した、質問があるといった結果がイベントになり、別のHookを動かせます
- 頼む前に、人の承認を待てます

その代わり、ラベルを付けてから頼むまでの時間は、数秒から1分ほどに延びます。

移す間は、いまの形とHookの両方を動かします。どちらも、webhookの配送のIDを`Idempotency-Key`に入れて送ります。actionは、同じ値の2つ目には前と同じrunを返すので、runは1つです。次の順に進めれば、ラベルを付けても頼まれない時間はできません。

始める前に、[最初のHookを動かす](#最初のhookを動かす)を通してください。そこで作ったトークンと、`api`の関数を使います。

1. **送る相手を足します。** `observation.config.json`の`targets`に、自分のactionと、知らせを受け取る相手を足します。いまある`action`のキーはそのまま残します。`notify`は、鍵をheaderで受け取る自分の相手です

   ```json
   "targets": {
     "action": { "origin": "https://action.example.com" },
     "notify": { "origin": "https://notify.example.com" }
   }
   ```

2. **鍵を入れて、出し直します。** `bunx void secret put HOOK_SECRETS`を流し、次の形で入れます。`action`の3つは、`ACTION_ACCESS_CLIENT_ID`、`ACTION_ACCESS_CLIENT_SECRET`、`ACTION_API_TOKEN`に入れたものと同じ値です。ほかの宛先の値があれば、一緒に入れます。その後で[デプロイし直します](#更新)

   ```json
   {
     "action": { "clientId": "自分のClient ID", "clientSecret": "自分のClient Secret", "token": "actionのAPIトークン" },
     "notify": { "token": "自分のトークン" }
   }
   ```

   1行にして入れてください。`ACTION_`で始まる3つは、移した後も消しません。issueの画面がrunとPRを読むときと、元に戻すときに使います
3. **失敗を知らせるHookを作ります。** [止まったことを知らせるHook](#止まるときと止まったことの知らせ)と、[人の番を知らせるHook](#人の番を知らせる)を、有効にして作ります。頼めなかったことに、画面を開かなくても気づけるようにするためです
4. **ラベルを受け持つHookを書きます。** 次の中身で`action.json`を作ります

   ```json
   {
     "definition": {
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
         "body": {
           "repo": "{{event.payload.repository.full_name}}",
           "issue": "{{event.payload.issue.number}}",
           "source": "observation"
         },
         "acceptStatus": [403, 404, 409, 422],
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
       },
       "policy": { "maxPerHour": 20 }
     }
   }
   ```

   - `["example"]`は、設定の`action.senders`と同じ一覧にします
   - 設定に`action.label`を書いたなら、`event.payload.label.name`の条件の`value`も同じ名前にします。2つの名前が違うと、Hookは自分のラベルで頼みません。手順7の後は、issueの画面の表に「Hook の条件に合わなかった」と出ます。`action`という名前のラベルは、表に行が出ないままactionに頼みます
   - `ACTION_MODEL`を使っているなら、`body`に`"model": "claude-haiku-5-5"`のように足します
   - `acceptStatus`の4つは、閉じたissueや、actionにトークンの無いリポジトリで返ります。1つのissueの失敗として扱い、Hookは止めません。トークンの誤りで返る401は入れないので、3件続くとHookが止まります
   - `maxPerHour`は、1時間に付けるラベルの数より大きくします。超えるとHookが止まり、残りのラベルは頼まれません
5. **止めたまま作り、過去のラベルで試します。** 自分がラベルを付けた開いているissueで`"matched":true`、ほかの人が付けたものや閉じたissueで`false`なら、条件は合っています。まだ何も送りません

   ```sh
   api hooks --data @action.json
   HOOK=h_0123456789ab   # 返ったid
   api "hooks/$HOOK/test" --data '{}'
   ```

6. **有効にします。** ここから、1つのラベルで2つの要求がactionに届きます

   ```sh
   api "hooks/$HOOK" -X PATCH --data '{"version":1,"enabled":true}'
   ```

   小さいissueに1回ラベルを付け、2分ほど待って、次の3つを見ます

   | 見る所 | 期待する値 |
   | --- | --- |
   | `api "executions?hook=$HOOK"` | `status`が`sent`、`responseStatus`が200、`runId`がある |
   | issueの画面 | 「受け付けた」。runのIDが、上の`runId`と同じ |
   | action | そのissueのrunが1つ |

7. **Hookだけにします。** 設定の`action`に`hook`を足して、[デプロイし直します](#更新)。Workerはwebhookを受けたときにactionを呼ばなくなり、Hookだけが頼みます。もう1回ラベルで試すと、`responseStatus`は202になります

   ```json
   "action": { "url": "https://action.example.com", "senders": ["example"], "hook": "h_0123456789ab" }
   ```

移した後も、結果は同じissueの画面に出ます。Hookが送り終えるまでは「Hook に任せた」と出て、理由の欄に「Hook の判定を待っている」「承認待ち」などが並びます。

元の形に戻すときは、次の順に進めます。

1. Hookは有効のまま、設定の`action.hook`を消して[デプロイし直します](#更新)。ここから、また両方が頼みます
2. 2分ほど待ってから、送る前の実行が残っていないのを見ます

   ```sh
   api hooks                                    # tickのlastRunAtが、出し直した時刻より後
   api "executions?hook=$HOOK&status=pending"   # {"executions":[]}
   api "executions?hook=$HOOK&status=waiting"   # {"executions":[]}
   ```

   `lastRunAt`は世界標準時です。残っていれば、空になるまで待ちます。承認を待っているものには、先に答えます。確かめずにHookを止めると、出し直す直前に付けたラベルが、どちらからも頼まれずに終わります
3. Hookを止めます。`version`には、いまの版の番号を書きます

   ```sh
   api "hooks/$HOOK" -X PATCH --data '{"version":1,"enabled":false}'
   ```

Hookだけにしていた間にラベルを付け、画面を一度も開かなかったissueでは、戻した後の表が「送信中」のまま残ります。actionにはもう頼んであるので、ラベルを付け直す必要はありません。実際の結果は`api "executions?hook=$HOOK"`で読めます。表も直したいときは、戻す前にそのissueの画面を1回ずつ開いてください。戻した後に気づいたときは、設定の`action.hook`をもう一度書いて出し直し、画面を開いてから、同じ順で戻します。その間もラベルが頼まれるよう、先にHookを有効にしてください。

## Hook

Hookは、選んだイベントが届いたときに、決めた相手へHTTPの要求を送る仕組みです。たとえば、`bug`ラベルが付いたらチャットに知らせる、外のサービスの状態が変わったら自分の道具を呼ぶ、といったことに使います。決まった時刻に送ることもできます。

- 送るのは、毎分動く処理です。イベントが届いてから送るまで、1分ほどかかります
- 送れる相手は、`observation.config.json`の`targets`に書いたホストだけです
- 作ったHookは止まっています。過去のイベントで試してから、有効にします
- [画面](#画面)の`/hooks`からも、APIからも使えます。下の手順はAPIで書いています

### 最初のHookを動かす

issueに`hook-test`ラベルを付けると、そのissueにコメントするHookを作ります。送る相手はGitHubのAPIです。これで動くことを確かめてから、相手を自分のものに変えてください。

始める前に、Appを入れたリポジトリを1つ選び、`hook-test`というラベルと、試すためのissueを作ります。

1. **GitHubのトークンを作ります。** GitHubの**Settings** > **Developer settings** > **Personal access tokens** > **Fine-grained tokens** > **Generate new token**を開きます。**Repository access**は**Only select repositories**にして、選んだリポジトリだけを入れます。**Permissions**では、リポジトリの**Issues**を**Read and write**にします
2. **Hookを変えるためのサービストークンを作ります。** [手順2](#2-cloudflare-accessを前に置く)と同じように、Accessのサービストークンをもう1つ作り、ホスト名全体のアプリの**Service Auth**の方針に足します
3. **設定に足します。** `observation.config.json`の`access`に`hookClientIds`を、一番外側に`targets`を足します

   ```json
   "access": {
     "teamDomain": "https://example.cloudflareaccess.com",
     "aud": "0000000000000000000000000000000000000000000000000000000000000000",
     "hookClientIds": ["手順2で作ったトークンのClient ID"]
   },
   "targets": { "github": { "origin": "https://api.github.com" } }
   ```

4. **GitHubのトークンをWorkerに入れます。** 次のコマンドが値を尋ねるので、`{"github":{"token":"手順1のトークン"}}`と入れます。外側の`github`は、`targets`に付けた名前です

   ```sh
   bunx void secret put HOOK_SECRETS
   ```

5. [デプロイし直します](#更新)
6. **Hookを書きます。** 次の中身で`hook.json`を作ります

   ```json
   {
     "definition": {
       "name": "hook-testラベルが付いたらコメントする",
       "trigger": { "event": "github.issue.labeled" },
       "conditions": [
         { "path": "event.payload.label.name", "op": "eq", "value": "hook-test" }
       ],
       "action": {
         "type": "http",
         "target": "github",
         "method": "POST",
         "path": "/repos/{{event.payload.repository.owner.login}}/{{event.payload.repository.name}}/issues/{{event.payload.issue.number}}/comments",
         "headers": {
           "authorization": "Bearer {{secret.token}}",
           "accept": "application/vnd.github+json"
         },
         "body": { "body": "observationのHookから送りました。" }
       }
     }
   }
   ```

7. **Hookを作ります。** 最初の5行は、この後のコマンドを短くするためのものです

   ```sh
   export OBSERVATION=https://observation.example.com
   export HOOK_CLIENT_ID='手順2のClient ID'
   export HOOK_CLIENT_SECRET='手順2のClient Secret'
   api() { curl -sS "$OBSERVATION/api/$1" -H "CF-Access-Client-Id: $HOOK_CLIENT_ID" \
     -H "CF-Access-Client-Secret: $HOOK_CLIENT_SECRET" -H 'content-type: application/json' "${@:2}"; echo; }

   api hooks --data @hook.json
   ```

   `{"hook":{"id":"h_0123456789ab","version":1,"enabled":false, ...}}`が返ります。誤りがあれば、`details`に場所と理由が並びます。返った`id`を控えます

   ```sh
   HOOK=h_0123456789ab
   ```

8. **試します。** GitHubで、試すためのissueに`hook-test`ラベルを付けてから、次を打ちます。まだ何も送りません

   ```sh
   api "hooks/$HOOK/test" --data '{}'
   ```

   `results`に、このHookの`trigger`に当たる最近のイベントが、新しい順に並びます。`"matched":true`なら、条件に合っています。`request`は送ることになる要求です。秘密の値は`{{secret.token}}`のまま出ます。`results`が空なら、`trigger.event`の綴りが違うか、イベントがまだ届いていません
9. **有効にします。** 動くのは、この後に届いたイベントだけです

   ```sh
   api "hooks/$HOOK" -X PATCH --data '{"version":1,"enabled":true}'
   ```

10. **もう一度ラベルを付けます。** issueの`hook-test`ラベルを外して付け直し、1、2分待ちます。issueにコメントが付けば動いています。送った記録は次で読めます

    ```sh
    api "executions?hook=$HOOK"
    ```

コメントが付かないときは、次を見ます。

| 見るもの | 意味 |
| --- | --- |
| `api hooks`の`tick`が`null` | 毎分の処理がまだ動いていません。Cloudflareの文書では、デプロイしてから動き始めるまで最大15分かかります。2026-12-17に試すと、9分から11分半でした |
| `api hooks`の`tick.lastError` | 毎分の処理の、直前の失敗の理由。`null`なら失敗していません |
| `api "executions?hook=$HOOK"`が空 | 有効にした後のイベントが届いていないか、条件に合っていません。`test`で見ます |
| 実行の`status`が`failed` | `api executions/<実行のid>`の`responseStatus`と`responseExcerpt`に、相手の応答があります |

試し終わったら、止めるか消します。

```sh
api "hooks/$HOOK" -X PATCH --data '{"version":1,"enabled":false}'
api "hooks/$HOOK" -X DELETE
```

### Discordへ要求を書かずに知らせる

既定の通知先を一度決めると、Hookは要求を省けます。いま使える`kind`は、Discordのwebhookに送る`discord`だけです。

1. **Discordのwebhookを作ります。** Discordのチャンネルの設定で**連携サービス** > **ウェブフック**を開き、webhookを作ってURLを写します。URLは`https://discord.com/api/webhooks/<数字>/<鍵>`の形です
2. **設定に足します。** `observation.config.json`の`targets`にDiscordを足し、一番上の階層に`notify`を書きます。

   ```json
   "targets": { "discord": { "origin": "https://discord.com" } },
   "notify": { "kind": "discord", "target": "discord" }
   ```

3. **URLの2つの部分をWorkerに入れます。** `bunx void secret put HOOK_SECRETS`を流し、ほかの宛先の値も含めたJSONの全体を入れ直します。名前は`webhookId`と`webhookToken`にします。

   ```json
   { "discord": { "webhookId": "URLの数字の部分", "webhookToken": "URLの最後の部分" } }
   ```

4. [デプロイし直します](#更新)

これで、Hookは`action`を省けます。次のHookは、issueに`bug`ラベルが付いたら知らせます。

```json
{
  "definition": {
    "name": "バグが来た",
    "trigger": { "event": "github.issue.labeled" },
    "conditions": [{ "path": "event.payload.label.name", "op": "eq", "value": "bug" }]
  }
}
```

届く文は、Hookの名前とイベントの種類です（例: `バグが来た: github.issue.labeled`）。次の行に、issueかPRのURLが付きます。文を自分で書くときは、`{ "type": "notify", "content": ... }`を使います。

```json
{
  "definition": {
    "name": "バグが来た",
    "trigger": { "event": "github.issue.labeled" },
    "conditions": [{ "path": "event.payload.label.name", "op": "eq", "value": "bug" }],
    "action": { "type": "notify", "content": "バグ: {{event.after.title}}\n{{resource.url}}" }
  }
}
```

- `content`には、`body`と同じ`{{...}}`を差し込めます。`{{secret.<名前>}}`は書けません
- `schedule.triggered`や`hook.stopped`のように、イベント自身のURLが無いときは、URLの行の無い文を送ります
- Discordが求める形は、observationが足します。送り先は`/api/webhooks/{{secret.webhookId}}/{{secret.webhookToken}}?wait=true`です。`allowed_mentions`を`{"parse": []}`にするので、文に`@everyone`があっても誰も呼びません。`user-agent`は`DiscordBot (<自分のURL>, 1.0)`です。自分のURLは、`https://`と`domain`か、workers.devの住所です
- 2,000文字を超える文は、切って`…`で終えます
- 設定に`notify`が無いか、その`target`が`targets`に無いと、`action`を省いたHookと`type`が`notify`のHookは、作るときに断ります。前に作ったHookは、送るときに失敗します
- `GET /api/hooks`は、書いたままの形を返します。`test`と`executions`には、送る要求が出ます
- `notify`を書くと、`/hooks/new`の見本がこの短い形になります

### Hookの定義

| キー | 既定 | 意味 |
| --- | --- | --- |
| `name` | 必須 | 自分で決める名前 |
| `trigger` | 必須 | 動かすきっかけ。`{ "event": "github.issue.labeled" }`か、`{ "schedule": { "cron": "0 9 * * 1-5", "timezone": "Asia/Tokyo" } }`。`event`は10個までの配列にもできます。`schedule`の間隔は5分以上です |
| `trigger.delayMinutes` | 待たない | `event`と一緒に書くと、その分（30日まで）だけ待ってから送ります。`resource.`の条件は、待った後の値で確かめます。「3日たってもissueが開いていたら知らせる」といったことに使います |
| `conditions` | 必須 | 条件の配列。全部が成り立つと送ります。無条件なら`[]`。`{ "any": [ ... ] }`と書くと、その中の1つが成り立てばよい形になります |
| `action` | `{ "type": "notify" }` | 送る要求。`type`は`http`か`notify`です。`notify`は既定の通知先に知らせます。[Discordへ要求を書かずに知らせる](#discordへ要求を書かずに知らせる)を見てください。`http`では`target`、`method`、`path`は必須で、`headers`、`body`、`acceptStatus`、`track`は省けます。`headers`に`x-observation-untrusted`は書けません。`acceptStatus`は、2xxのほかに成功とみなす応答の一覧です |
| `policy.maxPerHour` | `20` | 1時間に始められる実行の数。最大は300です |
| `policy.maxAttempts` | `3` | 1回の実行で送る回数の上限 |
| `action.track` | 追わない | 頼んだ仕事が終わるまで、相手のAPIで状態を読みます。[頼んだ仕事の結果を読む](#頼んだ仕事の結果を読む)を見てください |
| `policy.approval` | `false` | `true`にすると、送る前に人の承認を待ちます。[人の承認、確認、答えを待つ](#人の承認確認答えを待つ)を見てください |
| `policy.review` | `false` | `true`にすると、頼んだ仕事が成功した後に、人の確認を待ちます。`action.track`が要ります |
| `policy.stopOnRunFailures` | `false` | `true`にすると、頼んだ仕事が3件続けて失敗したときもHookを止めます。`action.track`が要ります。[頼んだ仕事の失敗で止める](#頼んだ仕事の失敗で止める)を見てください |
| `policy.cooldownMinutes` | なし | 1から1440までの分数。同じissueなどの同じ対象でこのHookが動いてから、この時間の中に起きた次のイベントでは送りません。後の分は`skipped`として残ります。自分で呼ぶ`run`には当てはめません |

[AIの判定](#aiの判定)の条件のあるHookでは、`policy.cooldownMinutes`を次のように数えます。

- 判定を待つ実行は数えません。判定の前と、判定でtrueになった後に、窓の中に先の実行があるかを見ます
- 窓は、実行を作った時刻どうしで比べます。後に作られた実行が先に送られていると、先に作られた実行が`cooldown`になることがあります
- 呼び直しや混雑で送るのが遅れると、送った時刻どうしは窓より近くなることがあります

イベントの名前は、次の形です。

| `event` | いつ |
| --- | --- |
| `github.issue.created`、`github.pr.created` | 作られたとき |
| `github.issue.labeled`、`github.pr.closed`、`github.pr.synchronize`など | GitHubの`issues`と`pull_request`の[action](https://docs.github.com/en/webhooks/webhook-events-and-payloads)の名前が、最後に付きます |
| `github.pr.merged` | マージされたとき。マージせずに閉じたときは`github.pr.closed`です |
| `github.issue.comment_created`、`github.pr.comment_created`、`github.pr.review_submitted`など | コメントとレビュー |
| `watch.changed` | [`watches`](#hookのためのキー)のURLの中身が変わったとき |
| `hook.stopped` | Hookが[自動で止まった](#止まるときと止まったことの知らせ)とき |
| `execution.succeeded`、`execution.failed`、`execution.cancelled`、`execution.needs_input`、`execution.unknown` | `track`のあるHookが頼んだ[仕事が終わったか、止まった](#頼んだ仕事の結果を読む)とき |
| `execution.expired` | `track`の無いHookの実行が、送る前に待つ間（429、送り直し、承認、AIの判定）に期限を過ぎたときと、届いた時点で[24時間を過ぎていたイベント](#期限を過ぎた要求の知らせ)の実行があったとき。`track`のあるHookでは`execution.failed`になります |
| `intervention.requested`、`intervention.resolved`、`intervention.expired` | [人の番](#人の承認確認答えを待つ)が来たとき、人が答えたとき、答えの無いまま7日たったとき |
| 自分で決めた名前 | [`/api/events`](#自分の道具からイベントを送る)に送ったとき |

1つの条件は`{ "path": ..., "op": ..., "value": ... }`です。

- `op`は、`eq`、`in`、`contains`、`gt`、`gte`、`lt`、`lte`、`exists`、`empty`のどれかです。`"not": true`で逆にし、`"ignoreCase": true`で大文字と小文字を区別しません
- `event.payload`は、GitHubが送った本文です。配列は番号で引きます。例は`event.payload.issue.labels.0.name`です
- `event.after.title`と`event.after.state`は、届いた時点の題と状態です。`event.actor`は操作した人です
- `resource.state`、`resource.title`、`resource.url`は、判定するときのいまの状態です。`resource.detail.labels`と`resource.detail.assignees`は、いまのラベルと担当者です

`path`、`headers`、`body`には、条件の`path`と同じ名前を`{{event.after.title}}`の形で差し込めます。`{{hook.id}}`、`{{hook.name}}`、`{{execution.id}}`も使えます。`{{secret.<名前>}}`を書けるのは`path`と`headers`だけです。`path`に書く決まりは[URLに鍵が入る相手に送る](#urlに鍵が入る相手に送る)にあります。

- 差し込む値が無ければ、送らずに失敗にします
- 組み立てた要求か、文字にして差し込む値の入れ子が1,000段を超えたら、送らずに失敗にします
- `path`に差し込む値は、URLの1つの区切りに収まる形に直します。`example/app`の`/`も`%2F`になるので、持ち主と名前を分けて差し込みます

### 頼んだ仕事の結果を読む

相手が、要求を受け付けたとだけ応答し、仕事は後で終わらせることがあります。そのときは`action`に`track`を書きます。毎分の処理が相手のAPIで状態を読み、仕事が終わるとイベントにします。書かなければ、相手が受け付けたところで終わりです。

次は、`POST /jobs`に`{"job":{"id":"42"}}`と応答し、`GET /jobs/42`で状態を返す相手の例です。action（PRを出す側のアプリ）の例は[ラベルをHookに任せる](#ラベルをhookに任せる)にあります。

```json
"track": {
  "id": "job.id",
  "path": "/jobs/{{run.id}}",
  "state": "job.status",
  "states": { "running": ["queued", "running"], "succeeded": ["success"], "failed": ["failure", "error"] },
  "url": "job.url",
  "error": "job.message"
}
```

| キー | 意味 |
| --- | --- |
| `id` | 必須。送った要求への応答の中で、仕事のIDがある場所 |
| `path` | 必須。状態を読むパス。`{{run.id}}`が、上で読んだIDになります。送った要求と同じ相手に、同じheaderを付けて`GET`で送ります |
| `state` | 必須。状態を読んだ応答の中で、状態がある場所。5つまでの配列にすると、前から順に、`states`に当たる値を探します |
| `states` | 必須。左に`queued`、`running`、`needs_input`、`succeeded`、`failed`、`cancelled`、右に相手の値を並べます。`succeeded`と`failed`は必ず書きます |
| `url` | 人が開くURLがある場所 |
| `artifactUrls` | できあがった物のURLがある場所の配列。10個まで |
| `question` | `needs_input`のときに、質問の文がある場所 |
| `error` | 失敗の理由がある場所 |
| `errorCode` | 失敗の種類を表す、変わらない符号がある場所。200文字までの文字列か数を読みます |
| `retryAt` | 利用上限などで、やり直せるようになる時刻がある場所。1970年からのミリ秒の数（UTC）だけを読みます。文字で書いた時刻は読みません |

- 最初に読むのは、相手が受け付けてから約1分後です。その後は、受け付けてからの時間の1割だけ間を空けます。間隔は1分から60分です。30分で終わる仕事なら、終わってから3分ほどで気づきます
- 24時間たっても終わらなければ、読むのをやめて`execution.unknown`にします。相手が404か410を返したときも同じです
- 仕事が終わると、`execution.`で始まるイベントを1つ書きます。送れなかった要求も`execution.failed`になります。きっかけのissueなどを引き継ぐので、次のHookでも`resource.url`などを使えます
- `event.after`には、`hookId`、`hookName`、`runState`、`runId`、`url`、`artifactUrls`、`error`などが入ります。`event.payload`は、最後に読んだ応答です
- 相手が`POST /api/events`に`causedBy`を付けて知らせると、次の毎分の処理で状態を読みます。間隔を待たずに気づけます

結果は`GET /api/executions`の`runState`、`runUrl`、`artifactUrls`、`runError`、`runErrorCode`、`retryAt`でも読めます。読めなかったときの理由は`checkError`にあります。

終わった仕事の結果で、次のHookを動かせます。次は、上のactionのHookがPRを作ったら知らせる例です。`h_0123456789ab`は、仕事を頼んだHookの`id`に書き換えます。

```json
{
  "definition": {
    "name": "PRができたら知らせる",
    "trigger": { "event": "execution.succeeded" },
    "conditions": [
      { "path": "event.after.hookId", "op": "eq", "value": "h_0123456789ab" },
      { "path": "event.after.artifactUrls", "op": "empty", "not": true }
    ],
    "action": {
      "type": "http",
      "target": "notify",
      "method": "POST",
      "path": "/messages",
      "headers": { "authorization": "Bearer {{secret.token}}" },
      "body": { "text": "PRができた: {{event.after.artifactUrls.0}}", "issue": "{{resource.url}}" }
    },
    "policy": { "maxPerHour": 50 }
  },
  "enabled": true
}
```

### 人の承認、確認、答えを待つ

Hookが人の答えを待つのは、次の3つのときです。どれも、答えの無いまま7日たつと期限が切れます。

| `kind` | いつ | 答え（`decision`） |
| --- | --- | --- |
| `approval` | 要求を送る前。`policy.approval`か、`targets`の`approval`が`true`のとき | `approve`なら次の毎分の処理で送ります。`reject`なら送りません |
| `review` | 頼んだ仕事が成功した後。`policy.review`が`true`のとき | `approve`か`reject` |
| `question` | 頼んだ仕事が`needs_input`で止まったとき。いつも作ります | `answer`か`dismiss`。`answer`には`text`が要ります |

`review`と`question`の答えは`intervention.resolved`のイベントになるだけで、答えの後に何をするかは別のHookに書きます。`trigger`を`intervention.resolved`にし、条件で`event.after.kind`と`event.after.decision`を絞ります。

**必ず承認が要る相手は、`targets`に`approval`を書きます。** その相手へ送る全部のHookが承認を待ち、外せるのは設定を変えてデプロイする人だけです。Hookの`policy.approval`は、そのHookだけに付ける印です。Hookを書けるトークンは、承認の要らない別のHookを同じ相手に作れます。

```json
"targets": { "deploy": { "origin": "https://deploy.example.com", "approval": true } }
```

#### 端末から答える

答えられるのは、ログインした人だけです。サービストークンでは403になります。ふだんは[画面](#画面)の`/inbox`で答えます。端末から答えるときは、[`cloudflared`](https://developers.cloudflare.com/cloudflare-one/tutorials/cli/)で自分としてログインします。`login`はブラウザを開きます。

```sh
export OBSERVATION=https://observation.example.com
cloudflared access login "$OBSERVATION"
me() { curl -sS "$OBSERVATION/api/$1" -H "cf-access-token: $(cloudflared access token --app="$OBSERVATION")" \
  -H 'content-type: application/json' "${@:2}"; echo; }

me interventions
me "interventions/h_0123456789ab:123:approval/respond" --data '{"decision":"approve"}'
```

1つめが、答えを待っているものの一覧です。`title`、`resource.url`、`request`（送ろうとしている要求）を見て決めます。2つめの`h_0123456789ab:123:approval`は、一覧の`id`に書き換えます。承認すると、一覧で見た要求をそのまま送ります。ほかの人が先に答えていれば、409と、その人の答えが返ります。

ログインした端末やブラウザを、AIに使わせないでください。AIの答えと人の答えを区別できません。

#### 人の番を知らせる

次のHookを有効にしておくと、人の番が来たことと、仕事が失敗したことを知らせます。

```json
{
  "definition": {
    "name": "人の番を知らせる",
    "trigger": { "event": ["intervention.requested", "intervention.expired", "execution.failed", "execution.unknown"] },
    "conditions": [],
    "action": {
      "type": "http",
      "target": "notify",
      "method": "POST",
      "path": "/messages",
      "headers": { "authorization": "Bearer {{secret.token}}" },
      "body": { "text": "{{event.type}}: {{event.after.hookName}}（{{event.resourceId}}）", "detail": "{{event.after}}" }
    },
    "policy": { "maxPerHour": 50 }
  },
  "enabled": true
}
```

- 知らせる相手には`approval`を付けません。付けると、承認を頼む知らせにも承認が要り、届きません
- 知らせるHookには`track`を書きません
- 鍵がURLに入る相手には、次の節のように鍵を`{{secret.<名前>}}`で書きます。鍵をそのまま`path`に書くと、鍵がデータベースと`GET /api/hooks`に残ります

#### URLに鍵が入る相手に送る

Discordのwebhookのように、鍵がURLに入る相手には、鍵を`path`の`{{secret.<名前>}}`に書きます。値は送る直前に入ります。データベース、API、画面、ログには、名前だけが残ります。Discordのwebhookの住所は`https://discord.com/api/webhooks/<数字>/<鍵>`の形なので、まず`targets`にDiscordを足します。要求を書かずにDiscordへ知らせるときは、[`notify`](#discordへ要求を書かずに知らせる)を使います。

```json
"targets": { "discord": { "origin": "https://discord.com" } }
```

`HOOK_SECRETS`には、住所の数字と鍵を分けて入れます。ほかの宛先の値も一緒に、全体を入れ直します。

```json
{ "discord": { "discord_id": "住所の数字の部分", "discord_token": "住所の最後の部分" } }
```

Hookは次のように書きます。

```json
{
  "definition": {
    "name": "人の番をDiscordに知らせる",
    "trigger": { "event": ["intervention.requested", "intervention.expired", "execution.failed", "execution.unknown"] },
    "conditions": [],
    "action": {
      "type": "http",
      "target": "discord",
      "method": "POST",
      "path": "/api/webhooks/{{secret.discord_id}}/{{secret.discord_token}}?wait=true",
      "headers": { "user-agent": "DiscordBot (https://observation.example.com, 1.0)" },
      "body": { "content": "{{event.type}}: {{event.after.hookName}}（{{event.resourceId}}）", "allowed_mentions": { "parse": [] } }
    },
    "policy": { "maxPerHour": 50 }
  },
  "enabled": true
}
```

- `path`に入れる値に使えるのは、英数字と`.`、`_`、`~`、`:`、`-`だけです。`..`も使えません。ほかの文字を含む値なら、送らずに失敗にします。`/`で区切られた住所は、区切りごとに名前を分けます。SlackのIncoming Webhookなら`/services/{{secret.slack_workspace}}/{{secret.slack_hook}}/{{secret.slack_token}}`です
- `?`の後にも書けます。使える文字は同じです
- `?wait=true`を付けると、Discordは保存した文を返します。付けないと、保存しなかった文でも失敗を返しません
- `content`は2,000文字までです。`{{event.after}}`の全体を入れると超えることがあり、3回続けて断られるとHookが止まります
- `hook.stopped`の`after`には`hookName`がありません。止まったことも知らせるなら、[止まったことを知らせるHook](#止まるときと止まったことの知らせ)と同じ`{{event.after.name}}（{{event.after.reason}}）`を入れた、別のHookにします。同じHookの`trigger`に足すと、値が無くて送れず、3回で止まります
- `allowed_mentions`を`{"parse": []}`にすると、差し込んだ文の`@everyone`などで人を呼びません
- Discordの文書は、HTTPのAPIを呼ぶときに`DiscordBot (<URL>, <版>)`の形の`user-agent`を求めています。無いと断られることがあると書いてあります。URLは自分のものに書き換えます
- 送ったURLが`error`や`responseExcerpt`に入るときは、`path`に入れた値を`{{secret.<名前>}}`に戻して残します。headerに入れた値は`***`にします

#### 質問に答えて続きを頼む

actionのrunが質問で止まると、`question`が1つできます。その答えをactionへ送れば、同じスレッドで続きを頼めます。まず`targets`に、`origin`が`action`と同じ宛先をもう1つ足します。

```json
"targets": { "action-answer": { "origin": "https://action.example.com" } }
```

次の中身でHookを作ります。

```json
{
  "definition": {
    "name": "質問への答えで続きを頼む",
    "trigger": { "event": "intervention.resolved" },
    "conditions": [
      { "path": "event.after.kind", "op": "eq", "value": "question" },
      { "path": "event.after.decision", "op": "eq", "value": "answer" }
    ],
    "action": {
      "type": "http",
      "target": "action-answer",
      "method": "POST",
      "path": "/api/runs/{{event.after.runId}}/messages",
      "headers": {
        "cf-access-client-id": "{{secret.clientId}}",
        "cf-access-client-secret": "{{secret.clientSecret}}",
        "authorization": "Bearer {{secret.token}}",
        "accept-language": "ja"
      },
      "body": { "text": "{{event.after.text}}" },
      "acceptStatus": [403, 404, 409, 422],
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
    },
    "policy": { "maxPerHour": 20 }
  },
  "enabled": true
}
```

- `HOOK_SECRETS`の`action-answer`には、actionの側で文を受けることを許したAPIトークンを入れます。ラベルのHookのトークンには許しません。Hookを書けるトークンを持つ人は、この宛先へ好きな文を送れます
- 続きのrunが終わると、このHookの結果として`execution.succeeded`などのイベントができます。また質問で止まれば、`question`がもう1つできます
- actionのほかにも`track`で追う相手があれば、条件で`event.after.hookId`を絞ります
- スレッドを開いて直接答えたときは、`dismiss`で閉じます

### HookのAPI

| 要求 | すること |
| --- | --- |
| `GET /api/hooks` | 全部のHook。`tick`は毎分の処理の状態で、`lastRunAt`は最後に動いた時刻、`lastCompletedAt`はどの段も失敗せずに最後まで通った時刻です。`polls`は`watches`の状態です |
| `POST /api/hooks` | 作ります。本文は`{"definition": {...}}`。`"enabled": true`を足すと、すぐに動き始めます |
| `GET /api/hooks/<id>` | 1つのHookと、定義の全部の版 |
| `PATCH /api/hooks/<id>` | 変えます。本文は`{"version": 1, "definition": {...}, "enabled": true}`で、`definition`と`enabled`は片方を省けます |
| `DELETE /api/hooks/<id>` | 消します。待っている実行は取り消し、済んだ記録は残します |
| `POST /api/hooks/<id>/test` | 送らずに試します。`{"eventId": 12}`で1つのイベントを選べます |
| `POST /api/hooks/<id>/run` | `{"eventId": 12}`のイベントで、条件を見ずに1回送ります |
| `GET /api/executions` | 実行の一覧。新しい順です。`hook`、`status`、`runState`、`limit`（既定は50、最大は200）で絞れます |
| `GET /api/executions/<id>` | 1つの実行と、送った要求、応答の先頭 |
| `POST /api/executions/<id>/retry` | `failed`、`cancelled`、`expired`の実行を、同じ要求でもう一度送ります |
| `GET /api/interventions` | 人の答えを待っているもの。期限の近い順です。`status`（`pending`、`resolved`、`expired`、`cancelled`、`all`）と`limit`で絞れます。`pending`のほかは新しい順です |
| `GET /api/interventions/<id>` | そのうちの1つ |
| `POST /api/interventions/<id>/respond` | [答えます](#端末から答える)。本文は`{"decision": "approve", "text": "省けます"}` |

- `version`には、読んだときの版の番号を書きます。ほかの人や台本が先に変えていると409が返るので、読み直してから変えてください。版が上がるのは、`definition`を変えたときだけです
- `PATCH`の応答の`cancelled`は、有効か止めるかを切り替えたときに取り消した、送る前の実行の数です。止めると、送る前の実行は`cancelled`になります。切り替えない変更では0です
- `status`か`runState`で絞るときは、直近の1,000件の中から探します
- 実行には、きっかけになったissueなどの`resource`（`id`、`title`、`url`、`repo`）と、動いたときのHookの名前の`hookName`が付きます。同じissueの実行かどうかは`resource.id`で比べます。時刻で動いたHookと、きっかけのイベントが保持期間で消えた実行では、`resource`は`null`です
- `runErrorCode`と`retryAt`は、`track`に[`errorCode`と`retryAt`](#頼んだ仕事の結果を読む)を書いたHookの実行だけに入ります。書く前に終わった実行と、相手が値を返さなかった実行では`null`です。`retryAt`は過ぎた時刻のこともあります
- `run`と`retry`も、送るのは次の毎分の処理です。止まっているHookでは409が返ります。承認が要るHookでは、どちらも人の承認を待ちます
- `apiClientIds`のトークンは読むだけです。変えられるのは、ログインした自分と`hookClientIds`のトークンです。人の答えを待つものに答えられるのと、Hookの`policy.approval`を外せるのは、ログインした自分だけです

### 止まるときと、止まったことの知らせ

| 相手の応答 | すること |
| --- | --- |
| 2xx | 成功です |
| 429、`Retry-After`の付いた403 | `Retry-After`の時刻まで、そのHookは何も送りません。`Retry-After`が無ければ1時間待ちます。時刻が来たら、断られた1件だけを先に送ります。それが通ったら、待っていた分を、毎分の処理ごとに最大6件ずつ送ります。失敗に数えません |
| つながらない、10秒で終わらない、408、5xx | 1分後と、その5分後にもう一度送ります |
| 3xx、ほかの4xx | 送り直さずに失敗にします |

次の3つのとき、Hookは自動で止まり、待っている実行を取り消します。

- 実行が3件続けて失敗したとき。`stoppedReason`は`consecutive_failures`です
- `policy.stopOnRunFailures`が`true`のHookで、頼んだ仕事が3件続けて失敗したとき。`stoppedReason`は`consecutive_run_failures`です。[頼んだ仕事の失敗で止める](#頼んだ仕事の失敗で止める)を見てください
- 1時間の上限を超えて送ろうとしたとき。`stoppedReason`は`hourly_limit`です

原因を直したら、`{"version": ..., "enabled": true}`で有効に戻します。止まっていた間のイベントでは動きません。要る分は`retry`か`run`で送ります。

止まると、`hook.stopped`のイベントができます。次のような別のHookを有効にしておくと、止まったことを知らせます。`notify`は、`targets`に足した自分の相手です。

```json
{
  "definition": {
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
  },
  "enabled": true
}
```

`HOOK_SECRETS`の形が違うときは、毎分の処理の全体が止まり、このHookも動きません。`GET /api/hooks`の`tick.lastError`で分かります。このときはHookから知らせられないので、[見張り](#毎分の処理が止まったら知らせる)を使います。

#### 頼んだ仕事の失敗で止める

`track`のあるHookでは、相手が要求を受け付ければ、その後で仕事が失敗しても、上の失敗には数えません。相手が毎回受け付けてから仕事が失敗すると、Hookは止まらず、`execution.failed`が回ごとにできるだけです。`policy.stopOnRunFailures`を`true`にすると、頼んだ仕事の結果も数えます。

- `execution.failed`と`execution.unknown`で1つ足し、`execution.succeeded`で0に戻します。`execution.cancelled`と`execution.needs_input`では変えません
- 送った要求の失敗も、これまでどおり1つ足します。要求が受け付けられただけでは0に戻しません
- 期限が切れて送れなかった実行は数えません。429で待つ間を失敗に数えないのと同じです
- 2つの実行が同じ仕事を読んだときは、1回だけ数えます。`acceptStatus`に409を入れ、相手が動いている仕事を返したときに起きます

次は、毎日10時と20時に相手の`POST /api/runs`で決まった仕事を頼み、仕事が3回続けて失敗したら止まる例です。宛先は設定の`targets`に足します。

```json
"targets": { "jobs": { "origin": "https://jobs.example.com" } }
```

```json
{
  "definition": {
    "name": "毎日の報告",
    "trigger": { "schedule": { "cron": "0 10,20 * * *", "timezone": "Asia/Tokyo" } },
    "conditions": [],
    "action": {
      "type": "http",
      "target": "jobs",
      "method": "POST",
      "path": "/api/runs",
      "headers": { "authorization": "Bearer {{secret.token}}" },
      "body": { "task": "report" },
      "acceptStatus": [409],
      "track": {
        "id": "run.id",
        "path": "/api/runs/{{run.id}}",
        "state": "run.state",
        "states": { "queued": ["queued"], "running": ["running"], "succeeded": ["done"], "failed": ["failed"], "cancelled": ["cancelled"] },
        "error": "run.error.message"
      }
    },
    "policy": { "maxPerHour": 2, "stopOnRunFailures": true }
  },
  "enabled": true
}
```

#### 期限を過ぎた要求の知らせ

毎分の処理が24時間より長く止まると、再開したときに、期限を過ぎたイベントがまとめて見つかります。その実行は送らずに`expired`にし、次のように知らせます。

| Hook | イベント |
| --- | --- |
| `track`がある | `execution.failed`を1件ずつ。`event.after.status`は`expired` |
| `track`が無い | `execution.expired`を、続いた古いイベントの全体で、Hookごとに1つ |

- `execution.expired`の`event.after.count`に件数が入ります。送る前に待つ間に期限が切れた実行は、1件ずつイベントになり、`count`は1です
- まとめたイベントの`event.after.executionId`は、最後の実行のidです。`count`が2以上なら、対象が1つに決まらないので、`event.resourceId`は空です。`resource.`の値を差し込むHookでは送れず、失敗に数えます。3つ以上のHookの分が続くと、そのHookは止まります
- イベントを書くのは、古いイベントを読み終えたときです。毎分50件ずつ読むので、3,000件なら約1時間かかります。その途中で毎分の処理がまた止まると、知らせは再開した後になります
- イベントの数は、Hookの数だけになります。`track`の無いHookが21個以上同時に期限切れになると、知らせるHookは既定の`policy.maxPerHour`（20）を超えて止まります。そういう使い方では`policy.maxPerHour`を大きくしてください

自分で止めるときは、次のどちらかにします。

- 1つだけ止めるには、`PATCH`で`enabled`を`false`にします。待っている実行は取り消します。送っている途中の1件は止まりません
- 全部を止めるには、設定の`targets`を`{}`に、`watches`があれば`[]`にして[デプロイし直します](#更新)。毎分の処理は何もせずに終わります。戻すと、24時間より前のイベントを除いて続きから送ります

### 自分の道具からイベントを送る

`POST /api/events`に送ると、CIや自分の台本の出来事もイベントになります。`access.eventClients`に書いたサービストークンか、ログインした自分が送れます。

```sh
curl "$OBSERVATION/api/events" -H 'content-type: application/json' \
  -H "CF-Access-Client-Id: $EVENT_CLIENT_ID" -H "CF-Access-Client-Secret: $EVENT_CLIENT_SECRET" \
  --data '{"type":"ci.run.failed","deduplicationKey":"run-1234","after":{"state":"failed"}}'
```

| キー | 意味 |
| --- | --- |
| `type` | 必須。イベントの名前。`github`、`schedule`、`watch`、`hook`、`execution`、`intervention`、`judgment`、`source`と、[Source](#source)の種類（`gmail`、`gcal`、`meeting`、`slack`、`freee`）では始められません。`manual.relation.`でも始められません |
| `deduplicationKey` | 必須。同じトークンが同じ値をもう一度送っても、1つのイベントになります。失敗したら同じ値で送り直してください |
| `occurredAt`、`actor`、`resource`、`after`、`payload` | 省けます。Hookの条件と差し込みで使えます |
| `causedBy` | Hookに呼ばれた道具が、その結果を送るときに付けます。値は、受けた要求の`x-observation-execution`のheaderです |

本文は256KBまでです。

### 有効にする前に

- **ループに気をつけてください。** Hookが呼んだ相手がissueを書き換えると、その変化がまた同じHookを動かすことがあります。相手が書き換えるものに当たらない`trigger`と`conditions`にします。上の例でコメントを書いても続かないのは、コメントが`labeled`ではないためです。ループになっても、1時間の上限に達したところで止まります。`/api/events`に`causedBy`を付けていれば、5段目でも止まります
- **差し込む値は、ほかの人が書いた文章です。** 公開のリポジトリでは、誰でもissueの題と本文を書けます。相手がAIなら、指示として読まれないよう、`body`の中で自分の指示とは別のキーに入れます。例は`{"instruction": "要約する", "untrusted_title": "{{event.after.title}}"}`です。条件で、`event.payload.sender.login`を自分に絞ることもできます
- **ほかの人が書けた値の位置は、`x-observation-untrusted`のheaderで分かります。** `body`に差し込んだ値のうち、ほかの人が中身を決められたものの位置が、`/untrusted_title,/context/log`のように`,`区切りで入ります。位置の書き方はJSON Pointer（RFC 6901）で、各段は`encodeURIComponent`を通してあります。値が空なら、`body`の全体がそうです。相手がAIなら、この位置の値を指示と分けて渡してください。そういう値が1つも無い要求には、このheaderが付きません。`path`と`headers`に差し込んだ値は、ここに入りません。GitHubの値では、番号、ID、`action`、`repository.full_name`、`sender.login`などを除く、`event.payload`の全部と、題とラベルが入ります。`watches`と`/api/events`から来た値は、全部が入ります
- **同じ要求が2回届くことがあります。** 相手が受け取った後、応答に10秒より長くかかったときや、こちらが結果を書けなかったときです。送り直しでも変わらない`idempotency-key`のheaderを付けるので、相手はこれで見分けられます。2回届くと困るなら、`policy.maxAttempts`を1にします
- **届いてから24時間を過ぎた要求は送りません。** 長く止まった後に、古い要求がまとめて送られるのを避けるためです。送る前に待つ間に期限が切れた実行は、`track`のあるHookでは`execution.failed`（`event.after.status`が`expired`）、無いHookでは`execution.expired`のイベントになります。届いた時点で24時間を過ぎていたイベントの実行も同じ名前のイベントになりますが、`track`の無いHookでは[1つにまとめます](#期限を過ぎた要求の知らせ)
- **`scripts/backfill-core.ts`を流すと、Hookが動くことがあります。** 24時間以内に届き、まだ共通の形の表に無かったイベントがあれば、有効なHookが送ります。困るときは、先にHookを止めてください。`scripts/backfill-items.ts`が足すissueでは動きません

## 毎分の処理が止まったら知らせる

Hookが止まった、失敗したという知らせは、毎分の処理が自分で送っています。毎分の処理が止まると、全部のHookが止まり、何も届きません。`monitor/`は、あなたのCloudflareのアカウントに置くもう1つの小さいWorkerで、外から見張ってDiscordに知らせます。使わなくてもかまいません。

2分ごとに`GET /api/hooks`を読みます。最後まで通った処理を10分確かめられなければ1回知らせ、また通るようになれば1回知らせます。次の場合を止まったと数えます。

- Cronが毎分の処理を呼ばなくなった
- 呼ばれてはいるが、毎回途中で失敗する。たとえば`HOOK_SECRETS`の形が壊れた場合です。このとき`tick.lastRunAt`は進むので、見張りは`tick.lastCompletedAt`を読みます
- `GET /api/hooks`に届かない、200以外が返る、応答が読めない

入れ方は次のとおりです。

1. Zero Trustでサービストークンをもう1つ作り、ホスト名の全体を守るアプリに、そのトークンの**Service Auth**のポリシーを足します
2. `observation.config.json`の`access.apiClientIds`にClient IDを足し、[更新](#更新)の手順でobservationを出します。この一覧のトークンは読むことしかできませんが、`/api/`の下は、イベントの中身を含めて全部読めます
3. 見張りを出します。

```sh
cd monitor
bunx void connect --platform cloudflare
printf %s 'https://observation.example.com' | bunx void secret put OBSERVATION_URL
printf %s '新しいトークンのClient ID' | bunx void secret put CF_ACCESS_CLIENT_ID
printf %s 'そのClient Secret' | bunx void secret put CF_ACCESS_CLIENT_SECRET
printf %s 'DiscordのWebhookのURL' | bunx void secret put DISCORD_WEBHOOK_URL
env -u CF_ACCESS_CLIENT_ID -u CF_ACCESS_CLIENT_SECRET -u CF_ACCESS_READINESS_ORIGIN bunx void deploy --platform cloudflare
```

`observation-monitor`という名前のWorkerと、KVの名前空間ができます。`void deploy`は新しい版をURLで確かめるので、このWorkerには`workers.dev`のURLが付きます。そこにあなたのデータは出ません。`monitor/void.lock.json`は残してください。`git pull`の後は、`monitor/`が変わったときだけ見張りを出し直します。

observationを先に出してください。前の版には`lastCompletedAt`が無いので、見張りは止まっていると知らせます。

4つのsecretがそろうまで、見張りは何もしません。何も読まず、何も送らず、足りない名前を2分ごとにWorkerのログに出します。secretが足りないことでは`void deploy`は止まらないので、先に出して後から入れても構いません。

CIから見張りを出すときは、リポジトリの直下で依存を入れてから、`cd monitor && bunx void deploy --platform cloudflare`を流します。`monitor/`には自分の`package.json`がありません。Cloudflare Workers Buildsでは、root directoryを`/`にし、このコマンドをdeploy commandにします。

- `--platform cloudflare`を付ければ、CIで`void connect`は要りません。`CLOUDFLARE_API_TOKEN`を渡し、トークンが複数のアカウントを使える場合は`CLOUDFLARE_ACCOUNT_ID`も渡します
- `void.lock.json`をリポジトリに置く必要はありません。無ければKVの名前空間`observation-monitor-kv`を作り、次の回からは同じ名前の名前空間を使います
- このWorkerのビルド変数に、`CF_ACCESS_CLIENT_ID`、`CF_ACCESS_CLIENT_SECRET`、`CF_ACCESS_READINESS_ORIGIN`を入れないでください。`void deploy`は同じ名前を、自分の確認に使う資格情報として読みます。見張りのトークンはそのためのものではありません
- `CLOUDFLARE_WORKERS_SUBDOMAIN`にアカウントのサブドメインを設定してください。無いと、Voidは公開した後に`workers.dev`のURLを調べ、分からなければ、Workerを公開した状態でコマンドが失敗します

ここまではVoid 1.14.0のコードを読み、`monitor/`を手元でビルドして確かめました。Workers Buildsを含むCIでは流していません。初回にWorkers BuildsがWorkerを作れるかも確かめていません。

見張れないものは次のとおりです。

- 見張りもCloudflareで動きます。アカウントやCloudflare全体でCronが動かなくなると、見張りも止まり、何も届きません
- 見張り自身を見張るものはありません。4つのsecretのどれかが無ければ、何も届きません
- KVに書けない間は、何も届きません。無料プランの1日の上限を超えた場合などです。同じ知らせを2分ごとに繰り返さないためで、エラーはWorkerのログに出ます。知らせを送った後の記録だけが書けない場合は、同じ知らせが2分ごとに届きます
- Discordが受け付けない間は、見張りは2分ごとにKVに書きます。1日に約720回です。無料プランの書き込みは、アカウント全体で1日1,000回までです
- `targets`と`sources`がどちらも空だと、毎分の処理は何も記録しないので、見張りは止まったと知らせます。見張りを消すか、知らせを無視してください
- Sourceや`watches`の1つが失敗しても、毎分の処理は最後まで通るので知らせません
- Cron Triggerを1つ多く使います。無料プランは、アカウント全体で5つまでです

## Source

GitHubのほかに、5つの外部サービスを読めます。どれも同じ形の行（`observation_events`、`resources`、`resource_relations`）を書くので、Hookで扱えます。設定の`sources`に足すまでは、何も読みません。

| 種類 | 記録すること | 読み方 | 手順 |
| --- | --- | --- | --- |
| `gmail` | 選んだラベルに届いたメールと、それへの自分の返信 | 5分ごとに読む | [gmail.ja.md](docs/sources/gmail.ja.md) |
| `gcal` | 予定の追加、変更、取り消しと、予定の開始と終わり | 5分ごとに読む | [gcal.ja.md](docs/sources/gcal.ja.md) |
| `meeting` | 決めた送り主から届く議事録のメール | 10分ごとに読む | [meeting.ja.md](docs/sources/meeting.ja.md) |
| `slack` | 選んだチャンネルのメッセージの投稿、編集、削除 | SlackがWorkerへ送る | [slack.ja.md](docs/sources/slack.ja.md) |
| `freee` | 収入の取引の登録、決済、削除と、口座への入金 | 15分ごとに読む | [freee.ja.md](docs/sources/freee.ja.md) |

どれもサービスに書き込みません。自分でサービスを足すときは、[docs/adding-a-source.ja.md](docs/adding-a-source.ja.md)を読みます。

### 有効にする

1. サービスの手順に従います。設定、認可の仕方、`bunx void secret put`で入れるsecret（`SOURCE_GOOGLE`、`SOURCE_SLACK`、`SOURCE_FREEE`）が書いてあります
2. `observation.config.json`の`sources`に足します。読む範囲を決めるキー（`labels`、`calendars`、`senders`、`channels`、`companyId`）は必ず書きます
3. [もう一度デプロイ](#更新)します

毎分の仕事が、時刻の来たサービスを読みます。`targets`が無くても動くので、Hookを使わずに観測だけもできます。

### SlackをAccessの外に出す

Slackは`POST /webhook/<id>`にイベントを送ります。`<id>`は、`sources`の要素の`id`です。[手順2](#2-cloudflare-accessを前に置く)のGitHubのwebhookと同じく、このpathはログインを飛ばす必要があります。同じホスト名に、pathが`webhook/<id>`（例`webhook/slack`）のself-hostedのアプリをもう1つ作り、ポリシーを1つ付けます。動作は**Bypass**、対象は**Everyone**です。

Workerが自分のログインの確かめを飛ばすのは、pathがちょうど`/webhook/<id>`で、`<id>`が`sources`にあるSlackの要素のときだけです。POSTのほかは断り、Slackの署名が合う要求だけを記録します。1MBを超える要求は断ります。

### Hookに出す値

種類ごとに、Hookが要求に差し込める値が決まっています。件名、アドレス、本文、金額は残しますが、既定ではHookに出しません。Hookの条件は、残した値を全部読めます。Hookに出すときは、要素の`expose`にpathを書きます。例は`"expose": ["event.payload.subject"]`です。書けるpathは、各サービスの手順にあります。ほかの人が書ける値の場所は、[有効にする前に](#有効にする前に)のとおり、`x-observation-untrusted`のheaderで示します。

### 残す期間

`sources`の要素の行は、`retentionDays`（既定90、1〜3650）を過ぎると消します。1時間ごとに、1つのsourceにつきEventを200件、Resourceを100件まで消すので、溜まった分は数時間かけて消えます。GitHub、`watches`、`/api/events`の行は、この仕組みでは消しません。

### webhookの本文を残す期間

`githubPayloadRetentionDays`を書かなければ、GitHubのwebhookの本文（`events.payload`）はずっと残ります。書くと、受けてからその日数を過ぎた配送の本文を空にします。行は残り、配送のID、大きさ、ほかの列も残ります。再送は引き続き見分けられ、`/item`の履歴と統計は変わりません。値は31〜3650です。Hookは`delayMinutes`で30日まで待ち、その後の1日が送る期限で、この間は本文を読みます。

毎分の処理が、1回に100行まで空にします。1時間に1回動き、対象が残っている間は次の分も動きます。キーを足した直後は、追いつくまでしばらくかかります。古い行から順に進み、終えた行は読み直しません。失敗は`GET /api/hooks`の`polls`にある`payload:github`の`lastError`に出ます。

本文を空にした後は、次のようになります。

- イベントの画面、`/api/events/:id`、MCPの`get_event`では、`event.payload`が`null`になります
- そのイベントでHookを試すか手動で動かすと、本文は無いものとして扱います。`event.payload`の条件は、届いたときと同じ結果になりません。本文の値を差し込む要求は組み立てられません。実行の送り直しは、保存した要求を使うので通ります
- `scripts/backfill-links.ts`は、PRの本文を読めません。保存済みのlinksは残ります
- 空にした本文は戻せません。`items`、`item_meta`、`links`、`executions`に写した値は残ります

SQLiteは、空いた場所を後の書き込みに使い回します。D1が上限の計算に使うデータベースの大きさが小さくなるかは、確かめていません。

このキーを知らない版は、キーがあるとビルドを止めます（`unknown key`）。版を上げてからキーを足し、前の版に戻すときは先に外します。

`sources`から要素を外すと、読むのは止まりますが、行は残ります。消すときは次の台本を流します。`--apply`が無ければ数えるだけです。`--credential`を付けると、そのcredentialのfreeeのトークンも消します。ほかの要素がまだ使っていれば断ります。

```sh
bun scripts/purge-source.ts --source <id> [--credential <kind>:<name>] [--remote] [--apply]
```

### 止まったとき

トークンを取り消したときや、secretが無いときは、そのSourceが止まり、`source.stopped`のEventを1つ書きます。`"trigger": {"event": "source.stopped"}`のHookで知らせを受けられます。ほかのSourceとHookは動き続けます。secretか設定を直してもう一度デプロイすると、次の1分で自分から動き始めます。理由と直し方は、各サービスの手順にあります。

`GET /api/sources`は、Sourceごとに、読み方、読む範囲、状態（`active`、`failing`、`stopped`）、最後のエラー、最後にEventが届いた時刻を返します。アドレスは`o***@example.com`のように縮めて返します。読めるのは、人と、`apiClientIds`と`hookClientIds`のトークンです。

## AIの判定

Hookの条件の1つを、AIに真偽で答えさせられます。たとえば、issueの本文が見積もりの依頼かをAIに決めさせ、そうなら知らせます。

- AIに聞くのは、ほかの条件が全部当たったときだけです。Hookとイベントの組ごとに1回呼び、答えが得られないときは呼び直します
- イベントを拾った毎分の処理では判定しません。次の回でAIに聞き、その次の回で送ります。判定の無いHookより、送るのが2分ほど遅れます
- 1回の処理で判定するのは2件までです。判定を待つ組が溜まると、さらに遅れます
- 設定の`ai`と秘密の値の`AI_API_KEY`が無い間は、AIの判定は動きません

### 鍵と設定

1. `observation.config.json`に`ai`を書きます。`provider`、`model`、`price`は必須で、`limits`は省けます。`price`は100万トークンあたりのドルです。額はこの値から計算するので、使うモデルの実際の単価を書きます

   ```json
   "ai": {
     "provider": "anthropic",
     "model": "claude-haiku-5-5",
     "price": { "inputPerMTok": 0.1, "outputPerMTok": 0.5 },
     "limits": { "usdPerCall": 0.01, "usdPerDay": 0.5, "callsPerDay": 300, "callsPerHookPerDay": 50, "testCallsPerDay": 20 }
   }
   ```

2. AIの提供元のAPIの鍵を、`bunx void secret put AI_API_KEY`でWorkerに入れます
3. [もう一度デプロイします](#更新)

- 設定の`ai`と`AI_API_KEY`の両方がそろうまで、判定の条件を持つHookを作る要求と変える要求は、400で断ります
- `provider`に書けるのは、いまは`anthropic`だけです
- AIは、思考を`disabled`にして呼びます。これを受けないモデルは使えません。`claude-opus-5-5`と`claude-sonnet-5-5`は400を返し、判定の全部が止まります。設定の検査は、モデルが`disabled`を受けるかを見ません。`claude-haiku-5-5`は、effortが`high`以下なら`disabled`を受けます。判定はeffortを`low`にして呼びます。モデルごとの違いは[思考の文書](https://platform.claude.com/docs/en/build-with-claude/thinking)にあります

### 判定の条件の書き方

判定の条件は、`conditions`の要素の1つとして書きます。次は、issueが作られたら、題と本文から見積もりの依頼かをAIに聞き、そうなら`notify`に知らせる例です。`notify`は、`targets`に足した自分の相手です。

```json
{
  "definition": {
    "name": "見積もりの依頼を知らせる",
    "trigger": { "event": "github.issue.created" },
    "conditions": [
      {
        "path": "judgment.match",
        "op": "eq",
        "value": true,
        "judge": {
          "question": "顧客が追加の提案や見積もりを求めているか",
          "fields": ["event.after.title", "event.payload.issue.body"]
        }
      }
    ],
    "action": {
      "type": "http",
      "target": "notify",
      "method": "POST",
      "path": "/messages",
      "body": { "text": "見積もりの依頼: {{event.after.title}}", "issue": "{{resource.url}}" }
    }
  },
  "enabled": true
}
```

| キー | 決まり |
| --- | --- |
| `path`、`op`、`value` | `judgment.match`、`eq`、`true`に決まっています |
| `judge.question` | AIへの問い。1文字から500文字までです |
| `judge.fields` | AIに送る値のpath。`event.`か`resource.`で始まるpathを、1個から8個書きます。pathは合わせて1,024バイトまでです |

- 判定の条件は、1つのHookに1つだけ置けます。`any`の中には置けず、`not`と`ignoreCase`は書けません
- `judgment.`のpathは、ほかの条件と差し込みには書けません。AIの理由は、送る要求に入りません
- AIに送るのは、`fields`に書いた値だけです。値は合わせて8,192バイトまでで、超えると長い値から後ろを切ります。切ったpathは、判定の記録の`truncated`に残ります
- 例の`event.after.title`と`event.payload.issue.body`は、GitHubのsourceの決まりで出す値です。ほかの人が書ける値なので、判定の記録の`untrusted`に入ります
- 判定には、実行を作ったときの版の`question`と`fields`を使います。待っている間に版を変えても、作ったときの版の要求を送ります

### 判定を試す

`POST /api/hooks/<id>/test`は、既定ではAIを呼びません。結果の`judgment.state`は`unjudged`（未判定）になり、`evaluation`では判定の条件が外れたと出ます。`request`には、判定でtrueになったときに送る要求が入ります。

本文に`{"judge": true}`を書くと、決まった条件が当たって要求を組み立てられた最初の1件で、AIを1回呼びます。`{"eventId": 12, "judge": true}`で、試すイベントを選べます。

- 呼んだ回は上限に数えます。`/test`だけの上限の`testCallsPerDay`のほか、全体の回数と額、Hookごとの回数にも数えます
- 試した結果は、判定の記録と実行には残りません。AIを呼んだ台帳の`ai_calls`にだけ残ります

| `judgment.state` | 意味 |
| --- | --- |
| `unjudged` | AIを呼んでいません |
| `judged` | AIが答えました。`outcome`は`yes`、`no`、`refused`、`malformed`、`failed`のどれかで、`reason`と`costUsd`も入ります |
| `withheld` | `fields`に、sourceの決まりで出さない値があります。AIを呼んでいません |
| `unavailable` | 設定の`ai`か鍵が無いか、判定を止めているか、混雑で待っています |
| `limited` | 上限に達しています |

### 判定の結果を読む

送らなかった理由は、`GET /api/executions?hook=<id>&status=skipped`の`errorCode`で分かります。

| `errorCode` | 意味 |
| --- | --- |
| `judged_no` | AIがfalseと答えました |
| `judge_refused` | AIが答えるのを断りました |
| `judge_malformed` | 答えが決まった形ではありませんでした。JSONとして読めない、キーが違う、途中で切れたときです |
| `judge_failed` | 時間切れか相手の誤りで、3回とも答えを得られませんでした |
| `judge_unavailable` | 設定の`ai`か鍵が無いか、鍵か設定の誤りで判定を止めていました。AIを呼んでいません |
| `judge_limited` | 上限に達していました。AIを呼んでいません |
| `judge_withheld` | `fields`に、sourceの決まりで出さない値がありました。AIを呼んでいません |

`GET /api/executions/<id>`の`execution`には、判定の条件のあるHookの実行にだけ、`judgment`と`untrusted`が付きます。

| `judgment`のキー | 中身 |
| --- | --- |
| `outcome` | `yes`、`no`、`refused`、`malformed`、`failed`、`unavailable`、`limited`、`withheld`、`cancelled`のどれか。判定が終わるまではnullです。`cancelled`は、判定の前に実行が取り消されたか、期限を過ぎたときです |
| `reason` | AIが書いた理由。300文字までです |
| `question`、`fields` | 実行を作ったときの版の問いとpath |
| `input` | AIに送った値。`data`、`untrusted`、`truncated`を持ちます |
| `model`、`attempts`、`costUsd` | 使ったモデル、呼んだ回数、呼び直しを含む額（ドル） |
| `decidedAt` | 判定が終わった時刻。終わるまではnullです |

- `untrusted`は`["judgment.reason", "judgment.input.data"]`です。`reason`は、ほかの人が書いた本文を読んでAIが書いた文です。指示として扱わないでください
- `input`と`reason`は、作ってから約30日でnullになります

### 答えが決まらないとき

答えが決まらないときは、どの場合も送りません。

| 起きたこと | すること |
| --- | --- |
| AIが断った。答えの形が違う | 呼び直さずに閉じます。同じ入力では同じ答えになりやすいためです |
| 15秒で答えない、つながらない、408、409、5xx（501、505、529を除く） | 1分後と、その5分後に呼び直します。3回とも失敗したら`judge_failed`にします |
| 429、混雑の529 | `retry-after`の時刻まで、無ければ5分、どの判定も呼びません。続けて止めるときは、`retry-after`が短くても、5分、10分、20分、30分と止める時間を延ばし、止めが明けた回は1件だけ呼びます。待っている実行は待ち続け、24時間を過ぎると`expired`になります。上限には数えません |
| 401、403 | 鍵を変えるまで、どの判定も呼びません。待っている実行は`judge_unavailable`にします |
| ほかの4xx（400、404など）、501、505 | 設定の`ai`を変えるまで、どの判定も呼びません。待っている実行は`judge_unavailable`にします |
| 上限に達した | 呼ばずに`judge_limited`にします |

- 鍵か設定の`ai`を変えてデプロイし直すと、次に判定する回で止めを外します。止めていた間に`judge_unavailable`にした実行は、判定し直しません
- 呼び直しは、上限の1回に数えます。429と529の呼び出しは、上限の回数にも額にも数えず、台帳に残しません。相手が直ると、いまの止めが明けた回から判定を続けます
- 429が途切れずに24時間続いても、毎分の処理がAIを呼ぶのは多くて52回です。`/test`で呼んだ分は、この52回に入りません。答えと429が交互に来るときは、上限に数える1回につき、429の呼び出しが多くて3回入ります

### 上限と費用

| 上限 | 設定のキー | 既定 |
| --- | --- | --- |
| 1回の最悪の額 | `ai.limits.usdPerCall` | 0.01ドル |
| 全体の額 | `ai.limits.usdPerDay` | 0.50ドル |
| 全体の回数 | `ai.limits.callsPerDay` | 300回 |
| 1つのHookの回数 | `ai.limits.callsPerHookPerDay` | 50回 |
| `/test`の回数 | `ai.limits.testCallsPerDay` | 20回 |

- 額と回数は、今から遡る24時間で数えます。日の変わり目で枠が戻ることはありません
- `usdPerCall`は、呼ぶたびに比べる値ではありません。`price`から計算した1回の最悪の額が`usdPerCall`を超えると、設定の検査で断ります。最悪の額は、`question`が500文字、送る値が8,192バイトのときの額です
- AIを呼ぶ前に、最悪の額で枠を取ります。答えが来たら、実際の額に直します。時間切れ、5xx、401などで答えが来なかった1回は、最悪の額のまま台帳に残り、判定の`costUsd`にも入ります。429と529の1回は残しません
- 上限に達すると、判定だけを止めます。判定の条件の無いHookは、いままでどおり動きます
- `GET /api/ai`で、設定と鍵の有無（`settings`、`key`、`configured`）、モデル、上限、直近24時間の回数と額（`last24h`）を読めます。判定を止めている理由と時刻（`stopped`）と、混雑で待っている時刻（`pausedUntil`）も入ります。時刻は、ほかのAPIと同じISO 8601の文字列です。読めるのは、人と、`apiClientIds`と`hookClientIds`のトークンです

判定が止まると、`judgment.stopped`のイベントができます。理由は`event.after.reason`に入ります。

| `reason` | いつ |
| --- | --- |
| `usdPerDay`、`callsPerDay` | 全体の額か回数の上限に達した |
| `callsPerHookPerDay` | 1つのHookの回数の上限に達した。`event.after.hookId`にHookのidが入ります |
| `auth` | 鍵が通らなかった（401、403） |
| `config` | 設定の誤りで、400、404、501などが返った |
| `unconfigured` | 判定を待つ組があるのに、設定の`ai`か鍵が無い |
| `rate_limited` | 429か529で待っている。`event.after.until`に、呼び直す時刻が入ります |

- 同じ理由のイベントは、UTCの1日に1つまでです。`callsPerHookPerDay`は、Hookごとに1つまでです
- `"trigger": {"event": "judgment.stopped"}`のHookで、知らせを受けられます。本文には`{{event.after.reason}}`などを差し込みます

設計の試作で`claude-haiku-5-5`を66回呼ぶと、1回の額は中央値0.0000874ドル、最大0.00104ドルでした。中央値なら、1日300回で約0.026ドルです。枠は最悪の額（約0.0024ドル）で取るので、1日0.50ドルの上限では、最悪の入力が続くと約200回で止まります。

モデルごとの単価は次のとおりです。[料金のページ](https://platform.claude.com/docs/en/about-claude/pricing)で2026-12-17に読んだ、100万トークンあたりの値です。

| モデル | 入力 | 出力 | 1回の最悪の額 | 判定に使えるか |
| --- | --- | --- | --- | --- |
| `claude-haiku-5-5` | 0.1ドル | 0.5ドル | 約0.0024ドル | 使えます。設定の例のモデルです |
| `claude-sonnet-5-5` | 2ドル | 10ドル | 約0.049ドル | 使えません。思考の`disabled`を400で断ります。既定の`usdPerCall`では、設定の検査でも断ります |
| `claude-opus-5-5` | 4ドル | 20ドル | 約0.097ドル | 使えません。理由は`claude-sonnet-5-5`と同じです |

### AIに送る前に

- **AIに送るのは、`fields`に書いた値のうち、sourceの決まりで出す値だけです。** Gmailの件名と本文は、設定の`sources`の`expose`にpathを書くまで送りません。`gmail`、`gcal`、`meeting`のsourceは、`aiAccess`を`true`にするまで、どの値も送りません。出さない値が`fields`にあると、その組はAIを呼ばずに`judge_withheld`になります
- **本文に混ぜた命令で変わりうるのは、そのイベントで送るかどうかだけです。** 送る先、承認、送る中身は、Hookの定義と設定で決まります。AIの答えのうち使うのは真偽だけで、`reason`は要求に入りません
- **判定に送った値は、イベントが消えた後も残ります。** `retentionDays`を30日より短くしたsourceでも、判定の`input`には値が約30日残ります。`targets`を`{}`にしている間は、30日を過ぎても消えません
- **読むAPIは`aiAccess`を見ません。** `/api/events`などは、sourceの決まりで出す値を、`aiAccess`が`false`のsourceのものも返します。`apiClientIds`と`hookClientIds`のトークンを外のAIに渡すかは、自分で決めてください
- **`aiAccess`が`false`のsourceでも、止まったことは[MCPサーバー](#mcpサーバー)から読めます。** そのsourceの`source.stopped`のイベントです
- **MCPのクライアントが読むほど、D1の読んだ行が増えます。** 1回の一覧で、最近の約1,000行を調べます。手元で1回ずつ測った値から計算すると、1日に200回読んで約40万行で、無料プランの1日の枠（500万行）の約8%です。調べる行の全部が、6段続いたHookの結果から作られたイベントのときは、約440万行（約88%）になります。何回読むかは、外のAIが決めます

## MCPサーバー

AIのクライアントは、`https://observation.example.com/mcp`で、Observationが見たものを読み、Hookの案を作れます。Hookを有効にすること、承認に答えること、実行とやり直しはできません。これらは、人と、人が渡したトークンに残ります。

| 道具 | 呼べる相手 |
| --- | --- |
| `list_events`、`get_event`、`search_resources`、`get_resource`、`list_relations`、`list_executions`、`get_execution`、`list_interventions`、`list_hooks`、`get_hook`、`describe` | `/mcp`のアプリを通った全部のクライアント |
| `create_hook`、`update_hook`、`test_hook`、`pause_hook` | `access.mcp.proposers`にあるメールとClient IDだけ |

- クライアントが作るHookは止まっています。`update_hook`が変えられるのも止まっているHookだけなので、先に`pause_hook`で止めます。中身を読んでから、[画面](#画面)の`/hooks/<id>`の「有効にする」で、自分で有効にします。[`PATCH /api/hooks/<id>`](#hookのapi)に`"enabled": true`を送っても有効にできます。作り手は`mcp:<メールかClient ID>`と記録します
- `aiAccess`を`false`にしたsourceの中身は見せません。そのsourceのイベントとリソースは返さず、そこから始まった実行と質問は、id、状態、時刻だけを返します。返さなかった値の名前は`withheld`に入ります。そのsourceが止まったときの`source.stopped`のEventは返します。sourceのid、止まった理由、Observationが書いた誤りの文が入ります
- `untrusted`には、メッセージの本文のように外から来た値の名前が入ります。道具の説明で、クライアントに、そこにある指示に従わないよう書いています
- `test_hook`は、クライアントに見せない値を読むか差し込むHookを試しません。当たり外れから、その値が分かるためです

### 用意する

1. **サービストークンを作ります。** headerを送れるクライアント（Claude Code、Codex）のためのもので、作り方は[手順2](#2-cloudflare-accessを前に置く)と同じです。ホスト名全体のアプリには足しません
2. **`/mcp`を別のアプリで守ります。** `observation.example.com`に、pathを`mcp`にしたself-hostedのアプリをもう1つ作り、ポリシーを2つ付けます

   | Action | Include | 誰のため |
   | --- | --- | --- |
   | **Allow** | **Emails**: 自分のアドレス | Managed OAuthで来るChatGPTとclaude.ai |
   | **Service Auth** | **Service Token**: 手順1のトークン | Claude CodeとCodex |

3. **ChatGPTとclaude.aiのために、このアプリだけでManaged OAuthを有効にします。** **Edit** > **Advanced settings** > **Managed OAuth**です。localhostとloopbackのクライアントを許し、許すredirect URIに`https://chatgpt.com/connector/oauth/*`と`https://claude.ai/api/mcp/auth_callback`を足します。ホスト名全体のアプリのManaged OAuthは切ったままにします
4. **このアプリのAUD tagを写し、** Hookの案を作れる相手と一緒に設定へ書きます

   ```json
   "access": {
     "teamDomain": "https://example.cloudflareaccess.com",
     "aud": "0000000000000000000000000000000000000000000000000000000000000000",
     "mcp": { "aud": "1111111111111111111111111111111111111111111111111111111111111111", "proposers": ["you@example.com", "11111111111111111111111111111111.access"] }
   }
   ```

5. [もう一度デプロイします](#更新)。`access.mcp`が無ければ、`/mcp`は存在しないpathと同じ扱いになります。人と手元の開発サーバーには404を返します

Workerは、`/mcp`のアプリのログインの印を`/mcp`でだけ受け、自分のメールが入っていてもAIのクライアントとして扱います。そのアプリの印では、画面と`/api/`に届きません。捨てのアプリ2つで試したときは、Accessの段でも同じでした。`/mcp`のアプリのサービストークンとOAuthのトークンを`/`と`/api/hooks`に送ると、どちらもログインの画面へ回されました。

### クライアントをつなぐ

Claude Code:

```sh
claude mcp add --transport http observation https://observation.example.com/mcp \
  --header "CF-Access-Client-Id: $CLIENT_ID" --header "CF-Access-Client-Secret: $CLIENT_SECRET"
```

Codexは`~/.codex/config.toml`に書きます。値は、ここに書いた名前の環境変数から読みます。

```toml
[mcp_servers.observation]
url = "https://observation.example.com/mcp"
env_http_headers = { "CF-Access-Client-Id" = "OBSERVATION_CLIENT_ID", "CF-Access-Client-Secret" = "OBSERVATION_CLIENT_SECRET" }
```

ChatGPTとclaude.aiは、URLを`https://observation.example.com/mcp`にしたcustom connectorを足し、ブラウザが開いたらAccessでログインします。`/mcp`だけにManaged OAuthがある形で、この2つがつながるかは試していません。用意した後に1回確かめてください。

## 設定

`observation.config.json`を直したら、[デプロイし直してください](#更新)。知らないキーや形の違う値があると、エラーで止まります。

| キー | 既定 | 意味 |
| --- | --- | --- |
| `name` | 必須 | Workerの名前。導入した後に変えると、別のWorkerができます |
| `allowedAccounts` | 必須 | 記録するGitHubのユーザーとorganization |
| `githubPayloadRetentionDays` | なし | GitHubのwebhookの本文を残す日数で、31〜3650です。書かなければずっと残します。[webhookの本文を残す期間](#webhookの本文を残す期間)を見てください。`observation.config.example.json`には90を書いてあるので、全部残すならその行を消します |
| `accountId` | なし | CloudflareのアカウントID |
| `domain` | なし | 自分のホスト名。無ければworkers.devに出しますが、手元では試していません |
| `workersSubdomain` | なし | 自分のアカウントの`.workers.dev`の前の部分。`domain`を書くなら要りません |
| `database` | `name`と同じ | D1のデータベースの名前 |
| `access.teamDomain`、`access.aud` | なし | Accessのチームとアプリ。`access`が無い間は、Workerに外から届く住所を付けません |
| `access.apiClientIds` | なし | `/api/`を読めるサービストークンのClient ID |
| `access.hookClientIds`、`access.eventClients`、`targets`、`notify`、`watches` | なし | [Hook](#hook)のためのキー。[Hookのためのキー](#hookのためのキー)を見てください |
| `action.url` | なし | 自分のactionの住所 |
| `action.senders` | なし | ラベルで頼めるGitHubのユーザー。`action.url`を書くなら必須です |
| `action.label` | `action` | 頼むきっかけにするラベルの名前。大文字と小文字は区別しません。1〜50文字で、前後の空白と改行は書けません |
| `action.hook` | なし | ラベルを受け持たせるHookのid。書くと、受け口はactionを呼ばず、`/item`の表にHookの実行の結果を出します。移す手順は[ラベルをHookに任せる](#ラベルをhookに任せる)にあります |
| `yonabe` | なし | `action`の前の名前です。中のキーは同じです。どちらか一方だけを書きます。`yonabe`で書くと、Workerの変数の名前は`ACTION_`の代わりに`YONABE_`で始まります。移し方は[更新](#yonabeからactionへ名前が変わった版に上げる)にあります |
| `repoAliases` | なし | 名前を変えたリポジトリ。データベースにある名前を`stored`に、新しい名前を`shown`に書きます |
| `links.defaultIssueRepo` | なし | `/api/links?issue=`で`repo`を省いたときのリポジトリ |
| `links.bareRefRepos` | なし | PRの本文の、番号だけの`#12`をissueとして数えるリポジトリ。[/api/links](#apilinks)を見てください |
| `links.ignoredPrefixes` | なし | 直後の`#12`を数えない語。例は、ほかの課題管理の名前です |
| `sources` | なし | GitHubのほかに観測するサービス。[Source](#source)と、各サービスの手順を読みます。`retentionDays`（保持期間）は、Hookの`delayMinutes`より長くしてください。短いと、待っている間にイベントが消え、要求は送られずに`expired`になります |
| `ai` | なし | Hookの条件をAIが判定するためのキー。これと秘密の値の`AI_API_KEY`がそろうと、判定の条件まで進んだEventと、判定を頼んだ試しでAIを呼び、1回ごとにAIの提供元の費用がかかります。直近24時間の回数と額の上限は`limits`で決めます。省くと、300回、1つのHookで50回、0.50ドルです。上限に達するとAIを呼ばず、HookはそのEventについて何も送りません。額は`price`（100万トークンあたりのドル）から計算するので、実際の単価を書きます。`provider`、`model`、`price`が必須です。形は[設計](docs/design/phase-5-ai.md)の5.1と6.1にあります |
| `access.mcp` | なし | [MCPサーバー](#mcpサーバー)を有効にします。`aud`には`/mcp`のアプリのAUD tagを書き、`access.aud`と同じ値は書けません。`proposers`は、Hookの案を作れる人のメールかサービストークンのClient IDです。`apiClientIds`、`hookClientIds`、`eventClients`にあるトークンは書けません |
| `sources`の`aiAccess` | `gmail`、`gcal`、`meeting`は`false`、ほかは`true` | そのsourceの中身を、AIの判定とMCPサーバーに渡すか。どちらもこれに従います |

GitHubでリポジトリの名前を変えると、イベントは新しい名前で届き、前の行とつながらなくなります。`repoAliases`に足すと、同じリポジトリとして扱います。住所とAPIでは、どちらの名前も使えます。

秘密の値はこのファイルに書きません。`bunx void secret put`でWorkerに入れます。

| 名前 | 要るとき |
| --- | --- |
| `GITHUB_WEBHOOK_SECRET` | いつも |
| `ACTION_ACCESS_CLIENT_ID`、`ACTION_ACCESS_CLIENT_SECRET`、`ACTION_API_TOKEN` | actionを使うとき |
| `ACTION_MODEL` | actionを使うとき。無くても動きます |
| `YONABE_ACCESS_CLIENT_ID`、`YONABE_ACCESS_CLIENT_SECRET`、`YONABE_API_TOKEN`、`YONABE_MODEL` | 上の4つの前の名前です。Workerは`ACTION_`で始まる名前を先に読み、空のときだけこちらを読みます。値は同じです |
| `HOOK_SECRETS` | トークンや鍵を送るHookを使うとき。[Hookのためのキー](#hookのためのキー)を見てください |
| `AI_API_KEY` | `ai`を使うとき。両方がそろうまでAIを呼びません |

### Hookのためのキー

[Hook](#hook)が送ってよい相手と、Hookを変えられるトークンを決めます。どれも書かなければ、Hookは何も送りません。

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
| `access.eventClients` | `/api/events`にイベントを送れるサービストークン。そのトークンが送ったイベントには、`source`の値が付きます。`github`、`github-`で始まる名前、`schedule`、`watch`、`manual`、`hook`、`source`、`execution`、`intervention`、`judgment`は使えません |
| `targets` | Hookと`watches`が要求を送ってよい相手の一覧。自分で決めた名前と、`origin`を書きます。`origin`は`https://`とホスト名だけです。パス、ポート、IPアドレス、`localhost`、自分の`domain`は断ります。`approval: true`を書いた宛先へは、人が`POST /api/interventions/:id/respond`で承認するまで、Hookは要求を送りません。`watches`の読み取りは、承認なしで送ります。サービストークンは承認できず、Hookの側からは外せません |
| `notify` | 既定の通知先。`kind`は`discord`で、`target`は`targets`にある名前です。[Discordへ要求を書かずに知らせる](#discordへ要求を書かずに知らせる)を見てください |
| `globalFetchStrictlyPublic` | 既定は`false`。`true`にすると、Workerに互換フラグの[`global_fetch_strictly_public`](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public)が付き、Workerが送る全部の要求が、外から来る要求と同じ経路を通ります。下の注意を見てください |
| `watches` | 定期に読むURL。中身が変わると、イベントになります |

- `hookClientIds`と`eventClients`を書かなければ、Hookを変えられるのも、イベントを送れるのも、ブラウザでログインした自分だけです
- `apiClientIds`のトークンは、Hookを読めますが、変えられません。すでに配ったトークンに、書く権限は増えません
- 宛先がこのWorkerと同じCloudflareのゾーンにあると、要求はその宛先のAccessのログインとWAFの規則を通らずに届きます。`globalFetchStrictlyPublic`を`true`にすると、両方を通って届きます
- 自分のアカウントの`workers.dev`の住所にある宛先には、既定では届きません。応答は404で、本文は`error code: 1042`です。届かせるには、`globalFetchStrictlyPublic`を`true`にします
- `globalFetchStrictlyPublic`は、1つの宛先だけでなく、Workerが送る全部の要求にかかります。有効にする前に、自分のゾーンへ送るHookと`action.url`の要求に、Accessが求めるheaderが付いていることを確かめてください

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

値を尋ねられるので、`{"notify":{"token":"自分のトークン"}}`のように入れます。headerには`"authorization": "Bearer {{secret.token}}"`と書けます。Hookの`path`にも`/hooks/{{secret.token}}`のように書けます。

- 値に使えるのは、ASCIIの表示できる文字だけです。JSONの全体は5KBまでです
- `path`に入れる値に使えるのは、英数字と`.`、`_`、`~`、`:`、`-`だけです
- もう一度流すと、全体が置き換わります。前の値はCloudflareから読み出せません。控えを安全な場所に残し、1つ足すときも全体を入れ直してください

## 保存するもの

全部、自分のCloudflareアカウントの1つのD1に入ります。

| 表 | 中身 |
| --- | --- |
| `events` | 自分のアカウントから届いた配送。1件が1行で、本文も900KBまで残します。[`githubPayloadRetentionDays`](#webhookの本文を残す期間)を書くと、古い本文は空にします |
| `items` | issueとPRのいまの状態 |
| `item_meta` | ラベル、担当者、本文 |
| `links` | どのPRがどのissueを指すか |
| `action_requests` | actionに頼んだことと、その結果。前の名前は`yonabe_requests`で、マイグレーションが行を残したまま名前を変えます |
| `foreign_installations` | Appを入れたほかのアカウントの名前と、インストールのID |
| `resources` | 観測した対象のいまの状態。[共通の形の表](#共通の形の表へ写す)です。issueとPR、`watches`のURL、`/api/events`に送った対象が入ります |
| `observation_events` | 観測した変化。1件が1行の、共通の形の表です。GitHubの本文は`events`にだけ残します |
| `resource_relations` | 観測した対象の間のつながり。共通の形の表です。GitHubのPRが指すissue、ほかのSourceが見つけたつながり、人が画面で足した関連が入ります |
| `hooks`、`hook_versions` | Hookのいまの状態と、定義の全部の版 |
| `executions` | Hookが送った要求、その結果、応答の先頭の2,000文字、頼んだ仕事の状態。1回の実行が1行です |
| `interventions` | 人に頼んだ承認、確認、質問と、その答え、答えた人のメールアドレス |
| `judgments` | [AIの判定](#aiの判定)の記録。1つの実行に1行で、AIに送った値（`input`）、答え、理由（`reason`）、モデル、額です。`input`と`reason`は30日で消します |
| `ai_calls` | AIを呼んだ1回ごとの台帳。モデル、トークン数、額、かかった時間です。35日を過ぎた行を消します |
| `jobs` | 毎分の処理がどこまで進んだか。手で消すと、`watches`の変化を見落とすことがあります |

- privateのリポジトリの題、本文、コメントも入ります。Hookに差し込んだ値は、`executions`にも残ります
- [Source](#source)の行は、`retentionDays`を過ぎると消します。`judgments`の`input`と`reason`、`ai_calls`の行も、上の表の日数で消します。消すのは毎分の処理のAIの判定の段で、`targets`を`{}`にしている間は動きません。`targets`に宛先があれば、AIの判定を使わなくなった後も消します。[`githubPayloadRetentionDays`](#webhookの本文を残す期間)を書くと、古いGitHubのwebhookの本文は空にします。ほかは自動では消しません。GitHubでissueを消すと、ここでは`deleted`の印が付きますが、中身は残ります。Appを外しても残ります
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
- Hookを使わなくても、Workerは毎分起動します。月に約43,200回で、Workerの要求に数えます。`targets`と`sources`が空なら、D1を読まずに終わります
- 毎分の起動は、Cron Triggerを1つ使います。無料プランで作れるのは、アカウント全体で5つまでです
- `targets`を書いたときの見積もりは、イベントが1日5,000件、有効なHookが3つ、実行が1日50件で、1日に読む行が約5万3千、書く行が約5,100です。手元のデータベースで測った行数からの計算で、Cloudflareの請求で確かめた値ではありません。Hookが呼んだ相手の料金は別です
- 無料プランで1日の上限に届くと、D1は00:00 UTCまで問い合わせを断ります。その間に失敗した配送は、自動では送り直されません
- 無料プランで足りるかは測っていません。特に、大きい配送がCPU時間の10ミリ秒に収まるかは分かりません
- [AIの判定](#aiの判定)を使うと、AIの提供元の費用が別にかかります。目安は[上限と費用](#上限と費用)にあります
- ドメインの料金とactionの費用は別です

## 安全

- **何も設定しなければ、外からは届きません。** 設定に`access`が無い間は、Workerに外から届く住所を付けません。ログインの印が無い、期限切れ、別のアプリのもののどれかなら、Accessを通った要求でもWorkerが断ります
- **webhookの道は、インターネットの誰からでも届きます。** 記録するのは、`X-Hub-Signature-256`が正しい要求だけです。webhookのsecretを知っている人は偽のイベントを書けるので、パスワードと同じに扱ってください
- **`sources`にSlackを足すと、`/webhook/<id>`もインターネットの誰からでも届きます。** 記録するのは、Slackの署名が正しい要求だけです。Signing Secretを知っている人は偽のメッセージを書けます
- **Appにできるのは、** issue、PR、metadataを読むことだけです。秘密鍵があれば、Appを入れた全部のアカウントのそれらを読めます。サーバやリポジトリには置かないでください
- **Hookが要求を送れるのは、`targets`に書いたホストだけです。** Hookを書ける人やトークンでも、ほかのホストへは送れません。`hookClientIds`のトークンを持つ人は、イベントの中身と`HOOK_SECRETS`の値を、`targets`の相手へ送れます
- **Workersのトレースは切ってあります。** トレースは外へ送った要求のURLを残すので、Hookの`path`に入れた秘密の値も残ります。Cloudflareの画面などでトレースを有効にするなら、`path`に秘密の値を書くHookを使わないでください
- **誰がログインできるかは、** Accessの方針で決まります。このアプリでは決めません。通った人は、privateのリポジトリも含めて全部を見られます
- `apiClientIds`、`hookClientIds`、`eventClients`のどれにも無いサービストークンで届くのは、`/__void/`にあるVoidの状態の確認だけです
- **MCPサーバーにできるのは、読むことと案を作ることだけです。** クライアントは、`aiAccess`が`true`のsourceについて、sourceの決まりで出す値を読めます。`proposers`にある相手は、止まったHookを書けます。Hookを有効にすること、答えること、やり直すことは、人と`hookClientIds`のトークンに残ります
- **AIの判定に送るのは、`fields`に書いた、sourceの決まりで出す値だけです。** 秘密の値は送りません。AIの答えで変わるのは、そのイベントで送るかどうかだけです。送る先、送る中身、承認は変わりません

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

画面の索引を2つ足す版へ上げる前に、次のコマンドで行を数えてください。この版のマイグレーション（`20261216221149_curly_thunderbolt.sql`）は、いまある行の数だけD1に書きます。書く行は、実行の行と、実行が書いたEventの行の合計です。無料プランのD1が1日に書ける行は10万です。数が9万を超えるときは、Workersの有料プランに切り替えてから上げるか、前の版のままにしてください。9万は、10万からその日のwebhookとHookの書き込みの分を残した目安です。

```sh
bunx void db execute --remote "SELECT (SELECT count(*) FROM executions) + (SELECT count(*) FROM observation_events WHERE cause_execution_id IS NOT NULL) AS n"
```

### Yonabeからactionへ名前が変わった版に上げる

PRを頼む先のアプリの名前が、Yonabeからactionに変わりました。observationの側の名前も、次のように変わっています。

| 場所 | 前の名前 | 新しい名前 |
| --- | --- | --- |
| 設定の節 | `yonabe` | `action` |
| Workerの変数 | `YONABE_URL`、`YONABE_SENDERS`、`YONABE_LABEL`、`YONABE_HOOK` | `ACTION_URL`、`ACTION_SENDERS`、`ACTION_LABEL`、`ACTION_HOOK` |
| secret | `YONABE_ACCESS_CLIENT_ID`、`YONABE_ACCESS_CLIENT_SECRET`、`YONABE_API_TOKEN`、`YONABE_MODEL` | `ACTION_ACCESS_CLIENT_ID`、`ACTION_ACCESS_CLIENT_SECRET`、`ACTION_API_TOKEN`、`ACTION_MODEL` |
| D1の表 | `yonabe_requests` | `action_requests` |
| ラベルの名前の既定 | `yonabe` | `action` |
| ラベルを作る台本 | `scripts/yonabe-label.ts` | `scripts/action-label.ts` |

設定の節、変数、secretは、前の名前のままでも動きます。表は、更新のときにマイグレーションが行を残したまま`action_requests`に変えます。上げるときに手を入れるのは、ラベルの名前の既定に頼っていた導入だけです。

設定に`label`を書かず、`yonabe`という名前のラベルで頼んでいた導入は、上げるときに`"label": "yonabe"`を足してください。節の名前が`yonabe`のままでも、既定は`action`になります。足さないと、`yonabe`ラベルを付けても頼まれなくなります。

```json
"yonabe": { "url": "https://action.example.com", "senders": ["example"], "label": "yonabe" }
```

名前は、次の2つで移します。どちらを先にしても、片方だけ済ませた途中でも動きます。

1. 設定の節の名前を`yonabe`から`action`に書き換えて、デプロイし直します。中のキーは同じです。Workerの変数は`ACTION_`で始まる名前で出ます。両方の節を書くと、ビルドが止まります
2. secretを新しい名前で入れ直します。値は前と同じです。`YONABE_MODEL`を使っていたなら、`ACTION_MODEL`も入れます

   ```sh
   bunx void secret put ACTION_ACCESS_CLIENT_ID
   bunx void secret put ACTION_ACCESS_CLIENT_SECRET
   bunx void secret put ACTION_API_TOKEN
   ```

Workerは、新しい名前を先に読み、空のときだけ前の名前を読みます。前の名前で入っているsecretは、`/settings`の行に注記が出ます。

Hookの宛先の名前は、自分で付けた名前です。`targets`のキー、`HOOK_SECRETS`の外側のキー、Hookの定義の`target`の3か所にあります。このREADMEの例は`action`と`action-answer`に変わりましたが、前から`yonabe`や`yonabe-answer`で動かしている導入は、そのままで動きます。名前を変えるときは、`targets`と`HOOK_SECRETS`に新しい名前を同じ値で足してデプロイし直し、Hookの定義の`target`を書き換えてから、前の名前を消します。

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
- `policy.approval`を使えない版に戻すときは、承認の要るHookを先に止めます。その版は、新しく届いたイベントの要求を承認なしで送ります。`retry`では、人が断った要求も送ります
- AIの判定を使えない版（mainのコミット`89e69c0`より前）に戻すと、判定の条件を持つHookは次のようになります
  - 判定の条件は当たらないものとして扱い、そのHookは送りません
  - 判定を待っていた実行は拾われず、24時間たつと`expired`になります
  - 判定を待っていた実行と、判定でfalseになった実行は、送る要求を持ちません。`retry`は断ります
  - 定義は変えられません。読むことと、`enabled`を`false`にして止めることはできます
  - 判定の記録の`input`と`reason`、`ai_calls`の行は、戻している間は消えません
- `void db restore`は使いません。戻した時点より後に届いた行が消えます

## 片付け

`void project delete`は、Cloudflareにあるものを消しません。次の順に手で消します。

1. GitHubで、Appの設定の**Advanced** > **Delete GitHub App**を選びます。全部のアカウントから外れます。Appの名前を打って確かめると、数分かけて消えます
2. Cloudflareのダッシュボードで、Worker、D1のデータベースの順に消します。どちらも設定に書いた名前です。集めたデータは無くなります
3. Zero Trustで、Accessのアプリ2つを消します。次に、**Access controls** > **Policies**に手順2の方針3つが残っていれば消します。サービストークンは最後に消します。方針が使っているトークンは、Cloudflareが削除を断るためです
4. 手元のフォルダとAppの秘密鍵を消します。`artifacts/`にはissueの本文が入っていることがあります

[見張り](#毎分の処理が止まったら知らせる)を入れていたなら、Worker `observation-monitor`、そのKVの名前空間、サービストークンとポリシーも消してください。actionを使っていたなら、そちらのAPIトークンとサービストークンも消してください。

## できないこと

- 5MBを超える配送は断ります。900KBを超える配送では、状態は更新しますが、本文は残しません
- 失敗した配送は、3日のうちに**Redeliver**を押さないと失われます
- 画面は日本語で、時刻は日本時間です。どちらも設定では変えられません
- 試していないこと: `cloudflared`でログインした端末から、デプロイしたWorkerの承認に答えること、新しいCloudflareアカウント、Workersの無料プラン、独自ドメインの代わりのworkers.dev、手順2と[片付け](#片付け)をCloudflareのダッシュボードで行うこと。2026-12-16から17に、WorkersとZero Trustを使っているアカウントで、[導入](#導入)を最初から最後まで通し、[更新](#更新)のとおりにデプロイし直し、[片付け](#片付け)のとおりに消しました。手順2と片付けのCloudflareの操作は、ダッシュボードの代わりに`cf`で行いました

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

毎分の処理は、手元では自分で呼びます。開発サーバーを立てたまま、別の端末で打ちます。

```sh
curl -X POST http://127.0.0.1:5317/__void/scheduled -H 'content-type: application/json' \
  -H "x-void-dev-trigger: $(cat .void/dev-trigger-token)" --data '{"cron":"* * * * *"}'
```

[Hook](#hook)を手元で試すときは、宛先と秘密の値を`.env`に1行ずつ足します。手元では、`http://`の宛先も使えます。例は`HOOK_TARGETS='{"notify":{"origin":"http://127.0.0.1:5400"}}'`と`HOOK_SECRETS='{"notify":{"token":"test"}}'`です。

見本は、アカウント`example`から届いた形です。`observation.config.json`がすでにあり、そこに`example`が無いと、202が返って記録されません。

```sh
bun test
bun run typecheck
```

`DEV_NO_AUTH`が使えるのはlocalhostだけで、`.env`はデプロイされません。設定に`access.mcp`があると、localhostの`/mcp`は`proposers`にあるクライアントとして動きます。`db/schema.ts`を変えたら、`bunx void db generate`を流し、できたマイグレーションをコミットします。すでにあるものは書き換えないでください。

## ライセンス

[MIT](LICENSE)
