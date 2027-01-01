// 正本は events（受けた webhook を1件1行で追記し、行は消さない）。設定の githubPayloadRetentionDays を過ぎた行は payload だけを空にする。
// items は events から作る「いまの状態」の表で、受けるたびに上書きする。payload を空にした行からは、本文に由来する値を作り直せない。
// 時刻: received_at は Worker が受けた時刻（UTC の Unix ミリ秒）。updated_at、created_at、closed_at、merged_at は GitHub の issue・PR の値（ISO 8601、UTC、秒まで）。
// void/db から取ると @cloudflare/workers-types の `declare var process: any` が先に読まれ、scripts/ の process が any になって typecheck が落ちる
import { sql } from "drizzle-orm"
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "void/schema-d1"

export const events = sqliteTable(
  "events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    // X-GitHub-Delivery。再送で同じ値が来るので一意にして重複を積まない
    deliveryId: text("delivery_id").notNull().unique(),
    // X-GitHub-Event（issues、pull_request など）
    event: text("event").notNull(),
    action: text("action"),
    installationId: integer("installation_id"),
    // repository.owner か installation.account の login
    account: text("account"),
    repo: text("repo"),
    number: integer("number"),
    // issue か pr。issue・PR に結びつかないイベント（ping、installation）は null
    kind: text("kind"),
    title: text("title"),
    state: text("state"),
    actor: text("actor"),
    itemUpdatedAt: text("item_updated_at"),
    receivedAt: integer("received_at").notNull(),
    // 受けた本文そのもの。PAYLOAD_MAX_BYTES を超えた行と、保持の日数を過ぎた行は null で、payload_bytes だけが残る
    payload: text("payload"),
    payloadBytes: integer("payload_bytes").notNull(),
  },
  (t) => [index("events_item_idx").on(t.repo, t.number, t.receivedAt), index("events_received_idx").on(t.receivedAt)],
)

export const items = sqliteTable(
  "items",
  {
    // "<owner>/<repo>#<number>"
    key: text("key").primaryKey(),
    repo: text("repo").notNull(),
    number: integer("number").notNull(),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    // open、closed、merged、deleted
    state: text("state").notNull(),
    url: text("url"),
    author: text("author"),
    updatedAt: text("updated_at").notNull(),
    // 統計（/stats）に使う。payload から取れなかった行は null のまま
    createdAt: text("created_at"),
    // reopen されると null に戻る。merged の PR では merged_at と同じ時刻が入る
    closedAt: text("closed_at"),
    mergedAt: text("merged_at"),
    lastEvent: text("last_event").notNull(),
    lastAction: text("last_action"),
    lastReceivedAt: integer("last_received_at").notNull(),
  },
  (t) => [
    index("items_updated_idx").on(t.updatedAt),
    index("items_state_updated_idx").on(t.state, t.updatedAt),
    // /stats は「窓の中で作られた行」と「窓の中で閉じた行」を範囲で読む
    index("items_created_idx").on(t.createdAt),
    index("items_closed_idx").on(t.closedAt),
  ],
)

// 許可していないアカウントが App をインストールしたときの記録。中身は積まず、login と installation id だけ残す
export const foreignInstallations = sqliteTable("foreign_installations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  deliveryId: text("delivery_id").notNull().unique(),
  event: text("event").notNull(),
  action: text("action"),
  accountLogin: text("account_login"),
  installationId: integer("installation_id"),
  receivedAt: integer("received_at").notNull(),
})

// PR の本文が指す issue（src/server/links.ts の extractLinks で抜き出す）。PR の本文を持つ delivery を受けるたびに、
// その PR の行を全部消して入れ直す。本文の編集で参照が消えたら行も消える。PR の題と状態は持たず、読むときに items と join する。
// events から作り直せる（scripts/backfill-links.ts）。
export const links = sqliteTable(
  "links",
  {
    prRepo: text("pr_repo").notNull(),
    prNumber: integer("pr_number").notNull(),
    issueRepo: text("issue_repo").notNull(),
    issueNumber: integer("issue_number").notNull(),
    // closes、refs、mention。同じ issue を何度も書いた PR は強い方の1行（closes > refs > mention）
    kind: text("kind").notNull(),
    // この行を書いた delivery の PR の updated_at（GitHub の値、ISO 8601）
    prUpdatedAt: text("pr_updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.prRepo, t.prNumber, t.issueRepo, t.issueNumber] }), index("links_issue_idx").on(t.issueRepo, t.issueNumber)],
)

// items に無い issue・PR の中身（ラベル、assignee、本文）。/api/items が絞り込みと返す値に使う。
// items に列を足さず別の表にしたのは、既存の items の行を UPDATE せずに、backfill が INSERT だけで埋められるようにするため。
// webhook は items を書けた delivery で、payload に labels のキーがあるときに上書きする。
export const itemMeta = sqliteTable(
  "item_meta",
  {
    // items.key と同じ "<owner>/<repo>#<number>"
    key: text("key").primaryKey(),
    // ラベルの名前の JSON 配列（例 ["wait","docs"]）
    labels: text("labels").notNull(),
    // assignee の login の JSON 配列
    assignees: text("assignees").notNull(),
    // 本文。payload に本文が無ければ null
    body: text("body"),
    // この行を書いた元の GitHub の updated_at（ISO 8601）
    updatedAt: text("updated_at").notNull(),
  },
)

// action ラベルを付けた delivery ごとに、action（POST /api/runs）へ頼んだ結果を1行で残す。
// 呼ぶ前に pending で書き、試すたびに attempts と理由を書き進める。action が POST の時点で断ったとき issue にはコメントが付かないので、
// 理由はこの表と /item の画面で見る。PR は pull_request の webhook の head.ref が branch と同じときに結ぶ。
export const actionRequests = sqliteTable(
  "action_requests",
  {
    // X-GitHub-Delivery。action の Idempotency-Key にも使う
    deliveryId: text("delivery_id").primaryKey(),
    // items と同じ保存名（REPO_ALIASES の stored）。/item の画面がこの名前で引く
    repo: text("repo").notNull(),
    number: integer("number").notNull(),
    // action に送った名前（届いたままの repository.full_name）
    targetRepo: text("target_repo").notNull(),
    // ラベルを付けた人
    sender: text("sender"),
    // pending、accepted、active、rejected、limited、failed、unconfigured、skipped（src/server/action.ts の Outcome）
    outcome: text("outcome").notNull(),
    httpStatus: integer("http_status"),
    attempts: integer("attempts").notNull(),
    reason: text("reason"),
    runId: text("run_id"),
    // action の run の状態（queued、starting、running、done、failed、cancelled）。画面を開いたときに読み直す
    runState: text("run_state"),
    branch: text("branch"),
    threadUrl: text("thread_url"),
    prNumber: integer("pr_number"),
    prUrl: text("pr_url"),
    // Worker の時刻（UTC の Unix ミリ秒）
    requestedAt: integer("requested_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("action_requests_item_idx").on(t.repo, t.number, t.requestedAt), index("action_requests_branch_idx").on(t.repo, t.branch)],
)

// 以下は Source を問わない Core の表（docs/design/phase-1-core.md の4章）。
// 時刻はすべて UTC の Unix ミリ秒。Source ごとに ISO 8601 の書き方（秒まで、ミリ秒まで）が違っても、並べ替えと比較を正しくするため
export const resources = sqliteTable(
  "resources",
  {
    // "<source>:<external_id>"。関連の相手がまだ観測されていなくても指せるよう、受けた値から作る
    id: text("id").primaryKey(),
    source: text("source").notNull(),
    type: text("type").notNull(),
    externalId: text("external_id").notNull(),
    title: text("title"),
    url: text("url"),
    state: text("state"),
    // 共通の列に入らない値の JSON
    data: text("data").notNull(),
    createdAt: integer("created_at"),
    // Source の更新時刻。古い版で上書きしないための比較に使う
    updatedAt: integer("updated_at").notNull(),
    observedAt: integer("observed_at").notNull(),
  },
  (t) => [
    // 保持期間の削除に使う（docs/design/phase-4-sources.md の9.3）
    index("resources_source_observed_idx").on(t.source, t.observedAt),
    // source で絞らない一覧を、表を全部並べ直さずに読む（docs/design/phase-5-ai.md の8.3）
    index("resources_observed_idx").on(t.observedAt),
  ],
)

export const observationEvents = sqliteTable(
  "observation_events",
  {
    // 行を消した後に同じ id を使い直さないよう AUTOINCREMENT にする。過去の Event を読み直すときの読み進めの位置に使うため
    id: integer("id").primaryKey({ autoIncrement: true }),
    source: text("source").notNull(),
    type: text("type").notNull(),
    dedupKey: text("dedup_key").notNull(),
    resourceId: text("resource_id"),
    actor: text("actor"),
    occurredAt: integer("occurred_at").notNull(),
    receivedAt: integer("received_at").notNull(),
    before: text("before"),
    after: text("after"),
    // 本文を Core の外に持つ Source では null
    payload: text("payload"),
    // Phase 2 で足した列。前の版が書く行では null になり、null の深さは0と読む（docs/design/phase-2-hooks.md の8.1）
    causeExecutionId: text("cause_execution_id"),
    depth: integer("depth"),
  },
  (t) => [
    uniqueIndex("observation_events_dedup_idx").on(t.source, t.dedupKey),
    index("observation_events_resource_idx").on(t.resourceId, t.occurredAt),
    // Source ごとの最後に受けた時刻と、保持期間の削除に使う（docs/design/phase-4-sources.md の4.4と9.3）
    index("observation_events_source_received_idx").on(t.source, t.receivedAt),
    // 実行が書いた Event を引く（docs/design/phase-6-dashboard.md の11.2）。因果の無い Event は索引に入れない
    index("observation_events_cause_idx")
      .on(t.causeExecutionId)
      .where(sql`cause_execution_id IS NOT NULL`),
  ],
)

export const resourceRelations = sqliteTable(
  "resource_relations",
  {
    fromId: text("from_id").notNull(),
    // 関連を導いた元（"<Adapter の種類>.<名前>"）。主キーに入れ、ある元の入れ直しが別の元の関連を消さないようにする
    origin: text("origin").notNull(),
    toId: text("to_id").notNull(),
    type: text("type").notNull(),
  },
  (t) => [primaryKey({ columns: [t.fromId, t.origin, t.toId, t.type] }), index("resource_relations_to_idx").on(t.toId)],
)

// 以下は Hook の表（docs/design/phase-2-hooks.md の12章）。時刻はすべて UTC の Unix ミリ秒
export const hooks = sqliteTable("hooks", {
  // "h_" と英数字の乱数12文字
  id: text("id").primaryKey(),
  version: integer("version").notNull(),
  enabled: integer("enabled").notNull(),
  // 有効にした時点の observation_events の最大の id。これより後の Event だけが対象になる
  afterEventId: integer("after_event_id").notNull(),
  activeSince: integer("active_since").notNull(),
  nextRunAt: integer("next_run_at"),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  // 429 で止めている時刻
  pausedUntil: integer("paused_until"),
  // consecutive_failures か hourly_limit。人が止めたら null
  stoppedReason: text("stopped_reason"),
  stoppedAt: integer("stopped_at"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
})

// 定義は上書きせずに追記する。executions が発火したときの版を指すので、なぜ動いたかを後から読める
export const hookVersions = sqliteTable(
  "hook_versions",
  {
    hookId: text("hook_id").notNull(),
    version: integer("version").notNull(),
    definition: text("definition").notNull(),
    createdAt: integer("created_at").notNull(),
    createdBy: text("created_by"),
  },
  (t) => [primaryKey({ columns: [t.hookId, t.version] })],
)

export const executions = sqliteTable(
  "executions",
  {
    // "<hook_id>:<event_id>"。明示して動かした分は "<hook_id>:m<乱数>"。主キーは後から変えると表の作り直しになるので、2つの形を最初から決めておく
    id: text("id").primaryKey(),
    hookId: text("hook_id").notNull(),
    hookVersion: integer("hook_version").notNull(),
    eventId: integer("event_id").notNull(),
    depth: integer("depth").notNull(),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull(),
    maxAttempts: integer("max_attempts").notNull(),
    dueAt: integer("due_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    leaseUntil: integer("lease_until"),
    // 秘密の値は {{secret.<名前>}} の文字のまま残す
    request: text("request"),
    responseStatus: integer("response_status"),
    responseExcerpt: text("response_excerpt"),
    errorCode: text("error_code"),
    error: text("error"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    startedAt: integer("started_at"),
    finishedAt: integer("finished_at"),
    // 以下は Phase 3 で足した列（docs/design/phase-3-executions.md の12章）。前の版が書く行では null になる
    // pending、approved、rejected。承認が要らなければ null
    approval: text("approval"),
    // 相手の仕事の状態を次に読む時刻。追わないか、終われば null
    checkAt: integer("check_at"),
    runId: text("run_id"),
    runState: text("run_state"),
    runFinishedAt: integer("run_finished_at"),
    // JSON。形は src/core/hooks/types.ts の RunResult
    result: text("result"),
  },
  (t) => [
    // 終わった行を含まない部分索引。過去の実行が増えても、送る行を引く費用が変わらない。
    // 問い合わせの側は src/core/hooks/types.ts の ACTIVE で同じ式を書く。式が違うと SQLite がこの索引を使えないことがある
    index("executions_active_idx")
      .on(t.dueAt)
      .where(sql`status IN ('waiting', 'pending', 'sending')`),
    // Hook ごとの取り消しと、送信中の重なりの確認に使う。status が2列目に無いと、送れない pending が溜まった Hook で、
    // 1件を取る文の読む量が行の数の2乗で増えた（docs/design/phase-2-hooks.md の15.6）
    index("executions_hook_active_idx")
      .on(t.hookId, t.status, t.dueAt)
      .where(sql`status IN ('waiting', 'pending', 'sending')`),
    index("executions_started_idx").on(t.startedAt, t.hookId),
    index("executions_hook_idx").on(t.hookId, t.createdAt),
    // Event で作られた実行を引く（docs/design/phase-6-dashboard.md の11.2）
    index("executions_event_idx").on(t.eventId),
    // 読み終えた実行を含まない部分索引。問い合わせの側は src/core/hooks/types.ts の CHECKABLE で同じ式を書く
    index("executions_check_idx")
      .on(t.checkAt)
      .where(sql`check_at IS NOT NULL AND status IN ('sent', 'failed', 'expired')`),
  ],
)

// 人への介入の要求（docs/design/phase-3-executions.md の6章）。時刻はすべて UTC の Unix ミリ秒
export const interventions = sqliteTable(
  "interventions",
  {
    // "<実行の id>:<kind>"
    id: text("id").primaryKey(),
    executionId: text("execution_id").notNull(),
    // approval、review、question
    kind: text("kind").notNull(),
    // pending、resolved、expired、cancelled
    status: text("status").notNull(),
    question: text("question"),
    // approve、reject、answer、dismiss
    decision: text("decision"),
    text: text("text"),
    // 答えた人の Access のメール
    respondedBy: text("responded_by"),
    respondedAt: integer("responded_at"),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [
    // 問い合わせの側は src/core/interventions.ts の PENDING で同じ式を書く
    index("interventions_pending_idx")
      .on(t.expiresAt)
      .where(sql`status = 'pending'`),
  ],
)

// 位置を進めながらくり返す仕事。name は tick、dispatch、catchup:<source>、poll:<name>、judge
export const jobs = sqliteTable("jobs", {
  name: text("name").primaryKey(),
  // 中身は仕事ごとに決める文字列
  position: text("position"),
  nextAt: integer("next_at"),
  leaseUntil: integer("lease_until"),
  failures: integer("failures").notNull().default(0),
  lastError: text("last_error"),
  updatedAt: integer("updated_at").notNull(),
  // 以下は Poller と AI の判定が使う（docs/design/phase-4-sources.md の4.2、phase-5-ai.md の3.5）。auth か config。動いていれば null
  stoppedReason: text("stopped_reason"),
  stoppedAt: integer("stopped_at"),
  // 止まったときの設定と認証の値の指紋。いまの指紋と違えば戻す
  stoppedFingerprint: text("stopped_fingerprint"),
  lastSuccessAt: integer("last_success_at"),
})

// 使うたびに入れ替わる更新トークン。Worker は secret を書き換えられないので、ここに暗号文で置く（docs/design/phase-4-sources.md の5.4）
export const sourceCredentials = sqliteTable("source_credentials", {
  // "<Adapter の種類>:<設定の credential の名前>"
  name: text("name").primaryKey(),
  version: integer("version").notNull(),
  secretFingerprint: text("secret_fingerprint").notNull(),
  ciphertext: text("ciphertext").notNull(),
  iv: text("iv").notNull(),
  updatedAt: integer("updated_at").notNull(),
})

// AI の判定（docs/design/phase-5-ai.md の4章と11章）。1つの実行につき1行。時刻はすべて UTC の Unix ミリ秒
export const judgments = sqliteTable(
  "judgments",
  {
    executionId: text("execution_id").primaryKey(),
    hookId: text("hook_id").notNull(),
    hookVersion: integer("hook_version").notNull(),
    eventId: integer("event_id").notNull(),
    // queued、calling、done
    state: text("state").notNull(),
    // yes、no、refused、malformed、failed、unavailable、limited、withheld、cancelled。終わるまで null
    outcome: text("outcome"),
    // AI に送った値の JSON。作ってから30日で null にする
    input: text("input"),
    // 判定で true のときに送る要求。true になったら executions.request に写し、判定が終わったら null にする
    request: text("request"),
    // AI の理由。未信頼の本文から書かれた文で、作ってから30日で null にする
    reason: text("reason"),
    attempts: integer("attempts").notNull(),
    dueAt: integer("due_at").notNull(),
    leaseUntil: integer("lease_until"),
    error: text("error"),
    // 精算のときに ai_calls から写す。ai_calls の行は35日で消える
    model: text("model"),
    costNusd: integer("cost_nusd"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    finishedAt: integer("finished_at"),
  },
  (t) => [
    // 終わった判定を含まない部分索引。問い合わせの側は src/core/judgment.ts の OPEN_JUDGMENT で同じ式を書く。
    // state IN (...) の形の部分索引は、SQLite が使わなかった（docs/design/phase-5-ai.md の付録B の B-2）
    index("judgments_open_idx")
      .on(t.state, t.dueAt)
      .where(sql`finished_at IS NULL`),
    // 30日で input を消す文に使う。問い合わせの側は src/core/judgment.ts の KEPT_INPUT で同じ式を書く
    index("judgments_input_idx")
      .on(t.createdAt)
      .where(sql`input IS NOT NULL`),
  ],
)

// AI を呼んだ1回ごとの台帳。呼ぶ前に最悪の額で書き、応答の後に実額に直す（docs/design/phase-5-ai.md の5.3）
export const aiCalls = sqliteTable(
  "ai_calls",
  {
    id: text("id").primaryKey(),
    // POST /api/hooks/:id/test の呼び出しは null
    judgmentId: text("judgment_id"),
    hookId: text("hook_id").notNull(),
    at: integer("at").notNull(),
    // 予約した額か実額。単位は10億分の1ドル
    costNusd: integer("cost_nusd").notNull(),
    // calling、done
    state: text("state").notNull(),
    model: text("model"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    stopReason: text("stop_reason"),
    ms: integer("ms"),
    error: text("error"),
    finishedAt: integer("finished_at"),
  },
  (t) => [
    // 全体の回数と額を、表を読まずに索引だけで数える
    index("ai_calls_at_idx").on(t.at, t.costNusd),
    index("ai_calls_hook_idx").on(t.hookId, t.at),
  ],
)
