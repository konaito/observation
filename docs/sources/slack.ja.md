# Slackを観測する

選んだチャンネルのメッセージの投稿、編集、削除を記録します。Slackには何も書き込みません。

> この版では、まだ動きません。設定の形を検査するだけで、書いても何も受けません。

English: [slack.md](slack.md)

## 読むものと残すもの

| | 中身 |
| --- | --- |
| 受けるメッセージ | `channels`に書いたチャンネルのメッセージ。ほかのチャンネルとDMのメッセージは、届いても記録しません |
| 残すもの | チャンネルのid、メッセージの時刻（`ts`）、スレッドの親の時刻、投稿した人とbotのid、本文 |
| 残さないもの | 人の名前、ファイル、添付、ブロック、リアクション |
| Hookに渡すもの | 初めは、id、時刻、状態、メッセージのURLだけです。本文を渡すには、設定の`expose`に書きます |

Slackから届くのは、アプリを作った後のメッセージだけです。前からあるメッセージは読みません。

イベントの種類は4つです。

- `slack.message.received`: メッセージが投稿された。スレッドの返信と、`/me`のメッセージも入ります
- `slack.message.edited`: 本文が編集された。記録した本文を、編集の後の本文にします。リンクの展開だけのように、Slackが編集の印を付けない変化は記録しません
- `slack.message.deleted`: メッセージが消された。記録したメッセージの本文を消します。前に積んだイベントの本文は、保持期間まで残ります
- `slack.delivery.rate_limited`: Slackの配送の上限（1時間に3万件）を超えた。超えた分のメッセージは届かないことがあります

スレッドの返信は、親のメッセージと結びます。本文にGitHubのissueかPRのURLがあれば、観測しているissueかPRと結びます。

### botの発言とHookの輪

既定では、botが投稿、編集したメッセージを記録しません。botのメッセージの削除は、Slackが消したメッセージの中身を付けて送ったときだけ記録しません。HookがSlackに書くときは、botのトークンかIncoming Webhookで書き、`includeBots`を`false`のままにします。人のトークンで書くと、人の投稿として記録され、同じHookがまた動くことがあります。

## Slackの準備

**アプリは、自分のワークスペース1つにだけ入れます。** 設定はワークスペースを照らさず、チャンネルのidだけで記録するかを決めます。ほかのワークスペースに入れたり、配布したりしないでください。

1. [Slackのアプリの一覧](https://api.slack.com/apps)で**Create New App**を押し、manifestから作るほうを選びます
2. [slack-manifest.yml](slack-manifest.yml)を貼ります。`request_url`の`observation.example.com`を自分のWorkerのホストに、最後の`slack`を設定の`id`に書き換えます。ワークスペースを選び、内容を確かめて**Create**を押します
3. **Install App**で、ワークスペースに入れます
4. **Basic Information**の**App Credentials**にある**Signing Secret**を写します
5. **Event Subscriptions**で、**Delayed Events**を有効にします。Workerが応答しなかったときに、Slackが24時間まで送り直します。manifestには書けません
6. 観測するチャンネルで`/invite @observation`を打ち、botを入れます。botが入っていないチャンネルのメッセージは届きません

manifestが求める権限は、`channels:history`と`groups:history`だけです。メッセージを読むことはできますが、書くことはできません。DMを読む権限は求めません。非公開のチャンネルを読まないなら、`groups:history`と`message.groups`を消してかまいません。

## 設定

`observation.config.json`に足します。

```json
{
  "sources": [
    { "id": "slack", "kind": "slack", "workspace": "example", "channels": ["C0123456789"] }
  ]
}
```

| キー | 既定 | 中身 |
| --- | --- | --- |
| `channels` | 必ず書く | 記録するチャンネルのid。1〜50個。チャンネルの名前をクリックした画面の下に、`C`で始まるidがあります |
| `workspace` | 必ず書く | `example.slack.com`の`example`の部分。メッセージのURLを作るのに使います |
| `includeBots` | `false` | `true`なら、botのメッセージも記録します |
| `credential` | `default` | `SOURCE_SLACK`の中の名前 |
| `retentionDays` | 90 | 記録を残す日数 |
| `expose` | なし | Hookに渡す項目を足します。例は`["event.payload.text"]`です |

本文は、チャンネルにいる人が書く文字です。Slack Connectで共有したチャンネルでは、ほかの組織の人も書けます。Hookの宛先がAIなら、指示として読まれることがあります。

## Signing Secretを入れる

```bash
read -rs SIGNING_SECRET   # 写したSigning Secretを貼り付けてEnterを押す
printf '{"default":{"signingSecret":"%s"}}' "$SIGNING_SECRET" | bunx void secret put SOURCE_SLACK
unset SIGNING_SECRET
```

入れてからデプロイし、Slackのアプリの**App Manifest**か**Event Subscriptions**の画面で、Request URLを確かめます。Slackが送る確かめの要求には、署名が合ったときだけ答えます。受け口の`/webhook/<id>`には、Cloudflare Accessの外から届く必要があります。

設定で`credential`を2つ以上使うときは、名前ごとの値を1つのJSONに並べてから入れます。`void secret put`は、前の値を全部置き換えます。

## 届かないとき

Workerは、署名の合わない要求と、時刻が5分を超えてずれた要求を401で断ります。Slackは失敗した配送を3回送り直し、1時間の配送の95%を超えて失敗すると、購読を止めて作った人にメールを送ります。

| 起きること | 直し方 |
| --- | --- |
| Signing SecretをSlackで作り直した | `SOURCE_SLACK`を入れ直す |
| `SOURCE_SLACK`が無いか、`credential`の名前が無い | 値を入れる。それまでは503を返します |
| 購読が止まった | 原因を直してから、Slackのアプリの設定で購読を戻す |

投稿から記録までは数秒です。Workerが約6分の間ずっと応答しなければ、Delayed Eventsを有効にしていない限り、その間のメッセージは届きません。後から履歴を読んで埋めることはしません。
