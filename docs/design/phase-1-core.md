# Phase 1の設計: Resource、Event、Relation、Source Adapter

この文書は、[要件定義](../requirements.md)のPhase 1（Observation Coreの抽象化）の設計である。対象のissueは#2で、要件はREQ-01、REQ-03〜REQ-08のうちResource、Event、Relation、Source Adapterの共通化に当たる部分である。実装はこの文書の分け方（11章）で行う。

## 1. 範囲

Phase 1で作るもの。

- Coreの3つの表（resources、observation_events、resource_relations）と、そのマイグレーション
- Coreの型、書き込み、読み取り、Sourceを問わない受け口の関数（`src/core/`）
- GitHubのSource Adapter（`src/sources/github/`）。いまのwebhookの受け口は、既存の表を書いた後にCoreの表も書く
- 過去の行をCoreの表へ写す台本（`scripts/backfill-core.ts`）
- テスト用の2つ目のAdapterと、旧版と新版の応答を比べる台本

Phase 1で作らないもの。Hook、Polling、Cron、`POST /api/events`、外部への実行、AIの判定、新しい管理画面は作らない。`GET /api/resources`などの読み取りのAPIと、`routes/webhook/[source].ts`のようなSourceを問わない受け口のrouteも作らない（13章）。

完了条件は#2のとおりである。

- いまのGitHubのwebhook、画面、/api/items、/api/linksが、同じ入力に同じ結果を返す
- 新しい観測対象を、Coreのコードを変えずにAdapterを足すだけで扱えることを、テストで示す
- 異なる観測対象のResource同士を関連付けられる
- いまの版のデータが入ったD1に新しいマイグレーションを当て、既存の行が残り、共通の形でも読める

## 2. 動かせない条件

いまのコード、Void 1.14.0の文書と実装、Cloudflare D1の公式の文書から、次を前提にする。

- webhookの応答は、既存の`events`の行のidを返す（`{"ok":true,"stored":true,"id":N}`）。このidの出どころは`events`へのINSERTのまま残す
- 断るときの応答と順番も変えない。503（secretが無い）、413、401、400（headerが無い）、400（JSONでない）、202（許可していないアカウント）、200の重複の順に判定する
- `void deploy`は、マイグレーションを当ててから新しいWorkerを出す。Workerのreadinessが通らなければ前の版に戻すが、D1は戻さない。`void project rollback`もD1を戻さない。前の版のコードは、いつでも新しいD1の上で動く必要がある
- そのため、マイグレーションは表と索引を足すだけにする。既存の表の名前、列、NOT NULL、索引は変えない。Workerのvars、secret、binding（`DB`）の名前も変えない
- Phase 1の間、新版もevents、items、item_meta、links、foreign_installations、action_requestsをいまと同じ中身で書き続ける。前の版に戻したとき、前の版の画面とAPIがそのまま読めるようにするためである
- 本番のマイグレーションは、1つのファイルを1回のD1のbatchで流す（Voidの`d1-handler`の実装）。D1の1回の問い合わせの上限30秒はbatch全体にかかる
- D1の上限は、1文100KB、束縛のパラメータ100個、1行2MB、1回の問い合わせ30秒である。課金のrows writtenは、索引の行も1行と数える

## 3. 表の置き方の比較

### 3.1 比べた案

- 案(a): Coreの表を新しく足し、既存の表から写す。既存の表はGitHubのAdapterの表として残す
- 案(b): 既存のevents、items、linksに列（source、typeなど）を足し、共通の形を兼ねさせる
- 案(c): 既存の表の上にSQLiteのviewを作り、Coreはそれを読む。新しいSourceの行だけ新しい表に置く

### 3.2 比較

| 軸 | 案(a)新しい表 | 案(b)既存の表に列を足す |
| --- | --- | --- |
| 既存の行の移し方 | 要約の列からINSERTで写す。payloadは写さない | 足した列をUPDATEで埋める。行はpayloadごと書き直される |
| 移すときのrows written（見積もり、5万行） | 約18.5万行。events 5万行が1行3つ（表と索引2つ）、resources 1万行が2つ、関連5千行が3つ | 約6万行。events 5万行とitems 1万行のUPDATEが1行1つ |
| 移すときに書くバイト数（手元の測定、5万行） | WAL 20.7MB、DBは11.0MB増える | WAL 195.7MB、DBの大きさは変わらない |
| 1件のwebhookのrows written | いまより5〜6行増える（3.3） | 新しい列に索引を張らなければ増えない |
| 2つ目のSourceの行 | Coreの表にだけ入る。旧版の画面とAPIに出ない | itemsとeventsに入り、旧版の応答が変わる。手元ではeventsに1行入れただけで、22の応答のうち3つが変わった |
| 異なるSourceの間の関連 | resource_relationsのidで持てる | linksの4列がGitHubのrepoと番号でNOT NULLなので持てない。NOT NULLを外すと表の作り直しになる |
| 二重書きのずれ | 起きうる。台本を流し直せば既存の表に合わせて埋まる（8章） | 1行なので起きない |
| 戻し方 | 前の版は新しい表を読まないので、そのまま動く | 前の版はsourceの列で絞らないので、2つ目のSourceの行が画面に出る |
| コードの量 | Coreの書き込み、Adapter、写す台本が要る | 既存の問い合わせにsourceの絞り込みを足し、itemsのkeyの形も変える |

移すときのrows writtenは案(b)のほうが少ない。案(b)のUPDATEは1行を1行と数えるが、SQLiteはpayloadごと行を書き直すので、書くバイト数は案(a)の約10倍になる。

決め手は、前の版に戻したときの応答である。案(b)では、2つ目のSourceの行を既存の表に入れた時点で、旧版の応答が変わる。表ごとに分けて確かめた（10.4）。

- eventsだけに1行入れると、`/?state=all`と`/?state=open`の「最後に受けた時刻」と、`/stats`の件数が変わった
- itemsとeventsに1行ずつ入れると、上の3つに`/api/items?kind=all&state=all`が加わった
- linksは、GitHubのrepoと番号の4列がNOT NULLで、異なるSourceの間の関連を入れられない

新版のコードはsourceの列で絞れても、戻した旧版は絞らない。events、items、linksのどれも、案(b)では2章の条件を満たさない。

案(c)は、Eventのtypeを読むたびにSQLのCASEで作るので、typeでの絞り込みに索引が使えない。payloadを持つ大きいeventsを、毎回すべて読むことになる。対応の決まりがSQLとTypeScriptの2か所にでき、新しいSourceの行は別の表になるので、読む側はunionを書くことになる。これも採らない。

案(a)を採る。

### 3.3 1件のwebhookで増える書き込み

D1は索引の行もrows writtenに数える。案(a)で1件のdeliveryが増やす行を、手元のD1のbindingの`meta.rows_written`で1回測った（10.6）。

- observation_eventsのINSERT: 4行（表、索引2つ、AUTOINCREMENTのsqlite_sequence）
- resourcesのupsert: 新しい行なら2行、既にある行の更新なら1行
- resource_relationsの入れ直し: PRの本文を持つdeliveryだけ。足す1行が3行、消す1行が1行だった

PRの本文を持たないdeliveryでは、合わせて5〜6行である。`routes/stats.tsx`のコメントのとおりeventsが1日に数千件増える導入先では、1日に1万〜3万行、1か月に30万〜90万行ほど増える。Workers Paidで月の料金に含まれるrows writtenは5,000万行である。1日の件数は見積もりである。

## 4. 表の定義

### 4.1 resources

観測対象のいまの状態を1行で持つ（REQ-04、REQ-07）。

| 列 | 型 | 中身 |
| --- | --- | --- |
| id | text、主キー | `<source>:<external_id>`。例`github:example/repo#12` |
| source | text NOT NULL | 導入ごとのSourceの実体のid。いまは`github` |
| type | text NOT NULL | Sourceの中での種類。GitHubは`issue`か`pr` |
| external_id | text NOT NULL | Sourceの中で一意の名前。GitHubはitems.keyと同じ`<owner>/<repo>#<number>` |
| title | text | 題 |
| url | text | 元のサービスでのURL |
| state | text | GitHubはitems.stateと同じ値（open、closed、merged、deleted、transferred） |
| data | text NOT NULL | 共通の列に入らない値のJSON。GitHubは`{"repo":…,"number":…,"author":…}`をこのキーの順で書く |
| created_at | integer | Sourceが作った時刻（UTCのUnixミリ秒）。分からなければnull |
| updated_at | integer NOT NULL | Sourceの更新時刻（ミリ秒）。古い版で上書きしないための比較に使う |
| observed_at | integer NOT NULL | この行を最後に書いたWorkerの時刻（ミリ秒）。GitHubはitems.last_received_atと同じ値 |

- sourceは導入ごとの実体のidで、Adapterの種類とは別である。同じ種類のSourceを2つ持つときは、`github-2`のように別のidにする。sourceはidと主キーに入るので、後から変えない
- Eventのtypeと関連のoriginの頭は、Adapterの種類にする（6.1、4.3）。sourceの値は使わない
- idを`<source>:<external_id>`と決めて作るので、関連の相手がまだ観測されていなくてもidを指せる。いまのlinksも、itemsに無いissueを指せる
- typeをidに入れない。GitHubの本文の`Closes #12`からは、12がissueかPRか分からないためである。GitHubではissueとPRが同じ番号の空間を使う
- GitHubのexternal_idのrepoは、REPO_ALIASESのstoredの名前にする。itemsとlinksと同じ名前である
- 時刻はCoreの表ではすべて整数のミリ秒にする。SourceごとにISO 8601の書き方（秒まで、ミリ秒まで）が違っても、並べ替えと比較が正しくなる。読み取りの関数は、要件の型どおりISO 8601の文字列で返す
- 索引は主キーだけにする。Sourceや更新時刻で一覧にする読み取りはPhase 1に無い。後のPhaseで`CREATE INDEX`を足しても表は作り直さない

### 4.2 observation_events

観測した変化を1件1行で追記し、消さない（REQ-06、REQ-07、REQ-08）。Phase 4で、`sources`のSourceの行は保持期間で消すようにした。GitHubの本文を持つ`events`は、行を残して本文だけを空にできる（Phase 4の9章）。

| 列 | 型 | 中身 |
| --- | --- | --- |
| id | integer主キーAUTOINCREMENT | 追記の順の番号 |
| source | text NOT NULL | 導入ごとのSourceの実体のid（4.1） |
| type | text NOT NULL | `github.issue.created`の形（6.1）。頭はAdapterの種類で、sourceの値ではない |
| dedup_key | text NOT NULL | 重複を見分ける鍵。GitHubはX-GitHub-Delivery |
| resource_id | text | 結びつくResourceのid。無いEvent（pingなど）はnull |
| actor | text | 変化を起こした人 |
| occurred_at | integer NOT NULL | 変化が起きた時刻（ミリ秒） |
| received_at | integer NOT NULL | Workerが受けた時刻（ミリ秒） |
| before | text | 変化の前の値のJSON（6.3） |
| after | text | 変化の後の値のJSON（6.3） |
| payload | text | 受けた本文。Coreの外に本文を持つSourceではnull |

- 索引は`(source, dedup_key)`の一意の索引と、`(resource_id, occurred_at)`の2つにする。後者はResourceごとの履歴を、表を全部読まずに引くために使う
- idをAUTOINCREMENTにするのは、行を消した後に同じidが再び使われないようにするためである。Phase 2で過去のEventを読み直すとき（REQ-08）、idを読み進めの位置に使える
- GitHubのEventのpayloadはnullにする。本文は既存のevents.payloadにあり、deliveryのid（dedup_key）で引ける。大きい本文を2か所に持たないためである
- payloadの列は、REQ-06のpayloadを持つために置く。Phase 1ではテスト用の2つ目のAdapter（9.3）が使う。Coreの外に本文の置き場を持たないSourceは、ここに本文を書く
- 写した過去の行は、新版が出た後の行より大きいidを持つ。並べるときはoccurred_atかreceived_atを使う
- `ON CONFLICT DO NOTHING`と`INSERT OR IGNORE`は、入れなかった行の分もAUTOINCREMENTの番号を進める（bun:sqliteで両方を確かめた）。写すSQLは`NOT EXISTS`で既にある行を先に除き、番号を進めない。`ingest`が受けた重複は番号を1つ進めるが、idに抜けができるだけである

### 4.3 resource_relations

Resourceの間の関連を持つ（REQ-05）。

| 列 | 型 | 中身 |
| --- | --- | --- |
| from_id | text NOT NULL | 関連を言っている側のResourceのid（PRの本文ならPR） |
| origin | text NOT NULL | 関連をどこから導いたか。入れ直す範囲の鍵になる。`<Adapterの種類>.<名前>`の形にする。GitHubのPRの本文は`github.body`。どのSourceの関連かはfrom_idの頭で分かる |
| to_id | text NOT NULL | 指されている側のResourceのid |
| type | text NOT NULL | 関連の種類（7章） |

- 主キーは`(from_id, origin, to_id, type)`。from_idから引く読み取りと、`(from_id, origin)`で消す入れ直しの両方にこの索引を使う
- `(to_id)`の索引を張る。いまの`/api/links?issue=`と同じ向きの読み取りに使う
- originを主キーに入れるのは、REQ-02のManual（人やAIが明示的に登録する）や別のSourceが同じResourceから関連を足しても、PRの本文の入れ直しがそれを消さないようにするためである。後から主キーを変えると表の作り直しになるので、いま入れる

### 4.4 Source

Phase 1ではSourceの表を作らない。SourceはコードのAdapterとして登録し、各表のsourceの列は文字列で持つ。Phase 1のSourceには、実行時に変える設定が無い。GitHubの秘密の値は、いまどおりWorkerのsecret（`GITHUB_WEBHOOK_SECRET`）にある。REQ-01の登録や、Sourceごとの認証情報（12章の非機能要件）が要るPhaseで、`sources`の表を、主キーを既存のsourceの値（`github`）に合わせて足す。既存の行は書き換えない。

### 4.5 マイグレーション

`db/schema.ts`に3つの表を足して`bunx void db generate`を走らせると、CREATE TABLEとCREATE INDEXだけのSQLが1つできる。手元で作ったSQLを[10章](#10-手元で確かめた結果)の確認に使った。マイグレーションでは行を写さない。写すのは8章の台本である。

## 5. Source Adapterのインターフェース

### 5.1 型

`src/core/types.ts`に置く。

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
  // source の値。導入ごとの実体の id で、type の頭（Adapter の種類）とは別
  id: string
  statesKeptOnTie?: readonly string[]
  accept(request: IncomingRequest, env: Env): Promise<{ ok: true; value: Accepted } | { ok: false; rejection: Rejection }>
  normalize(accepted: Accepted, env: Env, receivedAt: number): Observation
}
```

- `SourceAdapter`には種類の名前の欄を置かない。CoreはtypeとoriginをAdapterから文字列で受け取るだけで、種類の名前を組み立てないためである
- Phase 1のGitHubのAdapterは実体が1つなので、`id`、自分のResourceを指すto_id、写すSQLのsourceを`github`に固定する。同じ種類の2つ目の実体を足すときは、GitHubのAdapterを実体のidを受け取る形にする。変わるのは`src/sources/github/`だけで、Coreと表は変わらない
- `accept`は受け口の認証（署名の確認）と本文の読み取りを行い、DBに触らない。断るときのstatusと本文をAdapterが決める。GitHubは2章の順と文言をそのまま返す
- `normalize`は受け取った1件をEventとResourceとRelationの下書きにし、DBに触らない。1件から複数のResourceを返してよい（GitHubのtransferredは移した元と移し先の2つ）
- 重複の鍵は`EventDraft.dedupKey`でAdapterが決める
- `statesKeptOnTie`は、同じupdatedAtの下書きが後から来ても上書きしないstateである。GitHubは`["transferred"]`にする。いまのitemsの決まりと同じで、移したissueの行が同じ時刻の別のdeliveryでopenに戻らないようにするためである

### 5.2 Coreの関数

| ファイル | 関数 | 中身 |
| --- | --- | --- |
| `src/core/ids.ts` | `resourceId(source, externalId)` | `<source>:<externalId>`を返す |
| `src/core/store.ts` | `planRecord(adapter, observation, receivedAt)` | 書き込みの文の列を作る純粋な関数。1件のdeliveryを1回のbatchにする |
| `src/core/store.ts` | `record(exec, adapter, observation, receivedAt)` | 上の文を流し、Eventごとの新規か重複か、Resourceごとの書いたか書かなかったかを返す |
| `src/core/store.ts` | `readResource`、`readEvents`、`readRelations` | 共通の形で読む。履歴は`(resource_id, occurred_at)`、関連は主キーと`(to_id)`の索引で引く。`readEvents`と`readRelations`は`limit`を受け取る。1から1000までの整数で、外れたら投げる。`readEvents`は新しい順に返し、payloadを返さない。`readRelations`は`{ outgoing, incoming }`を返す。outgoingは渡したidがfrom_idの関連、incomingはto_idの関連で、`limit`は片側ごとに数える。#2の完了条件「共通の形でも読める」をテストで示すために置く |
| `src/core/store.ts` | `assertD1Limits(statement)` | 束縛が100個、文が100KBを超える文を、流す前に投げる |
| `src/core/intake.ts` | `ingest(adapter, request, env, exec, receivedAt)` | `accept`、`normalize`、`record`を順に呼び、statusと本文を返す。REQ-03のとおり、Coreを変えずに足したAdapterがこれだけで受けられるようにする。Phase 1ではテスト用のAdapterが使う |
| `src/core/d1.ts` | `d1Executor(binding)` | D1のbindingの`batch`で`Executor`を作る |

`record`の1回のbatchの中身は次の順である。

1. Eventごとに`INSERT ... ON CONFLICT(source, dedup_key) DO NOTHING RETURNING id`
2. Resourceごとにupsert。`excluded.updated_at >= resources.updated_at`のときだけ書く。同じupdated_atで、いまのstateが`statesKeptOnTie`にあればstateを残す。created_atは`coalesce(excluded.created_at, resources.created_at)`にし、nullで消さない
3. `relationSets`の組ごとに、`(from_id, origin)`の行を消して入れ直す。消す文と足す文には「resourcesのいまのupdated_atがこの下書きのupdatedAtと等しい」という条件を付ける。古いdeliveryは2で書かれないので、関連も入れ直さない。足す文は1文24行まで（4列と条件の2つで束縛が100以内）。足す文は`ON CONFLICT DO NOTHING`で、同じ関連が組の中に2つあっても1行になる

D1のbatchは1つのtransactionとして流れる。2と3が同じbatchにあるので、新しい版の関連を古い版のdeliveryが後から上書きすることはない。いまのlinksにはこの順の決まりが無く、古いdeliveryの入れ直しが後から流れうる。このずれは8章の台本がlinksに合わせて直す。

### 5.3 CoreとGitHubのAdapterの線

`src/core/`にはSourceの名前を書かない。`src/core/`の中に`github`の文字列が無いことと、`src/core/`が`src/sources/`と`src/server/`をimportしないことを、テストで確かめる（#7）。

GitHubだけの決まりは、次の場所に残す。

| 決まり | 置き場 |
| --- | --- |
| secretの有無、本文の大きさ、X-Hub-Signature-256の確認、header、JSONの読み取り | `src/sources/github/adapter.ts`の`accept`。secretの有無とcontent-lengthは、`accept`が呼ぶ`acceptBeforeBody`が見る |
| ALLOWED_ACCOUNTSとforeign_installations | `routes/webhook/github.ts`（いまのまま） |
| 既存の表（events、items、item_meta、links）への書き込み | `routes/webhook/github.ts`（いまのまま） |
| REPO_ALIASESのstoredの名前 | `src/sources/github/map.ts`がexternal_idに使う |
| PRの本文からの参照の抜き出し（BARE_REF_REPOS、IGNORED_REF_PREFIXES） | `src/server/links.ts`の`extractLinks`を`map.ts`から呼ぶ |
| transferredの移し先の行と、同じ時刻でopenに戻さない決まり | `map.ts`が2つ目のResourceを返し、`statesKeptOnTie`で止める |
| closed_atとmerged_atの「キーが無ければ上書きしない」 | itemsにだけある。Phase 1のResourceはこの2つを持たない |
| action（PRを出す側のアプリ） | `routes/webhook/github.ts`と`src/server/action*.ts`（いまのまま） |
| 900KBを超える本文をnullにする決まり | 既存のeventsの書き込み（いまのまま）。Coreのpayloadはいつもnull |

`src/server/github.ts`、`links.ts`、`repos.ts`は動かさない。動かすと既存のrouteのimportがすべて変わるためである。`src/sources/github/`は`github.ts`と`links.ts`をimportして使う。`repos.ts`は`links.ts`を通して使う。

### 5.4 GitHubの受け口の流れ

`routes/webhook/github.ts`は次の順にする。

1. 本文を読む前に`acceptBeforeBody`を呼び、503（secretが無い）と、content-lengthが5MBを超える413を返す。受け口はAccessの外にあるので、大きい本文をWorkerのメモリに載せないためである
2. 本文を読んで`github.accept`に渡し、残りの断るものを断る。content-lengthの無い大きい本文は、ここで読んだ後のバイト数を見て413にする。1と2のstatusと本文はいまと同じで、`c.json`で返す
3. いまの処理をそのまま行う。許可していないアカウント、eventsのINSERTと重複、items、item_meta、links、transferred、action
4. 重複でなければ、3のactionの前に`record(d1Executor(env.DB), github, github.normalize(...), now)`を呼ぶ。`now`はeventsとitemsに書いたのと同じ値を渡す。失敗は`console.error`に残し、応答は変えない

`accept`も中で`acceptBeforeBody`を呼ぶので、`accept`だけを呼んでも断る順は同じである。

Coreの書き込みは応答の前に同期で行う。`waitUntil`に回すと、手元の開発サーバーにExecutionContextが無く、試験で順番が変わるためである。増える時間はD1のbatchの1往復である。

2つ目のAdapterは`ingest`を通す。`ingest`の応答は、受けたEventが1件でも新しければ`{"ok":true,"stored":true}`、全部が重複なら`{"ok":true,"stored":false,"reason":"duplicate"}`にする。Eventが1件も無ければ、reasonを付けずに`{"ok":true,"stored":false}`にする。

## 6. Event

### 6.1 typeの名前

`<Adapterの種類>.<Resourceのtype>.<動き>`の形にする。頭はsourceの値ではない。同じ種類のSourceを2つ持っても、typeは`github.issue.created`のまま変わらない。typeに掛けるHookを、Sourceを足すたびに書き直さないためである。

GitHubのEventのtypeは、既存のeventsの列（event、action、kind、state）だけから決まる。

| GitHubのevent | action | 条件 | type |
| --- | --- | --- | --- |
| issues | opened | | `github.issue.created` |
| issues | それ以外 | | `github.issue.<action>`（closed、reopened、edited、labeled、transferred、deletedなど） |
| pull_request | opened | | `github.pr.created` |
| pull_request | closed | stateがmerged | `github.pr.merged` |
| pull_request | closed | それ以外 | `github.pr.closed` |
| pull_request | それ以外 | | `github.pr.<action>`（edited、synchronize、reopened、labeledなど） |
| issue_comment | created、edited、deleted | issueへのコメント | `github.issue.comment_<action>` |
| issue_comment | 同上 | PRへのコメント | `github.pr.comment_<action>` |
| pull_request_review | submittedなど | | `github.pr.review_<action>` |
| pull_request_review_comment | createdなど | | `github.pr.review_comment_<action>` |
| 上に無いeventで、issueかPRに結びつくもの | | | `github.<kind>.<event から issue_ か pull_request_ を除いた名前>_<action>` |
| ping | なし | | `github.ping` |
| installation、installation_repositories | created、addedなど | | `github.<event>.<action>` |
| 上に無いeventで、issueかPRに結びつかないもの | | | `github.<event>`。actionがあれば`.<action>`を付ける |

- 表に無い組み合わせも、「上に無いevent」の2行のどちらかに必ず当たる
- issuesとpull_requestでactionが無いときは`unknown`を置く。ほかのeventでactionが無いときは、`_<action>`と`.<action>`を付けない
- mergedはactionではない。いまの`summarize`が出すstate（pull_request.mergedかmerged_atを見る）で決める
- 「issueかPRに結びつく」は、いまのevents.kindがnullでないことと同じである

### 6.2 重複の鍵と古いdelivery

- 重複の鍵はX-GitHub-Deliveryで、`(source, dedup_key)`の一意の索引で止める。GitHubの再送は同じdeliveryのidで来る
- 既存のeventsがすでに重複の判定をしているので、GitHubの受け口では重複のdeliveryのCoreへの書き込みは起きない。Coreの一意の索引は、写す台本と2つ目のAdapterのためにある
- GitHubのupdated_atが古いdeliveryも、Eventとしては積む（いまのeventsと同じ）。Resourceは上書きせず、関連も入れ直さない（5.2）
- occurred_atは、issueかPRに結びつくEventではGitHubのupdated_at、結びつかないEventではreceived_atにする。結びつくEventでも、updated_atが無いか読めなければreceived_atにする
- GitHubの時刻は秒未満を切り捨ててミリ秒にする。写すSQLの`strftime('%s', ...)`と同じ値にするためである

### 6.3 beforeとafter

- afterは、issueかPRに結びつくEventで`{"title": <題>, "state": <状態>}`にする。値はそのdeliveryが送ってきたもので、D1のいまの行ではない。古いdeliveryのafterは、その時点の値になる
- beforeは、issueかPRに結びつくEventで、GitHubが`changes.title.from`を文字列で送ってきたときだけ`{"title": <前の題>}`にし、それ以外はnullにする。結びつくEventに限るのは、milestoneのeditedなども`changes.title.from`を持つためである。前のstateはEventのtypeから分かるので入れない
- 本文、ラベル、assigneeはbeforeとafterに入れない。それぞれpayloadとitem_metaにある
- afterとbeforeをDBを読まずに決めるので、届く順が前後しても、写す台本で作っても、同じ値になる。ただし写した過去の行のbeforeはいつもnullである。写すときにpayloadを読まないためである

## 7. Relation

### 7.1 種類と向き

- 向きは、関連を言っているResourceから、指されているResourceへ向ける。PRの本文がissueを指すなら、fromがPR、toがissueである
- GitHubの種類は、いまのlinks.kindと同じ`closes`、`refs`、`mention`にする。名前を変えると、写すときと比べるときに対応表が要るためである。要件の例（generated、derived_from、resolved_byなど）は、それぞれのSourceが同じ形で使う
- originは`github.body`にする。同じ種類の2つ目の実体でも同じで、from_idの頭で分かれる

### 7.2 いまのlinksの決まりを保つ

| いまのlinksの決まり | 共通の形での置き場 |
| --- | --- |
| PRの本文を持つdeliveryを受けるたびに、そのPRの行を全部消して入れ直す | ResourceDraft.relationSetsにorigin `github.body`の組を渡すと、`(from_id, origin)`の行を入れ直す。本文に参照が無ければrelationsを`[]`にする |
| 本文のキーが無いpayloadでは触らない | relationSetsを渡さない |
| itemsを書かなかった古いdeliveryでは触らない | 5.2のupdated_atの条件 |
| 同じissueを何度も書いたPRは強い方の1行 | `extractLinks`がいまどおり1行にする |
| 指すissueがitemsに無くてもよい | to_idはidの文字列で、resourcesの行が無くてもよい |

### 7.3 異なるSourceの間の関連

to_idは`<source>:<external_id>`なので、別のSourceのResourceも指せる。テスト用のAdapterは、`test:thing-1`から`github:example/repo#1`への`refs`を書き、`readRelations`に`github:example/repo#1`を渡すと`incoming`にそれが出ることを確かめる（#7）。

別のSourceがGitHubのResourceを指すとき、idの作り方（storedのrepoの名前）を知っている必要がある。GitHubのURLからidを作る関数は、実際の2つ目のSourceを足すPhase 4でGitHubのAdapterに足す。

## 8. 移し方

### 8.1 順番

1. 新しい版を出す。`void deploy`がマイグレーション（表と索引を足すだけ）を当て、その後に新しいWorkerを出す。当ててから出るまでの間は前の版が動き、既存の表だけを書く
2. 新しい版が、既存の表とCoreの表の両方を書き始める
3. `bun scripts/backfill-core.ts --remote`で、Coreの表に無い分と古い分を数える。`--apply`を付けると写す。何度流してもよい
4. 前の版に戻したとき（8.4）と、Coreの書き込みが失敗した`console.error`を見たときも、3を流し直す

### 8.2 写し方

写す台本は既存の表を正とし、SQLの文でD1の中で写す。payloadは読まない。文の正は`src/sources/github/backfill-sql.ts`である。設計のときに手元で使った文と、いまの文との違いは付録Aにある。

台本は、写す文ごとに、同じ条件で数える文を先に流す。`--apply`が無ければ数える文だけを流す。

- eventsからobservation_eventsへ。idの範囲（1文5,000行）ごとに`INSERT OR IGNORE ... SELECT ... FROM events WHERE ... AND NOT EXISTS (...)`。台本を始めた時点の最大のidまでを写す。それより後の行は新しい版が書いている
- itemsからresourcesへ。keyの範囲（1文1,000行）ごとにupsert。条件は5.2の2と同じで、古い版では書かない。同じ版では、書いた後の値がいまの値と違う行だけを書く。stateは`transferred`を残した後の値、created_atはnullで消さない後の値で比べる
- linksからresource_relationsへ。from_idが`github:`で始まり、linksに無い`github.body`の行を消す文と、linksにあってまだ無い行を`NOT EXISTS`で選んで足す文の2つ。どちらも1文の中でlinksのいまの中身を読むので、途中でwebhookがlinksを書き換えても、最後はlinksと同じになる

1回目と2回目で結果は同じになり、2回目のchangesは0になる（10.3）。

関連を消す文をfrom_idの範囲で絞るのは、同じ種類の2つ目の実体が書いた`github.body`の行を消さないためである（10.7）。

SQLでの対応（type、id、after）は、`src/sources/github/map.ts`のTypeScriptの対応と同じでなければならない。同じpayloadを両方に通して比べるテストを置く（#8）。

### 8.3 途中で止まったとき

- itemsにupdated_atを読めない行が1件でもあれば、写す台本は1件も書かずに止まる。resourcesのupdated_atがNOT NULLで、その行を写す文が失敗するためである
- 写す台本はどの文で止まっても、既存の表には書かないので、既存の機能は動き続ける。流し直せば続きから埋まる
- Coreの書き込みが失敗しても、既存の表はもう書き終わっていて、応答も変わらない。欠けた行は8.1の3で埋まる
- Coreの表が欠けていても、Phase 1では画面もAPIもCoreの表を読まない

### 8.4 戻すとき

- `void project rollback`で前の版のWorkerに戻す。D1は戻さない。前の版はCoreの表を読まず、既存の表をいまどおり書くので、そのまま動く（10.5）
- 戻している間のwebhookは既存の表にだけ入る。再び新しい版を出した後に8.1の3を流すと、欠けたEvent、古いResource、linksと違う関連が埋まる（10.5）
- コードを前のコミットに戻して出し直すときは、`db/migrations/`の新しいファイルと`db/schema.ts`の3つの表を残し、コードだけを戻すコミットを作る。手元の`void dev`は、適用済みのマイグレーションのファイルが無いと警告を出す（10.5）。本番の`void deploy`は、D1の記録にあってファイルに無いマイグレーションを数えないので、同じ理由では止まらない（#10）。手元の警告は、`void deploy`とは別の関数が出す
- `void db restore`は、戻した時点より後の書き込みを捨てるので使わない

## 9. 確かめ方

### 9.1 D1の要らないテスト

`bun test`はWorkerもD1も無しで動く。Coreの書き込みを`planRecord`（文の列を作る純粋な関数）と`Executor`（流す部分）に分け、テストではbun:sqliteに`db/migrations/`のSQLを当てた`Executor`を使う（`test/helpers/sqlite.ts`）。D1と同じSQLiteの文がそのまま流れ、`assertD1Limits`で文の大きさと束縛の数も確かめる。手元のD1のSQLiteは3.54.1、bun:sqliteは3.54.0である。5.2のupsertと入れ直しの文は、bun:sqliteと、手元の開発サーバーの`env.DB.batch`の両方で通った（10.6）。

### 9.2 旧版と新版の応答を比べる

手順1〜4は、#6が`.claude/skills/verify-observation/scripts/replay-compare.sh`として作る。受け口を直す人（#9）と、比べる台本を書く人を分けるためである。

1. 比べる元の版を`git archive`で一時ディレクトリに出し、いまの版と別々の手元のD1で開発サーバーを2つ立てる。元の版は引数で渡し、既定はPhase 1の前のmain（f89be27）にする
2. 同じwebhookの列を、同じdeliveryのidで両方に送る。列には、改名したrepo、transferredと同じ時刻のclosed、遅れて届いた古いopened、merged、review、deleted、許可していないアカウント、重複、違う署名、署名なし、deliveryのheaderが無いもの、5MBを超える本文、JSONでない本文を入れる
3. 各webhookのstatus、content-type、本文と、画面とAPIのGETの応答を残す。D1の既存の表（events、items、item_meta、links、foreign_installations、action_requests）の中身も残す。受けた時刻のように必ず違う値は、画面とD1のどちらでも伏せる。伏せる場所は`replay-mask.ts`に名前で書く
4. 2つの結果をdiffし、1バイトでも違えばFAILにする

手順5と6は、#9がCoreの表との突き合わせとして`core-compare.sh`で足した。`replay-compare.sh`が残した新しい版のD1の写しを読み、webhookは送り直さない。

5. いまの版のD1で、resourcesとitems、resource_relationsとlinks、observation_eventsとeventsを突き合わせる。比べるのは、件数、EventとResourceの鍵と受けた時刻の組、関連の4列の組である。さらに、Coreの3つの表を空にした写しに写す台本と同じ文を流し、既存の表から写し直した行を、受け口が書いた行と比べる。この比較はEvent、Resource、関連の全部の列で行い、Eventの`id`と`before`だけを除く。`id`は書いた順で決まり、写した行の`before`はいつもnullのためである（6.3）
6. いまの版のD1で写す台本と同じ文を流し、数えた行とchangesがどちらも0になることを確かめる。写すSQLは既にあるEventを飛ばすので、この手順で中身の一致を確かめられるのはResourceと関連だけである。Eventの中身は、手順5と、同じpayloadを写すSQLと`toObservation`の両方に通す#8のテストで見る

`core-failure.sh`も#9で足した。`observation_events`を消すマイグレーションを足した版を作り、`replay-compare.sh`で元の版と比べる。Coreの書き込みが毎回失敗しても、webhookの応答、画面、API、既存の表が変わらないことを見る。

手元で使ったwebhookの列（10.1）とGETの一覧（10.4）を、`replay-compare.sh`の元にする。

### 9.3 Coreを変えずに2つ目のAdapterを足す

`test/fixtures/test-adapter.ts`に、`src/core/`だけをimportするAdapterを置く。`x-test-token`のheaderで認証し、JSONの本文からResourceとEventと関連を作る。テストでは次を確かめる。

- `ingest`で受けると、`test:thing-1`のResource、`test.thing.updated`のEvent、`github:example/repo#1`への関連が読める
- 同じ本文の再送は重複になり、古いupdatedAtの本文はResourceを上書きしない
- tokenが違えばAdapterの決めたstatusで断られ、何も書かれない
- このテストのために`src/core/`を変えていないことは、PRの差分で見る

## 10. 手元で確かめた結果

改名の前の版（4ba3cdb、以下「旧版」）の写しをrepoの外に作り、手元のD1で確かめた。改名（#3）は名前だけを変え、表と受け口の処理は同じである。どの測定も1回だけである。手元のD1は本番のD1より速く、本番の時間はこれより長い。証拠と使い捨ての台本は、本体のcheckoutの`artifacts/phase1-design/`に置き、repoには入れていない。

### 10.1 作り物のデータ

- 旧版の開発サーバーに、署名つきのwebhookを22件送った（9.2の列）
- そのうえで、手元のD1のSQLiteに直接、events 50,000行（payloadは1行2.9KBほど）、items 10,000行、item_meta 10,000行、links 4,950行を足した。DBは204MBになった
- 合わせてevents 50,016行、items 10,006行、item_meta 10,006行、links 4,951行

### 10.2 マイグレーション

- 4.5のSQLを`bunx void db migrate`で当てた。0.26秒で終わった
- 当てた後も、events、items、item_meta、linksの件数は当てる前と同じだった

### 10.3 写す台本

| 項目 | 1回目 | 2回目 |
| --- | --- | --- |
| 文の数 | 24 | 24 |
| 1文の最大の大きさ | 1,289バイト（束縛なし） | 同じ |
| SQLの時間の合計 | 705ミリ秒 | 147ミリ秒 |
| 1文の最大の時間 | 95ミリ秒（events 5,000行） | 16ミリ秒 |
| 台本の時間 | 12.3秒（`void db execute`の起動が1文あたり0.4秒ほど） | 9.9秒 |
| changes | 64,973（50,016 + 10,006 + 4,951） | 0 |

- 付録AのSQLで流した。写した後の件数は、observation_events 50,016、resources 10,006、resource_relations 4,951で、既存の表と同じだった。2回流した後もobservation_eventsのAUTOINCREMENTの番号は50,016のままだった
- DBは204.1MBから218.8MBになった
- 2回流した後のDBを共通の形で読むと、改名したrepoの行はstoredの名前（`github:example/old-name#3`）にまとまり、題は新しい名前で受けたeditedのものだった。transferredの元の行はtransferredのまま、移し先はopenだった。同じ時刻に届いたclosedのEventはafterがclosedで、Resourceはtransferredのままだった。PRの関連はlinksと同じ1行（closes）だった。mergedは`github.pr.merged`、reviewは`github.pr.review_submitted`、pingはresource_idがnullの`github.ping`になった

### 10.4 案(b)の確かめ

- 同じ204MBの写しで、案(a)のINSERTと案(b)のUPDATE（eventsに6列を足して埋める）を、bun:sqliteでWALの自動の書き出しを止めて流した。案(a)はWAL 20.7MB、399ミリ秒、DBは11.0MB増えた。案(b)はWAL 195.7MB、515ミリ秒で、eventsをpayloadごとほぼ全部書き直した
- 案(b)の形で、eventsにsourceの列を足し、2つ目のSourceの行を1行だけ入れた。旧版のコードで22のGETを時刻を伏せずに取り、元のD1の応答と比べた。`/?state=all`と`/?state=open`の「最後に受けた時刻」と、`/stats`の件数の3つが変わった
- itemsとeventsに1行ずつ入れたときは、上の3つに`/api/items?kind=all&state=all`が加わり、4つが変わった

### 10.5 戻すとき

- 写した後のD1の上で、旧版のコード（新しいマイグレーションのファイルが無い）を動かし、22のGETを取った。マイグレーションを当てる前のD1で取った応答と、JSTの時刻を伏せて比べると、1バイトも違わなかった
- このとき`void dev`は「適用済みのマイグレーションのファイルが手元に無い」というMigration errorをログに出したが、応答は返した
- 戻した版にwebhookを2件送り（issueの題のedited、PRの本文から参照を消したedited）、写す台本を流し直した。changesは5で、Eventが2件増え、Resourceが2件新しい版になり、linksから消えた関連が1行消えた

### 10.6 テストの継ぎ目

bun:sqliteに`db/migrations/`の7つのSQLを当て、5.2のupsertと関連の入れ直しを1つのtransactionで流した。新しい版（updated_at 2）の後に古い版（updated_at 1）を流しても、関連は新しい版のまま残った。transferredの後に同じupdated_atのclosedを流しても、stateはtransferredのまま残った。

同じ文を、手元の開発サーバーに足した使い捨てのrouteから`env.DB.batch`で流した。結果はbun:sqliteと同じで、古い版ではResourceも関連も書かれなかった。空の組を渡すと関連は全部外れた。このとき`meta.rows_written`は、EventのINSERTが4、Resourceの新しい行が2、更新が1、関連を足す1行が3、消す1行が1だった。

### 10.7 同じ種類の2つ目の実体

10.3の後のDBの写しに、`github-2:example/x#1`から`github-2:example/x#2`への`github.body`の関連を1行足し、bun:sqliteで関連を消す文を流した。from_idで絞らない文は、この1行を消した。付録Aの絞った文は何も消さず、主キーの索引を`from_id>? AND from_id<?`の範囲で使った。

## 11. 実装の分け方

#2を5つのissueに分けた。#5（骨組み）と#6（比べる台本）を同時に始める。#5がマージされたら、#7、#8、#9を同時に始める。マージは#7と#8が先で、#9が最後である。#6は#9より先にマージする。

同じファイルを2つのissueが触らない。#5が関数の形だけを置いたファイルは、下の表でそのファイルを持つissueが、#5のマージの後に中身で置き換える。`.claude/skills/verify-observation/`は#6と#9が触る。#9は#6のマージの後に、Coreの表との突き合わせを別のファイルで足すだけで、比べる手順は変えない。型を変える必要が出たら、変える人がその変更だけのPRを先に出す。

下の表は始める前に決めた分け方である。実際には、#7が`db/schema.ts`のコメント1行を、#8がこの文書の8.4と13章を、表のほかに直した。#9が足した台本は`core-compare.sh`と`core-failure.sh`である。

#5が置く関数の形は、5.1の型と5.2の表に加えて次の2つである。

- `src/sources/github/map.ts`: `eventType(event, action, kind, state): string`と、`toObservation(deliveryId, event, payload, rules, receivedAt): Observation`
- `src/sources/github/adapter.ts`: `github: SourceAdapter<GithubEnv, GithubAccepted>`。`normalize`は`toObservation`を呼ぶだけにする

| | 骨組み（#5） | 比べる台本（#6） | Core（#7） | GitHubの対応と写す台本（#8） | GitHubの受け口（#9） |
| --- | --- | --- | --- | --- | --- |
| 触るファイル | `db/schema.ts`、`db/migrations/`（生成したファイルとmeta）、`src/core/types.ts`、`src/core/ids.ts`、`src/core/store.ts`・`intake.ts`・`d1.ts`（関数の形だけで中身はthrow）、`src/sources/github/map.ts`・`adapter.ts`（同じ）、`test/helpers/sqlite.ts`、`test/core/schema.test.ts`、`AGENTS.md` | `.claude/skills/verify-observation/`（`replay-compare.sh`、webhookの列、SKILL.md） | `src/core/store.ts`、`src/core/intake.ts`、`src/core/d1.ts`、`test/core/*.test.ts`（schema.test.tsを除く）、`test/fixtures/test-adapter.ts` | `src/sources/github/map.ts`、`src/sources/github/backfill-sql.ts`、`scripts/backfill-core.ts`、`test/sources/github/map.test.ts`、`test/sources/github/backfill.test.ts`、`README.md`、`README.ja.md` | `src/sources/github/adapter.ts`、`routes/webhook/github.ts`、`test/sources/github/adapter.test.ts`、`.claude/skills/verify-observation/`（Coreの表との突き合わせの台本を足すだけ） |
| 完了条件 | マイグレーションがCREATEだけで、`void db generate`を流し直しても差分が出ない。`test/helpers/sqlite.ts`で全部のマイグレーションが当たる。typecheck、test、buildが通る | 9.2の手順1〜4。元の版を引数で渡せ、既定はf89be27。同じ版どうしでPASSになる。webhookの応答、API、画面、D1の既存の表の4つで、1か所変えた版とはFAILになり、違う場所が分かる | 5.2の関数がそろう。9.1と9.3のテストが通る。`src/core/`にgithubの文字列が無く、`src/sources/`と`src/server/`をimportしないことをテストで見る。2つ目のAdapterのResourceから、別のSourceのResourceへの関連を読める | 6.1の表の全部の行をmap.test.tsで確かめる。同じpayloadを写すSQLと`toObservation`の両方に通し、Event、Resource、関連が一致する。写す台本の2回目のchangesが0になる。戻している間の書き込みを埋めるテストがある。READMEの英日に写す手順を書く | 2章の断る順、status、本文が変わらないことをadapter.test.tsで確かめる。9.2の台本でf89be27と比べてPASSになる。9.2の手順5と6が通る。Coreへの書き込みを失敗させても、webhookの応答と既存の表が変わらない |
| 依存 | なし | なし | #5 | #5 | #5と#6。9.2の手順5と6には#7と#8が要る |
| マージの順 | 1番目 | #9より前 | #5の後 | #5の後 | 最後 |

- #9は#5のブランチから始め、`accept`とテストを先に書く。#7と#8がマージされたら取り込み、`record`を呼ぶ行を足して9.2の台本を流す
- 写す台本の手順（8.1）は#8がREADMEに書く。導入先が新しい版に移るときに流すためである
- AGENTS.mdには、Coreは`src/core/`、Sourceごとの処理は`src/sources/<id>/`に置き、CoreにSourceの名前を書かないという決まりを足す（#5）
- 前の版を出し直せるかは#10で確かめ、8.4とREADMEの戻し方を結果に合わせる
- どのissueもD1を読み書きするので、PR本文のcloudflare-do-safetyの欄に、全件の読み取りと上限の無いループが無いことを書く。写す台本はitemsのkeyを全部読むが、手で流す1回きりの台本で、Workerの中では流さない

## 12. 後のPhaseで表を作り直さずに済むか

| Phase | 要る変更 | 表の作り直し |
| --- | --- | --- |
| 2 Hook | hooksとexecutionsの表を足す。typeで読む索引`(type, id)`を足す。因果のidと連鎖の深さ（REQ-22）はobservation_eventsにNULL可の列で足す。Polling、Cron、`POST /api/events`は、それぞれのAdapterが`record`を呼ぶ。Sourceごとの設定と認証情報は`sources`の表に置く | 要らない（表と索引とNULL可の列を足すだけ） |
| 2 Hookの発火 | 発火を`record`の戻り値から行えば、表を読み回さずに済む。ただし写す台本がwebhookより先にCoreのEventを書くと、`record`はそのEventを重複と返し、その1件でHookが動かない。どう扱うかはHookを作るときに決める。写した過去の行は`record`を通らないので、Hookは動かない | 要らない |
| 3 Execution | actionをSourceにし、runをResource、結果をEvent、runからPRへの関連をresource_relationsに置く（REQ-20） | 要らない |
| 4外部サービス | Adapterを足す。`routes/webhook/[source].ts`と、Accessを通さない受け口の一覧（いまは`middleware/01.access.ts`が`/webhook/github`だけを通す）が要る。導入先のAccessの設定にも同じ道を足す必要がある | 要らない |
| 5 AI | resourcesとobservation_eventsを読む。ResourceのdataにSourceごとの値を足す | 要らない |
| 6 Dashboard | 読み取りのAPI（REQ-23）を足し、一覧に要る索引を足す。Eventを1件返すとき、payloadがnullのGitHubの行は、既存のevents.payloadをdedup_keyで引いて返す | 要らない |
| 非機能要件の権限、データ管理 | resourcesとobservation_eventsはsourceの列を持ち、resource_relationsはfrom_idの頭（`<source>:`）で関連を言っているSourceが分かるので、Sourceごとに絞れる。保持期間で消すときはreceived_atの索引を足す | 要らない |

Phase 1の表に、作り直しが要る形（後から変える主キー、外すNOT NULL）は無い。resource_relationsの主キーにoriginを入れたのは、このためである（4.3）。

## 13. 決めたこと

設計で決めきれていなかった点を、#2で次のように決めた。

- sourceの値は導入ごとの実体のidにする。いまは`github`である。idと主キーに入るので、後から変えない（4.1）
- Eventのtypeの頭はAdapterの種類にし、sourceの値とは別にする。同じ種類のSourceを2つ持っても、typeは`github.issue.created`のまま変わらない。typeに掛けるHookを、Sourceを足すたびに書き直さないためである（6.1）
- Sourceの表はPhase 1では作らない。実行時に変える設定がまだ無いためである（4.4）
- 「共通の形でも読める」は、新しいAPIを足さずにテストで示す。読み取りのAPIは後のPhaseで作る
- GitHubの関連の種類は`closes`、`refs`、`mention`のままにする。既存の表と比べるときに対応表が要らないためである（7.1）
- Coreの書き込みは応答の前に同期で行う。増えるのはD1の1往復で、順番が決まるためである。失敗しても応答は変えない（5.4）
- 前の版を出し直しても`void deploy`は止まらないことを、#10で確かめた（8.4）

Hookへの申し送りは12章の表の「2 Hookの発火」にある。

Phase 2で決めること: Resourceに結びつかないEvent（ping、installationなど）は`observation_events`に入るが、読む関数が無い。HookをこのEventに掛けるなら、読む関数が要る。

## 付録A.手元で流した写すSQL

10.3で流した、設計のときの文である。いまの正は`src/sources/github/backfill-sql.ts`で、map.tsの対応と同じ結果になることを`test/sources/github/backfill.test.ts`で確かめている。`<lo>`、`<hi>`、`<after>`、`<upto>`は台本が埋める。

いまの文は、次の点が下の文と違う。eventsの文と、関連を消す文は同じである。

- resourcesのupsertは、書いた後の値で比べる。stateは`transferred`を残した後の値、created_atは`coalesce`した後の値である。下の文は`excluded.state`をそのまま比べるので、Coreがtransferred、itemsがclosedで時刻が同じ行を、流すたびに書き直す。created_atの違いは見ない
- resourcesの最後の範囲には、`i.key <= '<upto>'`を付けない
- 関連を足す文は、`WHERE true`の代わりに`NOT EXISTS`で既にある行を除く。数える文と条件をそろえるためで、入る行は変わらない

eventsからobservation_eventsへ（idの範囲ごと）。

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
FROM events e WHERE e.id BETWEEN <lo> AND <hi>
  AND NOT EXISTS (SELECT 1 FROM observation_events o WHERE o.source = 'github' AND o.dedup_key = e.delivery_id);
```

itemsからresourcesへ（keyの範囲ごと）。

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

linksからresource_relationsへ（2つの文）。

```sql
DELETE FROM resource_relations
WHERE from_id >= 'github:' AND from_id < 'github;' AND origin = 'github.body' AND NOT EXISTS (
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

- 8は`github:`の長さに1を足した位置である。repoの名前に`#`は入らない
- `from_id >= 'github:' AND from_id < 'github;'`は、from_idが`github:`で始まる行だけを主キーの範囲で引く。`;`は`:`の次の文字である。10.3はこの絞り込みを足す前の文で測った
- 文字列をSQLに埋めるとき、`'`を`''`にする（`backfill-sql.ts`の`lit`）
- 関連の2つの文は、範囲で分けずに1回ずつ流す。linksが多い導入先で30秒の上限に当たるかは測っていない
