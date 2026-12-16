# Phase 1 の設計: Resource、Event、Relation、Source Adapter

この文書は、[要件定義](../requirements.md)の Phase 1（Observation Core の抽象化）の設計である。対象の issue は #2 で、要件は REQ-01、REQ-03〜REQ-08 のうち Resource、Event、Relation、Source Adapter の共通化に当たる部分である。実装はこの文書の分け方（11章）で行う。

## 1. 範囲

Phase 1 で作るもの。

- Core の3つの表（resources、observation_events、resource_relations）と、そのマイグレーション
- Core の型、書き込み、読み取り、Source を問わない受け口の関数（`src/core/`）
- GitHub の Source Adapter（`src/sources/github/`）。いまの webhook の受け口は、既存の表を書いた後に Core の表も書く
- 過去の行を Core の表へ写す台本（`scripts/backfill-core.ts`）
- テスト用の2つ目の Adapter と、旧版と新版の応答を比べる台本

Phase 1 で作らないもの。Hook、Polling、Cron、`POST /api/events`、外部への実行、AI の判定、新しい管理画面は作らない。`GET /api/resources` などの読み取りの API と、`routes/webhook/[source].ts` のような Source を問わない受け口の route も作らない（13章）。

完了条件は #2 のとおりである。

- いまの GitHub の webhook、画面、/api/items、/api/links が、同じ入力に同じ結果を返す
- 新しい観測対象を、Core のコードを変えずに Adapter を足すだけで扱えることを、テストで示す
- 異なる観測対象の Resource 同士を関連付けられる
- いまの版のデータが入った D1 に新しいマイグレーションを当て、既存の行が残り、共通の形でも読める

## 2. 動かせない条件

いまのコード、Void 1.14.0 の文書と実装、Cloudflare D1 の公式の文書から、次を前提にする。

- webhook の応答は、既存の `events` の行の id を返す（`{"ok":true,"stored":true,"id":N}`）。この id の出どころは `events` への INSERT のまま残す
- 断るときの応答と順番も変えない。503（secret が無い）、413、401、400（header が無い）、400（JSON でない）、202（許可していないアカウント）、200 の重複の順に判定する
- `void deploy` は、マイグレーションを当ててから新しい Worker を出す。Worker の readiness が通らなければ前の版に戻すが、D1 は戻さない。`void project rollback` も D1 を戻さない。前の版のコードは、いつでも新しい D1 の上で動く必要がある
- そのため、マイグレーションは表と索引を足すだけにする。既存の表の名前、列、NOT NULL、索引は変えない。Worker の vars、secret、binding（`DB`）の名前も変えない
- Phase 1 の間、新版も events、items、item_meta、links、foreign_installations、yonabe_requests をいまと同じ中身で書き続ける。前の版に戻したとき、前の版の画面と API がそのまま読めるようにするためである
- 本番のマイグレーションは、1つのファイルを1回の D1 の batch で流す（Void の `d1-handler` の実装）。D1 の1回の問い合わせの上限30秒は batch 全体にかかる
- D1 の上限は、1文 100KB、束縛のパラメータ 100個、1行 2MB、1回の問い合わせ 30秒である。課金の rows written は、索引の行も1行と数える

## 3. 表の置き方の比較

### 3.1 比べた案

- 案(a): Core の表を新しく足し、既存の表から写す。既存の表は GitHub の Adapter の表として残す
- 案(b): 既存の events、items、links に列（source、type など）を足し、共通の形を兼ねさせる
- 案(c): 既存の表の上に SQLite の view を作り、Core はそれを読む。新しい Source の行だけ新しい表に置く

### 3.2 比較

| 軸 | 案(a) 新しい表 | 案(b) 既存の表に列を足す |
| --- | --- | --- |
| 既存の行の移し方 | 要約の列から INSERT で写す。payload は写さない | 足した列を UPDATE で埋める。行は payload ごと書き直される |
| 移すときの書き込み量（手元の測定、5万行） | WAL 20.7MB、DB は 11.0MB 増える | WAL 195.7MB、DB の大きさは変わらない |
| 1件の webhook の rows written | いまより5〜6行増える（3.3） | 新しい列に索引を張らなければ増えない |
| 2つ目の Source の行 | Core の表にだけ入る。旧版の画面と API に出ない | items と events に入り、旧版の応答が変わる（手元で22の応答のうち4つが変わった） |
| 異なる Source の間の関連 | resource_relations の id で持てる | links の4列が GitHub の repo と番号で NOT NULL なので持てない。NOT NULL を外すと表の作り直しになる |
| 二重書きのずれ | 起きうる。台本を流し直せば既存の表に合わせて埋まる（8章） | 1行なので起きない |
| 戻し方 | 前の版は新しい表を読まないので、そのまま動く | 前の版は source の列で絞らないので、2つ目の Source の行が画面に出る |
| コードの量 | Core の書き込み、Adapter、写す台本が要る | 既存の問い合わせに source の絞り込みを足し、items の key の形も変える |

案(b)は、2つ目の Source の行を入れた時点で、旧版の `/?state=all`、`/?state=open`、`/api/items?kind=all&state=all`、`/stats` の応答が変わった（10.4）。戻したときに既存の応答を保てないので採らない。links は、GitHub の repo と番号の列が NOT NULL で、異なる Source の間の関連を持てない。表ごとに分けて評価しても、events と items と links のどれも案(b)では条件を満たさない。

案(c)は、Event の type を読むたびに SQL の CASE で作るので、type での絞り込みに索引が使えない。100MB を超える events を毎回すべて読むことになる。対応の決まりが SQL と TypeScript の2か所にでき、新しい Source の行は別の表になるので、読む側は union を書くことになる。これも採らない。

案(a)を採る。

### 3.3 1件の webhook で増える書き込み

D1 は索引の行も rows written に数える。案(a)で1件の delivery が増やす行は次のとおりである。

- observation_events の INSERT: 表の1行、索引2つ、AUTOINCREMENT の sqlite_sequence の更新で、およそ4行
- resources の upsert: 既にある行の更新なら1行、新しい行なら主キーの索引と合わせて2行
- resource_relations の入れ直し: PR の本文を持つ delivery だけ。消す行と足す行が、それぞれ表と索引2つで3行ずつ

PR の本文を持たない delivery では、合わせて5〜6行である。`routes/stats.tsx` のコメントのとおり events が1日に数千件増える導入先では、1日に1万〜3万行、1か月に30万〜90万行ほど増える。Workers Paid で月の料金に含まれる rows written は5,000万行である。この数字は見積もりで、手元の D1 は rows written を返さなかったので測っていない。

## 4. 表の定義

### 4.1 resources

観測対象のいまの状態を1行で持つ（REQ-04、REQ-07）。

| 列 | 型 | 中身 |
| --- | --- | --- |
| id | text 主キー | `<source>:<external_id>`。例 `github:example/repo#12` |
| source | text NOT NULL | Source の id。GitHub は `github` |
| type | text NOT NULL | Source の中での種類。GitHub は `issue` か `pr` |
| external_id | text NOT NULL | Source の中で一意の名前。GitHub は items.key と同じ `<owner>/<repo>#<number>` |
| title | text | 題 |
| url | text | 元のサービスでの URL |
| state | text | GitHub は items.state と同じ値（open、closed、merged、deleted、transferred） |
| data | text NOT NULL | 共通の列に入らない値の JSON。GitHub は `{"repo","number","author"}` |
| created_at | integer | Source が作った時刻（UTC の Unix ミリ秒）。分からなければ null |
| updated_at | integer NOT NULL | Source の更新時刻（ミリ秒）。古い版で上書きしないための比較に使う |
| observed_at | integer NOT NULL | この行を最後に書いた Worker の時刻（ミリ秒） |

- id を `<source>:<external_id>` と決めて作るので、関連の相手がまだ観測されていなくても id を指せる。いまの links も、items に無い issue を指せる
- type を id に入れない。GitHub の本文の `Closes #12` からは、12 が issue か PR か分からないためである。GitHub では issue と PR が同じ番号の空間を使う
- GitHub の external_id の repo は、REPO_ALIASES の stored の名前にする。items と links と同じ名前である
- 時刻は Core の表ではすべて整数のミリ秒にする。Source ごとに ISO 8601 の書き方（秒まで、ミリ秒まで）が違っても、並べ替えと比較が正しくなる。読み取りの関数は、要件の型どおり ISO 8601 の文字列で返す
- 索引は主キーだけにする。Source や更新時刻で一覧にする読み取りは Phase 1 に無い。後の Phase で `CREATE INDEX` を足しても表は作り直さない

### 4.2 observation_events

観測した変化を1件1行で追記し、消さない（REQ-06、REQ-07、REQ-08）。

| 列 | 型 | 中身 |
| --- | --- | --- |
| id | integer 主キー AUTOINCREMENT | 追記の順の番号 |
| source | text NOT NULL | Source の id |
| type | text NOT NULL | `github.issue.created` の形（6章） |
| dedup_key | text NOT NULL | 重複を見分ける鍵。GitHub は X-GitHub-Delivery |
| resource_id | text | 結びつく Resource の id。無い Event（ping など）は null |
| actor | text | 変化を起こした人 |
| occurred_at | integer NOT NULL | 変化が起きた時刻（ミリ秒） |
| received_at | integer NOT NULL | Worker が受けた時刻（ミリ秒） |
| before | text | 変化の前の値の JSON（6.3） |
| after | text | 変化の後の値の JSON（6.3） |
| payload | text | 受けた本文。Core の外に本文を持つ Source では null |

- 索引は `(source, dedup_key)` の一意の索引と、`(resource_id, occurred_at)` の2つにする。後者は Resource ごとの履歴を、表を全部読まずに引くために使う
- id を AUTOINCREMENT にするのは、行を消した後に同じ id が再び使われないようにするためである。Phase 2 で過去の Event を読み直すとき（REQ-08）、id を読み進めの位置に使える
- GitHub の Event の payload は null にする。本文は既存の events.payload にあり、Adapter の `loadPayload` が delivery の id で読む。100MB を超える本文を写さない
- 写した過去の行は、新版が出た後の行より大きい id を持つ。並べるときは occurred_at か received_at を使う

### 4.3 resource_relations

Resource の間の関連を持つ（REQ-05）。

| 列 | 型 | 中身 |
| --- | --- | --- |
| from_id | text NOT NULL | 関連を言っている側の Resource の id（PR の本文なら PR） |
| origin | text NOT NULL | 関連をどこから導いたか。入れ直す範囲の鍵になる。GitHub の PR の本文は `github.body` |
| to_id | text NOT NULL | 指されている側の Resource の id |
| type | text NOT NULL | 関連の種類（7章） |

- 主キーは `(from_id, origin, to_id, type)`。from_id から引く読み取りと、`(from_id, origin)` で消す入れ直しの両方にこの索引を使う
- `(to_id)` の索引を張る。いまの `/api/links?issue=` と同じ向きの読み取りに使う
- origin を主キーに入れるのは、REQ-02 の Manual（人や AI が明示的に登録する）や別の Source が同じ Resource から関連を足しても、PR の本文の入れ直しがそれを消さないようにするためである。後から主キーを変えると表の作り直しになるので、いま入れる

### 4.4 Source

Phase 1 では Source の表を作らない。Source はコードの Adapter として登録し、各表の source の列は文字列で持つ。Phase 1 の Source には、実行時に変える設定が無い。GitHub の秘密の値は、いまどおり Worker の secret（`GITHUB_WEBHOOK_SECRET`）にある。REQ-01 の登録や、Source ごとの認証情報（12章の非機能要件）が要る Phase で、`sources` の表を、主キーを既存の source の値（`github`）に合わせて足す。既存の行は書き換えない。

### 4.5 マイグレーション

`db/schema.ts` に3つの表を足して `bunx void db generate` を走らせると、CREATE TABLE と CREATE INDEX だけの SQL が1つできる。手元で作った SQL を [10章](#10-手元で確かめた結果)の確認に使った。マイグレーションでは行を写さない。写すのは8章の台本である。

## 5. Source Adapter のインターフェース

### 5.1 型

`src/core/types.ts` に置く。

```ts
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

// D1 に流す1文。params は 100 個まで、sql は 100KB まで
export type Statement = { sql: string; params: (string | number | null)[] }
export type StatementResult = { rows: Record<string, unknown>[]; changes: number }
// 文の列を1つの transaction で流す。Worker では D1 の batch、テストでは bun:sqlite
export type Executor = { batch(statements: Statement[]): Promise<StatementResult[]> }

// origin ごとに入れ直す関連の組。relations が [] なら、その origin の行を全部外す
export type RelationSet = { origin: string; relations: { toId: string; type: string }[] }

export type ResourceDraft = {
  type: string
  externalId: string
  title: string | null
  url: string | null
  state: string | null
  data: { [key: string]: Json }
  createdAt: number | null
  updatedAt: number
  // 渡した origin の関連だけを入れ直す。渡さない origin には触らない
  relationSets?: RelationSet[]
}

export type EventDraft = {
  type: string
  dedupKey: string
  resourceExternalId: string | null
  actor: string | null
  occurredAt: number
  before: { [key: string]: Json } | null
  after: { [key: string]: Json } | null
  payload: string | null
}

export type Observation = { events: EventDraft[]; resources: ResourceDraft[] }

export type IncomingRequest = { headers: Headers; body: string }
export type Rejection = { status: number; body: { [key: string]: Json } }

export type SourceAdapter<Env, Accepted> = {
  id: string
  statesKeptOnTie?: readonly string[]
  accept(request: IncomingRequest, env: Env): Promise<{ ok: true; value: Accepted } | { ok: false; rejection: Rejection }>
  normalize(accepted: Accepted, env: Env, receivedAt: number): Observation
  loadPayload?(dedupKey: string, exec: Executor): Promise<string | null>
}
```

- `accept` は受け口の認証（署名の確認）と本文の読み取りを行い、DB に触らない。断るときの status と本文を Adapter が決める。GitHub は2章の順と文言をそのまま返す
- `normalize` は受け取った1件を Event と Resource と Relation の下書きにし、DB に触らない。1件から複数の Resource を返してよい（GitHub の transferred は移した元と移し先の2つ）
- 重複の鍵は `EventDraft.dedupKey` で Adapter が決める
- `statesKeptOnTie` は、同じ updatedAt の下書きが後から来ても上書きしない state である。GitHub は `["transferred"]` にする。いまの items の決まりと同じで、移した issue の行が同じ時刻の別の delivery で open に戻らないようにするためである
- `loadPayload` は、本文を Core の外に持つ Source だけが書く

### 5.2 Core の関数

| ファイル | 関数 | 中身 |
| --- | --- | --- |
| `src/core/ids.ts` | `resourceId(source, externalId)` | `<source>:<externalId>` を返す |
| `src/core/store.ts` | `planRecord(adapter, observation, receivedAt)` | 書き込みの文の列を作る純粋な関数。1件の delivery を1回の batch にする |
| `src/core/store.ts` | `record(exec, adapter, observation, receivedAt)` | 上の文を流し、Event ごとの新規か重複か、Resource ごとの書いたか書かなかったかを返す |
| `src/core/store.ts` | `readResource`、`readEvents`、`readRelations` | 共通の形で読む。履歴は `(resource_id, occurred_at)`、関連は主キーと `(to_id)` の索引で引き、件数に上限を付ける |
| `src/core/store.ts` | `assertD1Limits(statement)` | 束縛が 100 個、文が 100KB を超える文を、流す前に投げる |
| `src/core/intake.ts` | `ingest(adapter, request, env, exec, receivedAt)` | `accept`、`normalize`、`record` を順に呼び、status と本文を返す |
| `src/core/d1.ts` | `d1Executor(binding)` | D1 の binding の `batch` で `Executor` を作る |

`record` の1回の batch の中身は次の順である。

1. Event ごとに `INSERT ... ON CONFLICT(source, dedup_key) DO NOTHING RETURNING id`
2. Resource ごとに upsert。`excluded.updated_at >= resources.updated_at` のときだけ書く。同じ updated_at で、いまの state が `statesKeptOnTie` にあれば state を残す。created_at は `coalesce(excluded.created_at, resources.created_at)` にし、null で消さない
3. `relationSets` の組ごとに、`(from_id, origin)` の行を消して入れ直す。消す文と足す文には「resources のいまの updated_at がこの下書きの updatedAt と等しい」という条件を付ける。古い delivery は2で書かれないので、関連も入れ直さない。足す文は1文24行まで（4列と条件の2つで束縛が100以内）

D1 の batch は1つの transaction として流れる。2と3が同じ batch にあるので、新しい版の関連を古い版の delivery が後から上書きすることはない。いまの links にはこの順の決まりが無く、古い delivery の入れ直しが後から流れうる。このずれは8章の台本が links に合わせて直す。

### 5.3 Core と GitHub の Adapter の線

`src/core/` には Source の名前を書かない。`src/core/` の中に `github` の文字列が無いことと、`src/core/` が `src/sources/` と `src/server/` を import しないことを、テストで確かめる（11章の issue 2）。

GitHub だけの決まりは、次の場所に残す。

| 決まり | 置き場 |
| --- | --- |
| X-Hub-Signature-256 の確認、本文の大きさ、header、JSON の読み取り | `src/sources/github/adapter.ts` の `accept` |
| ALLOWED_ACCOUNTS と foreign_installations | `routes/webhook/github.ts`（いまのまま） |
| 既存の表（events、items、item_meta、links）への書き込み | `routes/webhook/github.ts`（いまのまま） |
| REPO_ALIASES の stored の名前 | `src/sources/github/map.ts` が external_id に使う |
| PR の本文からの参照の抜き出し（BARE_REF_REPOS、IGNORED_REF_PREFIXES） | `src/server/links.ts` の `extractLinks` を `map.ts` から呼ぶ |
| transferred の移し先の行と、同じ時刻で open に戻さない決まり | `map.ts` が2つ目の Resource を返し、`statesKeptOnTie` で止める |
| closed_at と merged_at の「キーが無ければ上書きしない」 | items にだけある。Phase 1 の Resource はこの2つを持たない |
| Yonabe | `routes/webhook/github.ts` と `src/server/yonabe*.ts`（いまのまま） |
| 900KB を超える本文を null にする決まり | 既存の events の書き込み（いまのまま）。Core の payload はいつも null |

`src/server/github.ts`、`links.ts`、`repos.ts` は動かさない。動かすと既存の route の import がすべて変わるためである。`src/sources/github/` はそれらを import して使う。

### 5.4 GitHub の受け口の流れ

`routes/webhook/github.ts` は次の順にする。

1. `github.accept` で断るものを断る（いまと同じ status と本文を、`c.json` で返す）
2. いまの処理をそのまま行う。許可していないアカウント、events の INSERT と重複、items、item_meta、links、transferred、Yonabe
3. 重複でなければ、2の Yonabe の前に `record(d1Executor(env.DB), github, github.normalize(...), now)` を呼ぶ。失敗は `console.error` に残し、応答は変えない

Core の書き込みは応答の前に同期で行う。`waitUntil` に回すと、手元の開発サーバーに ExecutionContext が無く、試験で順番が変わるためである。増える時間は D1 の batch の1往復である。

2つ目の Adapter は `ingest` を通す。`ingest` の応答は、受けた Event が1件でも新しければ `{"ok":true,"stored":true}`、全部が重複なら `{"ok":true,"stored":false,"reason":"duplicate"}` にする。

## 6. Event

### 6.1 type の名前

`<source>.<Resource の type>.<動き>` の形にする。GitHub の Event の type は、既存の events の列（event、action、kind、state）だけから決まる。

| GitHub の event | action | 条件 | type |
| --- | --- | --- | --- |
| issues | opened | | `github.issue.created` |
| issues | それ以外 | | `github.issue.<action>`（closed、reopened、edited、labeled、transferred、deleted など） |
| pull_request | opened | | `github.pr.created` |
| pull_request | closed | state が merged | `github.pr.merged` |
| pull_request | closed | それ以外 | `github.pr.closed` |
| pull_request | それ以外 | | `github.pr.<action>`（edited、synchronize、reopened、labeled など） |
| issue_comment | created、edited、deleted | issue へのコメント | `github.issue.comment_<action>` |
| issue_comment | 同上 | PR へのコメント | `github.pr.comment_<action>` |
| pull_request_review | submitted など | | `github.pr.review_<action>` |
| pull_request_review_comment | created など | | `github.pr.review_comment_<action>` |
| 上に無い event で、issue か PR に結びつくもの | | | `github.<kind>.<event から issue_ か pull_request_ を除いた名前>_<action>` |
| ping | なし | | `github.ping` |
| installation、installation_repositories | created、added など | | `github.<event>.<action>` |
| 上に無い event で、issue か PR に結びつかないもの | | | `github.<event>`。action があれば `.<action>` を付ける |

- 表に無い組み合わせも、最後の2行のどちらかに必ず当たる
- issues と pull_request で action が無いときは `unknown` を置く
- merged は action ではない。いまの `summarize` が出す state（pull_request.merged か merged_at を見る）で決める
- 「issue か PR に結びつく」は、いまの events.kind が null でないことと同じである

### 6.2 重複の鍵と古い delivery

- 重複の鍵は X-GitHub-Delivery で、`(source, dedup_key)` の一意の索引で止める。GitHub の再送は同じ delivery の id で来る
- 既存の events がすでに重複の判定をしているので、GitHub の受け口では重複の delivery の Core への書き込みは起きない。Core の一意の索引は、写す台本と2つ目の Adapter のためにある
- GitHub の updated_at が古い delivery も、Event としては積む（いまの events と同じ）。Resource は上書きせず、関連も入れ直さない（5.2）
- occurred_at は、issue か PR に結びつく Event では GitHub の updated_at、結びつかない Event では received_at にする

### 6.3 before と after

- after は、issue か PR に結びつく Event で `{"title": <題>, "state": <状態>}` にする。値はその delivery が送ってきたもので、D1 のいまの行ではない。古い delivery の after は、その時点の値になる
- before は、GitHub が `changes.title.from` を送ってきたときだけ `{"title": <前の題>}` にし、それ以外は null にする。前の state は Event の type から分かるので入れない
- 本文、ラベル、assignee は before と after に入れない。それぞれ payload と item_meta にある
- after と before を DB を読まずに決めるので、届く順が前後しても、写す台本で作っても、同じ値になる。ただし写した過去の行の before はいつも null である。写すときに payload を読まないためである

## 7. Relation

### 7.1 種類と向き

- 向きは、関連を言っている Resource から、指されている Resource へ向ける。PR の本文が issue を指すなら、from が PR、to が issue である
- GitHub の種類は、いまの links.kind と同じ `closes`、`refs`、`mention` にする。名前を変えると、写すときと比べるときに対応表が要るためである。要件の例（generated、derived_from、resolved_by など）は、それぞれの Source が同じ形で使う
- origin は `github.body` にする

### 7.2 いまの links の決まりを保つ

| いまの links の決まり | 共通の形での置き場 |
| --- | --- |
| PR の本文を持つ delivery を受けるたびに、その PR の行を全部消して入れ直す | ResourceDraft.relationSets に origin `github.body` の組を渡すと、`(from_id, origin)` の行を入れ直す。本文に参照が無ければ relations を `[]` にする |
| 本文のキーが無い payload では触らない | relationSets を渡さない |
| items を書かなかった古い delivery では触らない | 5.2 の updated_at の条件 |
| 同じ issue を何度も書いた PR は強い方の1行 | `extractLinks` がいまどおり1行にする |
| 指す issue が items に無くてもよい | to_id は id の文字列で、resources の行が無くてもよい |

### 7.3 異なる Source の間の関連

to_id は `<source>:<external_id>` なので、別の Source の Resource も指せる。テスト用の Adapter は、`test:thing-1` から `github:example/repo#1` への `refs` を書き、`readRelations("github:example/repo#1")` の to の側にそれが出ることを確かめる（11章の issue 2）。

別の Source が GitHub の Resource を指すとき、id の作り方（stored の repo の名前）を知っている必要がある。GitHub の URL から id を作る関数は、実際の2つ目の Source を足す Phase 4 で GitHub の Adapter に足す。

## 8. 移し方

### 8.1 順番

1. 新しい版を出す。`void deploy` がマイグレーション（表と索引を足すだけ）を当て、その後に新しい Worker を出す。当ててから出るまでの間は前の版が動き、既存の表だけを書く
2. 新しい版が、既存の表と Core の表の両方を書き始める
3. `bun scripts/backfill-core.ts --remote` で、Core の表に無い分と古い分を数える。`--apply` を付けると写す。何度流してもよい
4. 前の版に戻したとき（8.4）と、Core の書き込みが失敗した `console.error` を見たときも、3を流し直す

### 8.2 写し方

写す台本は既存の表を正とし、SQL の文で D1 の中で写す。payload は読まない。手元で使った文は付録 A にある。

- events から observation_events へ。id の範囲（1文5,000行）ごとに `INSERT OR IGNORE ... SELECT ... FROM events`。台本を始めた時点の最大の id までを写す。それより後の行は新しい版が書いている
- items から resources へ。key の範囲（1文1,000行）ごとに upsert。条件は5.2の2と同じで、古い版では書かない。同じ版で中身も同じなら書かない
- links から resource_relations へ。links に無い `github.body` の行を消す文と、links の行を `INSERT OR IGNORE` で足す文の2つ。どちらも1文の中で links のいまの中身を読むので、途中で webhook が links を書き換えても、最後は links と同じになる

1回目と2回目で結果は同じになり、2回目の changes は0になる（10.3）。

SQL での対応（type、id、after）は、`src/sources/github/map.ts` の TypeScript の対応と同じでなければならない。同じ行を両方に通して比べるテストを置く（11章の issue 3）。

### 8.3 途中で止まったとき

- 写す台本はどの文で止まっても、既存の表には書かないので、既存の機能は動き続ける。流し直せば続きから埋まる
- Core の書き込みが失敗しても、既存の表はもう書き終わっていて、応答も変わらない。欠けた行は8.1の3で埋まる
- Core の表が欠けていても、Phase 1 では画面も API も Core の表を読まない

### 8.4 戻すとき

- `void project rollback` で前の版の Worker に戻す。D1 は戻さない。前の版は Core の表を読まず、既存の表をいまどおり書くので、そのまま動く（10.5）
- 戻している間の webhook は既存の表にだけ入る。再び新しい版を出した後に8.1の3を流すと、欠けた Event、古い Resource、links と違う関連が埋まる（10.5）
- コードを前のコミットに戻して出し直すときは、`db/migrations/` の新しいファイルと `db/schema.ts` の3つの表を残し、コードだけを戻すコミットを作る。手元の `void dev` は、適用済みのマイグレーションのファイルが無いと警告を出す（10.5）。本番の `void deploy` が同じ理由で止まるかは確かめていない
- `void db restore` は、戻した時点より後の書き込みを捨てるので使わない

## 9. 確かめ方

### 9.1 D1 の要らないテスト

`bun test` は Worker も D1 も無しで動く。Core の書き込みを `planRecord`（文の列を作る純粋な関数）と `Executor`（流す部分）に分け、テストでは bun:sqlite に `db/migrations/` の SQL を当てた `Executor` を使う（`test/helpers/sqlite.ts`）。D1 と同じ SQLite の文がそのまま流れ、`assertD1Limits` で文の大きさと束縛の数も確かめる。手元の D1 の SQLite は 3.54.1、bun:sqlite は 3.54.0 で、5.2の upsert と入れ直しの文がどちらでも通った（10.6）。

### 9.2 旧版と新版の応答を比べる

`.claude/skills/verify-observation/scripts/replay-compare.sh` を足す。

1. 比べる元の版を `git archive` で一時ディレクトリに出し、いまの版と別々の手元の D1 で開発サーバーを2つ立てる。元の版は引数で渡し、既定は Phase 1 の前の main（f89be27）にする
2. 同じ webhook の列を、同じ delivery の id で両方に送る。列には、改名した repo、transferred と同じ時刻の closed、遅れて届いた古い opened、merged、review、deleted、許可していないアカウント、重複、違う署名、署名なし、JSON でない本文を入れる
3. 各 webhook の status、content-type、本文と、画面と API の GET の応答を残す。画面の JST の時刻は伏せる
4. 2つの結果を diff し、1バイトでも違えば FAIL にする
5. いまの版の D1 で、resources と items、resource_relations と links、observation_events と events を突き合わせる

手元で使った webhook の列と GET の一覧（10.2）を、この台本の元にする。

### 9.3 Core を変えずに2つ目の Adapter を足す

`test/fixtures/test-adapter.ts` に、`src/core/` だけを import する Adapter を置く。`x-test-token` の header で認証し、JSON の本文から Resource と Event と関連を作る。テストでは次を確かめる。

- `ingest` で受けると、`test:thing-1` の Resource、`test.thing.updated` の Event、`github:example/repo#1` への関連が読める
- 同じ本文の再送は重複になり、古い updatedAt の本文は Resource を上書きしない
- token が違えば Adapter の決めた status で断られ、何も書かれない
- このテストのために `src/core/` を変えていないことは、PR の差分で見る

## 10. 手元で確かめた結果

改名の前の版（4ba3cdb、以下「旧版」）の写しを repo の外に作り、手元の D1 で確かめた。改名（#3）は名前だけを変え、表と受け口の処理は同じである。どの測定も1回だけである。手元の D1 は本番の D1 より速く、本番の時間はこれより長い。証拠と使い捨ての台本は、本体の checkout の `artifacts/phase1-design/` に置き、repo には入れていない。

### 10.1 作り物のデータ

- 旧版の開発サーバーに、署名つきの webhook を22件送った（9.2の列）
- そのうえで、手元の D1 の SQLite に直接、events 50,000行（payload は1行2.9KB ほど）、items 10,000行、item_meta 10,000行、links 4,950行を足した。DB は 204MB になった
- 合わせて events 50,016行、items 10,006行、item_meta 10,006行、links 4,951行

### 10.2 マイグレーション

- 4.5の SQL を `bunx void db migrate` で当てた。0.26秒で終わった
- 当てた後も、events、items、item_meta、links の件数は当てる前と同じだった

### 10.3 写す台本

| 項目 | 1回目 | 2回目 |
| --- | --- | --- |
| 文の数 | 24 | 24 |
| 1文の最大の大きさ | 1,207 バイト（束縛なし） | 同じ |
| SQL の時間の合計 | 563 ミリ秒 | 213 ミリ秒 |
| 1文の最大の時間 | 69 ミリ秒（events 5,000行） | 23 ミリ秒 |
| 台本の時間 | 9.1秒（`void db execute` の起動が1文あたり0.35秒ほど） | 9.3秒 |
| changes | 64,973（50,016 + 10,006 + 4,951） | 0 |

- 写した後の件数は、observation_events 50,016、resources 10,006、resource_relations 4,951 で、既存の表と同じだった
- DB は 204.1MB から 218.8MB になった
- 共通の形で読むと、改名した repo の行は stored の名前（`github:example/old-name#3`）にまとまり、題は新しい名前で受けた edited のものだった。transferred の元の行は transferred のまま、移し先は open だった。同じ時刻に届いた closed の Event は after が closed で、Resource は transferred のままだった。PR の関連は links と同じ1行（closes）だった。merged は `github.pr.merged`、review は `github.pr.review_submitted`、ping は resource_id が null の `github.ping` になった

### 10.4 案(b)の確かめ

- 同じ 204MB の写しで、案(a)の INSERT と案(b)の UPDATE（events に6列を足して埋める）を、WAL の自動の書き出しを止めて流した。案(a)は WAL 20.7MB、348ミリ秒、DB は 11.0MB 増えた。案(b)は WAL 195.7MB、485ミリ秒で、events を payload ごとほぼ全部書き直した
- 案(b)の形で、2つ目の Source の行を items と events に1行ずつ入れ、旧版のコードで22の GET を取った。元の D1 の応答と比べると、`/?state=all`、`/?state=open`、`/api/items?kind=all&state=all`、`/stats` の4つが変わった

### 10.5 戻すとき

- 写した後の D1 の上で、旧版のコード（新しいマイグレーションのファイルが無い）を動かし、22の GET を取った。マイグレーションを当てる前の D1 で取った応答と、JST の時刻を伏せて比べると、1バイトも違わなかった
- このとき `void dev` は「適用済みのマイグレーションのファイルが手元に無い」という Migration error をログに出したが、応答は返した
- 戻した版に webhook を2件送り（issue の題の edited、PR の本文から参照を消した edited）、写す台本を流し直した。changes は5で、Event が2件増え、Resource が2件新しい版になり、links から消えた関連が1行消えた

### 10.6 テストの継ぎ目

bun:sqlite に `db/migrations/` の7つの SQL を当て、5.2の upsert と関連の入れ直しを1つの transaction で流した。新しい版（updated_at 2）の後に古い版（updated_at 1）を流しても、関連は新しい版のまま残った。transferred の後に同じ updated_at の closed を流しても、state は transferred のまま残った。

## 11. 実装の分け方

先に issue 1 で型とファイルの骨組みを入れ、残りの3つを3人が同時に進める。issue 2〜4 は互いに同じファイルを触らない。issue 1 が関数の形だけを置いたファイルは、下の表でそのファイルを持つ issue が、issue 1 のマージの後に中身で置き換える。型を変える必要が出たら、変える人がその変更だけの PR を先に出す。

issue 1 が置く関数の形は、5.1の型と5.2の表に加えて次の2つである。

- `src/sources/github/map.ts`: `eventType(event, action, kind, state): string` と、`toObservation(deliveryId, event, payload, rules, receivedAt): Observation`
- `src/sources/github/adapter.ts`: `github: SourceAdapter<GithubEnv, GithubAccepted>`。`normalize` は `toObservation` を呼ぶだけにする

| | issue 1 骨組み | issue 2 Core | issue 3 GitHub の対応と写す台本 | issue 4 GitHub の受け口 |
| --- | --- | --- | --- | --- |
| 触るファイル | `db/schema.ts`、`db/migrations/`（生成したファイルと meta）、`src/core/types.ts`、`src/core/ids.ts`、`src/core/store.ts`・`intake.ts`・`d1.ts`（関数の形だけで中身は throw）、`src/sources/github/map.ts`・`adapter.ts`（同じ）、`test/helpers/sqlite.ts`、`test/core/schema.test.ts`、`AGENTS.md` | `src/core/store.ts`、`src/core/intake.ts`、`src/core/d1.ts`、`test/core/*.test.ts`（schema.test.ts を除く）、`test/fixtures/test-adapter.ts` | `src/sources/github/map.ts`、`src/sources/github/backfill-sql.ts`、`scripts/backfill-core.ts`、`test/sources/github/map.test.ts`、`test/sources/github/backfill.test.ts`、`README.md`、`README.ja.md` | `src/sources/github/adapter.ts`、`routes/webhook/github.ts`、`test/sources/github/adapter.test.ts`、`.claude/skills/verify-observation/`（replay-compare.sh、webhook の列、SKILL.md） |
| 完了条件 | マイグレーションが CREATE だけで、`void db generate` を流し直しても差分が出ない。`test/helpers/sqlite.ts` で全部のマイグレーションが当たる。typecheck、test、build が通る | 5.2の関数がそろう。9.1と9.3のテストが通る。`src/core/` に github の文字列が無く、`src/sources/` と `src/server/` を import しないことをテストで見る | 6.1の表の全部の行を map.test.ts で確かめる。8.2の SQL と map.ts の対応が同じ行で一致する。写す台本の2回目の changes が0になる。戻している間の書き込みを埋めるテストがある | 2章の断る順と本文が変わらないことを adapter.test.ts で確かめる。9.2の台本で旧版と新版の応答が1バイトも違わない。いまの verify-observation の3つの台本が通る |
| 依存 | なし | issue 1 | issue 1 | issue 1。9.2の台本を流すには issue 2 と 3 が要る |
| マージの順 | 1番目 | 2番目か3番目 | 2番目か3番目 | 4番目 |

- issue 4 は issue 1 のブランチから始め、`accept` と `loadPayload` とテストを先に書く。issue 2 と 3 がマージされたら取り込み、`record` を呼ぶ行を足して9.2の台本を流す
- 写す台本の手順（8.1）は issue 3 が README に書く。導入先が新しい版に移るときに流すためである
- AGENTS.md には、Core は `src/core/`、Source ごとの処理は `src/sources/<id>/` に置き、Core に Source の名前を書かないという決まりを足す（issue 1）
- どの issue も D1 を読み書きするので、PR 本文の cloudflare-do-safety の欄に、全件の読み取りと上限の無いループが無いことを書く。写す台本は items の key を全部読むが、手で流す1回きりの台本で、Worker の中では流さない

## 12. 後の Phase で表を作り直さずに済むか

| Phase | 要る変更 | 表の作り直し |
| --- | --- | --- |
| 2 Hook | hooks と executions の表を足す。type で読む索引 `(type, id)` を足す。因果の id と連鎖の深さ（REQ-22）は observation_events に NULL 可の列で足す。Polling、Cron、`POST /api/events` は、それぞれの Adapter が `record` を呼ぶ。Source ごとの設定と認証情報は `sources` の表に置く | 要らない（表と索引と NULL 可の列を足すだけ） |
| 2 Hook の発火 | 発火は `record` の戻り値から行い、表を読み回さない。写す台本は `record` を通らないので、過去の行で Hook は動かない | 要らない |
| 3 Execution | Yonabe を Source にし、run を Resource、結果を Event、run から PR への関連を resource_relations に置く（REQ-20） | 要らない |
| 4 外部サービス | Adapter を足す。`routes/webhook/[source].ts` と、Access を通さない受け口の一覧（いまは `middleware/01.access.ts` が `/webhook/github` だけを通す）が要る。導入先の Access の設定にも同じ道を足す必要がある | 要らない |
| 5 AI | resources と observation_events を読む。Resource の data に Source ごとの値を足す | 要らない |
| 6 Dashboard | 読み取りの API（REQ-23）を足し、一覧に要る索引を足す | 要らない |
| 非機能要件の権限、データ管理 | resources と observation_events は source の列を持ち、resource_relations は origin の頭で Source が分かるので、Source ごとに絞れる。保持期間で消すときは received_at の索引を足す | 要らない |

Phase 1 の表に、作り直しが要る形（後から変える主キー、外す NOT NULL）は無い。resource_relations の主キーに origin を入れたのは、このためである（4.3）。

## 13. 決めきれていない点

次は本人の判断が要る。括弧の中は、この文書が仮に置いたものである。

- source の値は Adapter の種類か、導入ごとの実体か（実体の id とし、Phase 1 では種類と同じ `github` にする。同じ種類の Source を2つ持つときは `github-2` のように分ける）
- Source の表を Phase 1 で作るか（作らない。4.4）
- 「共通の形でも読める」を、新しい API なしにテストと台本で示してよいか（よいとする。`GET /api/resources` などは REQ-23 の Phase で作る）
- GitHub の関連の種類を `closes`、`refs`、`mention` のままにするか、要件の例のような名前に寄せるか（そのままにする。7.1）
- 前のコミットを `void deploy` で出し直したとき、本番の D1 のマイグレーションの記録とファイルの食い違いで止まるか（確かめていない。8.4のとおり、コードだけを戻すコミットで出し直す）
- Core の書き込みを応答の前に同期で行う（5.4）。応答が D1 の1往復ぶん遅くなる。webhook の応答時間に決まりがあれば、`waitUntil` に回すかを決め直す

## 付録 A. 手元で流した写す SQL

10.3で流した文である。`<lo>`、`<hi>`、`<after>`、`<upto>` は台本が埋める。issue 3 はこれを `src/sources/github/backfill-sql.ts` に移し、map.ts の対応と同じ結果になることをテストで確かめる。

events から observation_events へ（id の範囲ごと）。

```sql
INSERT OR IGNORE INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload)
SELECT 'github',
  CASE
    WHEN e.kind IS NULL THEN 'github.' || e.event || coalesce('.' || e.action, '')
    WHEN e.event IN ('issues', 'pull_request') THEN 'github.' || e.kind || '.' || CASE
      WHEN e.action = 'opened' THEN 'created'
      WHEN e.event = 'pull_request' AND e.action = 'closed' AND e.state = 'merged' THEN 'merged'
      ELSE coalesce(e.action, 'unknown') END
    ELSE 'github.' || e.kind || '.' || CASE
      WHEN substr(e.event, 1, 6) = 'issue_' THEN substr(e.event, 7)
      WHEN substr(e.event, 1, 13) = 'pull_request_' THEN substr(e.event, 14)
      ELSE e.event END || coalesce('_' || e.action, '')
  END,
  e.delivery_id,
  CASE WHEN e.kind IS NOT NULL AND e.repo IS NOT NULL AND e.number IS NOT NULL THEN 'github:' || e.repo || '#' || e.number END,
  e.actor,
  coalesce(CAST(strftime('%s', e.item_updated_at) AS INTEGER) * 1000, e.received_at),
  e.received_at,
  NULL,
  CASE WHEN e.kind IS NOT NULL THEN json_object('title', e.title, 'state', e.state) END,
  NULL
FROM events e WHERE e.id BETWEEN <lo> AND <hi>;
```

items から resources へ（key の範囲ごと）。

```sql
INSERT INTO resources (id, source, type, external_id, title, url, state, data, created_at, updated_at, observed_at)
SELECT 'github:' || i.key, 'github', i.kind, i.key, i.title, i.url, i.state,
  json_object('repo', i.repo, 'number', i.number, 'author', i.author),
  CAST(strftime('%s', i.created_at) AS INTEGER) * 1000,
  CAST(strftime('%s', i.updated_at) AS INTEGER) * 1000,
  i.last_received_at
FROM items i WHERE i.key > '<after>' AND i.key <= '<upto>'
ON CONFLICT(id) DO UPDATE SET
  type = excluded.type, title = excluded.title, url = excluded.url,
  state = CASE WHEN resources.state = 'transferred' AND excluded.updated_at = resources.updated_at THEN resources.state ELSE excluded.state END,
  data = excluded.data, created_at = coalesce(excluded.created_at, resources.created_at),
  updated_at = excluded.updated_at, observed_at = excluded.observed_at
WHERE excluded.updated_at > resources.updated_at
  OR (excluded.updated_at = resources.updated_at
    AND (excluded.type, excluded.title, excluded.url, excluded.state, excluded.data, excluded.observed_at)
      IS NOT (resources.type, resources.title, resources.url, resources.state, resources.data, resources.observed_at));
```

links から resource_relations へ（2つの文）。

```sql
DELETE FROM resource_relations WHERE origin = 'github.body' AND NOT EXISTS (
  SELECT 1 FROM links l
  WHERE l.pr_repo = substr(resource_relations.from_id, 8, instr(resource_relations.from_id, '#') - 8)
    AND l.pr_number = CAST(substr(resource_relations.from_id, instr(resource_relations.from_id, '#') + 1) AS INTEGER)
    AND l.issue_repo = substr(resource_relations.to_id, 8, instr(resource_relations.to_id, '#') - 8)
    AND l.issue_number = CAST(substr(resource_relations.to_id, instr(resource_relations.to_id, '#') + 1) AS INTEGER)
    AND l.kind = resource_relations.type);

INSERT OR IGNORE INTO resource_relations (from_id, origin, to_id, type)
SELECT 'github:' || l.pr_repo || '#' || l.pr_number, 'github.body', 'github:' || l.issue_repo || '#' || l.issue_number, l.kind
FROM links l WHERE true;
```

- 8 は `github:` の長さに1を足した位置である。repo の名前に `#` は入らない
- 台本は文字列を SQL に埋めるとき、`'` を `''` にする（`scripts/lib/d1.ts` の `q`）
- links が多い導入先では、2つの文を pr_repo の範囲で分ける
