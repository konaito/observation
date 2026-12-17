# Observation汎用化・拡張要件定義書

[issue-observatoryのREADME](https://github.com/konaito/issue-observatory/blob/main/README.md)を確認した。

現在のissue-observatoryは、GitHubのIssue・PRの状態変化を観測し、記録し、特定の条件でYonabeを起動するシステムになっている。

つまり、Observationの原型はすでに完成している。ただし、現状は観測対象、イベントの種類、起動条件、実行先のすべてがGitHubに依存している。

**今回必要なのは、GitHub以外にも対応することではなく、GitHub自体を観測対象の一つにまで降格させること。**

以下を追加要件定義とする。

## 1. 抽象化の方針

| 概念    | 現在             | 拡張後                      |
| ----- | -------------- | ------------------------ |
| 観測対象  | GitHub         | 任意の外部システム                |
| 観測単位  | Issue・PR       | 任意のResource              |
| 観測方法  | GitHub Webhook | Webhook・Polling・Cron・API |
| 状態変化  | Issueの作成・更新など  | 任意のEvent                 |
| 起動条件  | yonabeラベル      | 任意のTrigger               |
| 実行処理  | YonabeのPR生成    | 任意のAction                |
| 実行結果  | PR             | 任意の成果物・状態変化              |
| 情報提供先 | 専用UI・REST API  | Dashboard・AI・外部システム      |

現在のGitHub固有の機能を廃止するのではなく、汎用化されたObservationの上にGitHub Integrationとして再配置する。

拡張後のアーキテクチャ

```mermaid
flowchart TB
  subgraph Sources[" "]
    direction TB
    S1["GitHub"]
    S2["Slack"]
    S3["Gmail"]
    S4["freee"]
    S5["Calendar"]
    S6["議事録"]
    S7["Cron"]
    S8["Custom"]
  end
  Adapters["Source Adapters<br/>外部システム固有のデータ取得・認証・変換"]
  subgraph Targets[" "]
    direction TB
    T1["Yonabe"]
    T2["外部API"]
    T3["Dashboard"]
  end
  subgraph Core["Observation Core"]
    direction TB
    C1["Resource<br/>観測対象の現在状態"]
    C2["Event<br/>発生した変化の記録"]
    C3["Trigger<br/>起動条件・判断"]
    C4["Dispatch<br/>実行要求の発行"]
    C1 ~~~ C2 ~~~ C3 ~~~ C4
  end
  Sources --> Adapters
  Adapters --> Core
  Core --> Targets
  Targets -.->|"実行結果も再びObservationへ"| Core
```

## 2. Source：観測対象の汎用化

**REQ-01：任意の観測ソースを登録できること。**

GitHub専用の観測システムではなく、任意の外部サービスを観測対象として追加できる構造に変更する。

| Source          | 観測対象の例           |
| --------------- | ---------------- |
| GitHub          | Issue・PR・レビュー・CI |
| Slack           | メッセージ・スレッド       |
| Gmail           | メールの受信・返信        |
| freee           | 請求書・入金・取引        |
| Google Calendar | 会議の開始・終了         |
| Google Drive    | ドキュメントの作成・更新     |
| 議事録サービス         | 文字起こし・議事録の生成     |
| Yonabe          | セッション・実行結果・エラー   |
| Custom API      | 任意の外部状態          |

**REQ-02：複数の観測方式に対応すること。**

- Webhook：外部サービスからのイベント受信
- Polling：定期的なAPI呼び出しによる状態変化の検知
- Cron：特定時刻・周期による起動
- API Push：外部プログラムからの任意イベント登録
- Manual：人間またはAIからの明示的なイベント発行

Webhookを提供していないサービスであっても観測可能にする。

**REQ-03：観測ソースを追加する際、Observation Coreを改修する必要がないこと。**

サービス固有の認証、データ取得、データ変換はAdapterに閉じ込める。新しいサービスへの対応はAdapterの追加によって実現する。

## 3. Resource：観測対象の抽象化

**REQ-04：Issue・PRを汎用的なResourceへ抽象化すること。**

Resourceとは、外部世界に存在する観測可能な対象である。

```ts
interface Resource {
  id: string;
  sourceId: string;
  type: string;
  externalId: string;
  title?: string;
  url?: string;
  state?: string;
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  observedAt: string;
}
```

GitHubのIssueも、freeeの請求書も、Slackのスレッドも、Observation上ではResourceとして扱えるようにする。

ただし、サービス固有の情報を無理に共通スキーマへ正規化する必要はない。共通部分だけを定義し、残りは`data`に保持する。

**REQ-05：Resource間の関係性を保持できること。**

現在のIssueとPRの関連付けを一般化する。

例えば、

```mermaid
flowchart TB
  A["顧客との会議"] ---|"generated"| B["会議の議事録"]
  B ---|"derived_from"| C["提案書"]
  C ---|"approved_as"| D["契約書"]
  D ---|"generated"| E["開発Issue"]
  E ---|"resolved_by"| F["Pull Request"]
```

異なるサービスに存在するResource同士も関連付けられるようにする。

これによって、顧客との会議から実際の開発完了までの経緯を追跡できる。

## 4. Event：状態変化の抽象化

**REQ-06：観測されたすべての変化を共通のEvent形式で保存すること。**

```ts
interface ObservationEvent {
  id: string;
  sourceId: string;
  type: string;
  resourceId?: string;
  actor?: string;
  occurredAt: string;
  receivedAt: string;
  deduplicationKey: string;

  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  payload: Record<string, unknown>;
}
```

イベントの種類は動的に追加可能とする。

| Event Type                 | 意味             |
| -------------------------- | -------------- |
| `github.issue.created`     | Issueが作成された    |
| `github.pr.merged`         | PRがマージされた      |
| `slack.message.received`   | メッセージが投稿された    |
| `gmail.email.received`     | メールが届いた        |
| `freee.invoice.paid`       | 請求書への入金が確認された  |
| `meeting.transcript.ready` | 議事録が完成した       |
| `yonabe.run.completed`     | AIの仕事が完了した     |
| `yonabe.run.needs_input`   | AIが人間の判断を求めている |
| `schedule.triggered`       | 指定時刻になった       |

**REQ-07：EventとResourceの現在状態を分離すること。**

Eventは過去に何が起きたかを表し、Resourceは現在どうなっているかを表す。

現在のissue-observatoryに存在する`events`と`items`の分離思想を継承する。

**REQ-08：イベントの再処理・重複排除を可能にすること。**

同じWebhookが複数回届いてもActionが重複起動しないこと。また、過去のイベントを新しいHookに対して再評価できること。再評価だけで外部への副作用が発生しないよう、再実行は明示的に指定する。

## 5. Hook：観測と実行を結びつける仕組み

ここが今回の拡張で最も重要な部分になる。

**REQ-09：ユーザーが任意のHookを動的に登録・更新・削除できること。**

現在は「yonabeラベルが付与されたらYonabeを起動する」という処理が個別に実装されている。

これを汎用的なHookとして抽象化する。

```ts
interface Hook {
  id: string;
  name: string;
  enabled: boolean;

  trigger: Trigger;
  conditions: Condition[];
  action: ActionDefinition;
  policy: ExecutionPolicy;
}
```

Hookは以下の四要素から構成する。

| 要素        | 責務            |
| --------- | ------------- |
| Trigger   | いつ評価するか       |
| Condition | どのような条件で実行するか |
| Action    | 何を実行するか       |
| Policy    | どの範囲・権限で実行するか |

**REQ-10：単一イベントだけでなく、状態や時間に基づく条件を設定できること。**

例えば「Issueが作成されたら」だけではなく、「Issueが作成されてから3日経過しても担当者がいなければ」といった条件も定義できるようにする。

**REQ-11：ルールベースの条件判定とAIによる意味的な条件判定の両方に対応すること。**

| 判定方法    | 例                  |
| ------- | ------------------ |
| 完全一致    | yonabeラベルが付与された    |
| 数値比較    | 請求金額が100万円を超えた     |
| 時間経過    | 3日以上返信がない          |
| 複合条件    | PRが未マージかつCIが失敗している |
| AIによる判定 | 顧客が追加の提案を求めている     |
| AIによる判定 | 人間による意思決定が必要になった   |

明確な条件に対して毎回LLMを使用する必要はない。まず決定的なルールで評価し、意味的な判断が必要な場合にAIを使用する。

**REQ-12：Hookの設定変更に再デプロイを必要としないこと。**

Hookの定義はDBに保存し、UI・API経由で追加、変更、有効化、無効化できるようにする。

また、宣言的な設定では表現できない複雑な観測条件については、専用Workerなどのカスタム処理を登録できる拡張性を持たせる。

## 6. Action：実行先の抽象化

**REQ-13：Yonabeへの依存を排除し、任意のActionを登録できること。**

```ts
interface ActionDefinition {
  type: string;
  target: string;
  input: Record<string, unknown>;
}
```

| Action         | 実行内容            |
| -------------- | --------------- |
| Yonabe         | クラウド上でエージェントを起動 |
| HTTP           | 任意のAPIを呼び出す     |
| MCP            | 任意のMCPツールを呼び出す  |
| Webhook        | 外部システムにイベントを通知  |
| Notification   | 人間へ通知する         |
| CreateWorkItem | 確認・対話が必要な仕事を登録  |

Observation自身がClaude CodeやCodexの実行環境になる必要はない。

Observationは実行要求を発行し、実際の業務遂行はYonabeなどの実行システムに委任する。

**REQ-14：Actionに観測した情報を動的に渡せること。**

例えば以下のようなHookを登録できるようにする。

```yaml
name: 会議後の提案書作成

trigger:
  event: meeting.transcript.ready

conditions:
  - type: semantic
    prompt: 顧客への提案書作成が必要な会議か

action:
  type: agent.run
  target: yonabe
  input:
    instructions: |
      議事録を読み、顧客の要望を整理してください。
      その上で提案書の初稿を作成してください。
    context:
      transcript: "{{event.payload.transcript}}"

policy:
  interaction: collaborative
  approvalRequired: true
```

これは目標とする設定形式の例であり、現行Yonabeが非開発業務向けの汎用実行APIを提供しているという意味ではない。Yonabe側にも対応するインターフェースの追加が必要になる。

## 7. 人間の関与度による仕事の分類

**REQ-15：Actionの実行に際し、人間の関与方式を指定できること。**

- Autonomous（自律実行）：人間が確認しなくても完結できる仕事
- Review（最終確認）：AIが仕事を進め、最後に人間が確認する仕事
- Collaborative（共同作業）：人間とAIが継続的にラリーする仕事

**REQ-16：人間の関与方式を実行途中で変更できること。**

自律実行として開始した仕事でも、AIが判断に必要な情報を持っていなければ、人間との共同作業に切り替えられること。

人間が回答した後は、同一セッションに文脈を引き継いで自律実行へ戻れること。

ただし、必須の承認をAI自身の判断で解除することは禁止する。

**REQ-17：人間への介入要求を構造化して取得できること。**

単に「作業が止まった」という情報ではなく、何について判断が必要なのか、どのセッションで回答すべきなのかを保持する。

```ts
interface InterventionRequest {
  id: string;
  runId: string;
  type: "question" | "review" | "approval";
  title: string;
  context: string;
  question?: string;
  artifactUrls?: string[];
  sessionUrl?: string;
  status: "pending" | "resolved" | "cancelled";
}
```

Observationはこれらを観測・記録し、Dashboardへ提供する。実際のラリーや成果物の生成はActions側が担当する。

## 8. Execution：実行状態の管理

**REQ-18：Hookによって発行された実行要求のライフサイクルを追跡できること。**

**REQ-19：実行先からの結果通知を受信できること。**

Actionを発行して終わりではなく、外部実行システムから以下の情報を取得可能にする。

- 実行の開始・進行・完了・失敗
- 成果物のURL
- セッションへのURL
- 人間への質問・承認要求
- エラー情報・再試行の可否
- 実行コスト・実行時間

**REQ-20：Actionの実行結果を新しいEventとしてObservationへ戻すこと。**

これによって単発の自動化ではなく、連続的な業務遂行を実現する。

## 9. ループエンジニアリングへの対応

**REQ-21：Hookの実行結果から別のHookを起動できること。**

あらかじめ巨大なワークフローを定義する必要はない。独立したHookを追加していくことで、それぞれが連結して業務フローを形成する。

| Event | Action |
| --- | --- |
| 会議が終了した | 議事録を生成する |
| 議事録が完成した | 提案書の初稿を作成する |
| 提案書が完成した | 担当者に確認を求める |
| 提案書が承認された | 顧客へ送付する |
| 顧客から返信が届いた | 返信内容を分析する |
| 顧客が提案を承認した | 開発Issueを作成する |
| 開発Issueが作成された | Yonabeで開発する |
| PRがマージされた | 顧客への報告資料を作成する |

各Hookは独立して管理できる。例えば提案書生成の処理だけを変更しても、開発Issueの処理には影響を与えない。

**REQ-22：無限ループや過剰な自動実行を防止すること。**

イベントの因果関係ID、最大連鎖深度、実行回数制限、冪等性キー、クールダウン、予算制限を設ける。

## 10. Dashboard・外部AIとの接続

**REQ-23：Observationの情報を外部から取得できる汎用APIを提供すること。**

DashboardをObservationと一体化させる必要はない。Observationをヘッドレスでも利用可能にする。

| API                                   | 用途             |
| ------------------------------------- | -------------- |
| `GET /api/sources`                    | 観測ソースの取得       |
| `GET /api/resources`                  | 観測対象の検索        |
| `GET /api/events`                     | イベント履歴の取得      |
| `POST /api/events`                    | 外部イベントの登録      |
| `GET /api/relations`                  | Resource間の関係取得 |
| `GET /api/hooks`                      | Hook一覧         |
| `POST /api/hooks`                     | Hook登録         |
| `PATCH /api/hooks/:id`                | Hook変更         |
| `POST /api/hooks/:id/test`            | Hookの試験実行      |
| `GET /api/executions`                 | 実行状態の取得        |
| `GET /api/interventions`              | 人間の介入が必要な仕事の取得 |
| `POST /api/interventions/:id/respond` | 人間からの回答        |

**REQ-24：Observation自体をMCPサーバーとして提供すること。**

ChatGPT、Claude Code、Codexなどから、登録済みのHookや現在の仕事の状態を取得できるようにする。

自然言語で以下のような操作を実現する。

- 今日発生した仕事を教えて。
- 今、自分の判断が必要な仕事は何？
- この顧客に関連するすべての活動を調べて。
- 会議終了後に提案書を作るHookを登録して。
- この業務の自動化を一時停止して。

読み取り権限とHook登録・変更・実行権限は分離する。

## 11. 管理画面の追加

Observationに必要なのは業務管理ダッシュボードではなく、自動化基盤そのものの管理画面である。

Observation管理UI構想

- Overview
- Sources
- Hooks
  - \+ New Hook
  - Issueの自動実装：GitHub → Yonabe、24 runs
  - 会議後の提案書作成：Meeting → Yonabe、8 runs
  - 入金確認：freee → Accounting、12 runs
  - 未返信メールの検知：Cron → Gmail、3 runs
- Resources
- Events
- Executions
- Settings

※ 表示データはUI構想用のサンプル

**REQ-25：管理画面からSource・Hook・Actionを管理できること。**

**REQ-26：Hookのテスト実行、実行履歴、エラー確認、停止、再試行ができること。**

通常の業務遂行時に使うDashboardは別途構築する。

## 12. 非機能要件

現行のCloudflare Workers・D1・Cloudflare Accessによるセルフホスト構成は原則として維持する。

| 項目       | 要件                       |
| -------- | ------------------------ |
| セルフホスト   | ユーザー自身のCloudflare環境で完結   |
| 拡張性      | Adapter追加時にCoreの変更が不要    |
| 認証       | Source・Actionごとに認証情報を管理  |
| 権限       | 読み取り・実行・承認権限の分離          |
| セキュリティ   | Webhook署名検証・認証情報の保護      |
| データ境界    | Sourceごとに外部送信可能な情報を制限    |
| AIセキュリティ | 外部メール等を命令ではなく未信頼データとして処理 |
| 信頼性      | 重複排除・再試行・失敗イベントの保存       |
| 非同期処理    | イベント受信とAction実行を分離       |
| データ管理    | 保持期間・削除・取得範囲を設定可能        |
| 監査性      | 何を観測し、なぜ実行されたかを追跡可能      |
| コスト      | Polling頻度・AI利用量・実行回数の制限  |
| 後方互換性    | 既存GitHub連携・API・保存データを維持  |

なお、現行実装ではログイン可能なユーザー全員が収集された情報を閲覧できる仕様になっている。社内利用に拡張する場合は、Source・プロジェクト・ユーザー単位での閲覧権限も必要になる。

いまの方針は1人用のセルフホストであり、閲覧権限は作らない。

## 13. 実装優先順位

- Phase 1：Observation Coreの抽象化
  - Resource・Event・Relation・Source Adapterの共通化。既存GitHub機能を維持する。
- Phase 2：Hook Engineの実装
  - 動的なHook登録、条件判定、汎用Action、Webhook・Polling・Cron対応。
- Phase 3：Executionの双方向連携
  - Yonabeの起動・状態取得・結果通知・人間への介入要求。
- Phase 4：外部サービスの拡充
  - Slack・議事録・Gmail・freeeなど、実際の業務に必要なAdapterを追加。
- Phase 5：AIによる観測・判断
  - 意味的条件判定、複数Resourceの横断分析、Hook作成支援。
- Phase 6：Dashboardとの統合
  - 人間の確認・対話・意思決定を中心とする業務UIの構築。

## 14. 最低限の完成条件

今回の抽象化が完了したと判断するための受け入れ条件を定義する。

### 受け入れテスト

10 / 10

2026-12-17に、`3fa6df0`の版で`.claude/skills/verify-observation/scripts/acceptance-local.sh`を流し、10個とも通った。手元の開発サーバーと、偽の宛先、偽のAccess、偽の外部サービスで確かめた結果である。

- [x] 既存のGitHub観測機能がそのまま動作する
- [x] yonabeラベルによる起動が汎用Hookとして動作する
- [x] 任意の外部イベントをAPIから登録できる
- [x] Webhook以外にPolling・Cronで観測できる
- [x] 再デプロイせずにHookを追加・変更できる
- [x] Yonabe以外の任意のHTTP APIをActionとして呼び出せる
- [x] 実行結果を新たなEventとして受信できる
- [x] 複数のHookを連鎖させられる
- [x] 人間の介入要求と実行状態をAPIから取得できる
- [x] 重複イベント・無限ループ・権限外実行を防止できる

## 15. このプロジェクトの本質

既存のissue-observatoryを、単に複数サービスに対応したZapierやn8nのようなものにするだけでは不十分だと思う。

ワークフロー自動化に加えて、**外部世界の状態を継続的に記憶し、任意の変化に対して行動を発生させる基盤**にすることが重要になる。

- Observation：世界で何が起きているか
  - 状態の把握・変化の検知・仕事の発生
- Actions：世界にどう働きかけるか
  - 自律実行・共同作業・成果物の生成
- Dashboard：人間は何に関与するべきか
  - 認知・判断・承認・意思決定

Observationは企業の感覚器官であり、Actionsは企業の運動器官であり、Dashboardは人間との接点になる。

Hookを一つ追加するたびに、これまで人間が認知して開始していた仕事が、自律的に発生・遂行されるようになる。

**業務を自動化するだけではなく、業務を始めるという行為そのものを自動化する。** それがissue-observatoryを抽象化する目的だと考える。

型定義、API名、実装フェーズは設計提案である。
