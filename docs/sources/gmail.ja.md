# Gmailを観測する

届いたメールと、それへの自分の返信を、Gmailのスレッドごとに記録します。本文は読みません。

> この版では、まだ動きません。設定の形を検査するだけで、書いても何も読みません。

English: [gmail.md](gmail.md)

## 読むものと残すもの

| | 中身 |
| --- | --- |
| 読むメール | `labels`に書いたラベルのメール。送信済みは、記録のあるスレッドへの返信だけ |
| 残すもの | 件名、From、To、Cc、Message-ID、In-Reply-To、List-Id、ラベル、届いた時刻 |
| 残さないもの | 本文、本文の抜粋、添付、下書き |
| Hookに渡すもの | 初めは、id、ラベル、時刻、受信か送信か、スレッドのURLだけです。件名とアドレスを渡すには、設定の`expose`に書きます |

初めて読んだときより前のメールは記録しません。前からあるメールでHookが動くことはありません。

イベントの種類は3つです。

- `gmail.thread.received`: メールが届いた
- `gmail.thread.sent`: 記録のあるスレッドに自分が返信した
- `gmail.sync.reset`: 長く止まるなどしてGmailの履歴をたどれなくなり、検索で埋めた。ラベルごとに新しいほうから100件までなので、`after.truncated`がtrueなら、記録していないメールが残っています

スレッドの`state`は、最後のメールが届いたものなら`received`、自分の返信なら`sent`です。`gmail.thread.received`のHookに`delayMinutes`を付けて`resource.state`が`received`かを見れば、返信していないメールを拾えます。

## Googleの準備

自分のGoogleアカウントに、自分だけが使うOAuthクライアントを作ります。[議事録](meeting.ja.md)を観測するときも、同じものを使えます。

1. [Google Cloud](https://console.cloud.google.com/)で、OAuthクライアントを作ります。次のどちらかです
   - **Personal**: 作ったアカウントだけが使えます。[公式の手順](https://support.google.com/cloud/answer/15544987)の「Quick setup for personal use」に従います。確認の済んでいないアプリだという警告は出ません。gmail.comのアカウントで作れるかは、確かめていません
   - **External**: Personalを作れないときに使います。公開ステータスを**In production**にします。認可のときに、確認の済んでいないアプリだという警告が出るので、自分のアプリだと確かめて進みます
2. クライアントの種類は、**Desktop app**か**Web application**にします。Web applicationなら、リダイレクトURIに`http://127.0.0.1:8976`を登録します。最後に`/`を付けません。番号は、空いていればほかでもかまいません
3. [APIライブラリ](https://console.cloud.google.com/apis/library)で、**Gmail API**を有効にします

**公開ステータスをTestingのままにしないでください。** Testingでは、更新トークンが7日で切れ、毎週認可し直すことになります。

Google Workspaceのアカウントでは、管理者の許可が要ることがあります。

## 設定

`observation.config.json`に足します。

```json
{
  "sources": [
    { "id": "gmail", "kind": "gmail", "credential": "default", "labels": ["INBOX"] }
  ]
}
```

| キー | 既定 | 中身 |
| --- | --- | --- |
| `labels` | 必ず書く | 読むラベルのid。1〜3個。`INBOX`のような初めからあるラベルは、名前がidです。自分で作ったラベルは`Label_1`のような形で、[labels.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.labels/list)で見られます |
| `credential` | 必ず書く | `SOURCE_GOOGLE`の中の名前 |
| `everyMinutes` | 5 | 読む間隔。5が下限です |
| `retentionDays` | 90 | 記録を残す日数 |
| `expose` | なし | Hookに渡す項目を足します。例は`["event.payload.subject"]`です |

件名とアドレスは、メールを送った人が決める文字です。Hookの宛先がAIなら、指示として読まれることがあります。

## 認可

設定を書いてから、手元で1回だけ流します。求める権限は、設定にある種類の分だけです。Gmailでは`gmail.readonly`で、メールを読めますが、送ることも消すこともできません。

```bash
export GOOGLE_CLIENT_ID='クライアントのid'
read -rs GOOGLE_CLIENT_SECRET && export GOOGLE_CLIENT_SECRET   # 貼り付けてEnterを押す
SOURCE_GOOGLE=$(bun scripts/google-auth.ts) && printf %s "$SOURCE_GOOGLE" | bunx void secret put SOURCE_GOOGLE
unset GOOGLE_CLIENT_SECRET SOURCE_GOOGLE
```

端末に出たURLをブラウザで開き、観測するアカウントで認可します。待つ時間は5分です。Web applicationのクライアントなら、`bun scripts/google-auth.ts --port 8976`のように、登録した番号を付けます。

`SOURCE_GOOGLE`の形は次のとおりです。

```json
{ "default": { "clientId": "...", "clientSecret": "...", "refreshToken": "..." } }
```

設定で`credential`を2つ以上使うときは、`bun scripts/google-auth.ts work`のように名前を付けて1つずつ流し、出た値を1つのJSONに並べてから入れます。`void secret put`は、前の値を全部置き換えます。

## 止まったとき

| `source.stopped`の理由 | 起きること | 直し方 |
| --- | --- | --- |
| `auth` | アクセスを取り消した、パスワードを変えた、6か月使わなかった、権限が足りない | もう一度認可し、`SOURCE_GOOGLE`を入れ直す |
| `config` | `SOURCE_GOOGLE`に`credential`の名前が無い。`labels`のラベルが無い | 値か設定を直し、デプロイする |

直すと、止まった所から続きを読みます。Gmail APIを有効にしていないときは止まらず、間隔を伸ばしながら試し続けます。

届いてから記録するまでに、最大で約6分かかります。
