import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { resourceId } from "../../../src/core/ids"
import type { Executor, Observation } from "../../../src/core/types"
import { itemKey, summarize, transferTarget, type Summary } from "../../../src/server/github"
import { extractLinks, linkRules, prBodyOf } from "../../../src/server/links"
import { github } from "../../../src/sources/github/adapter"
import { backfillCore, relationSteps, type StepResult } from "../../../src/sources/github/backfill-sql"
import { GITHUB_SOURCE, toObservation } from "../../../src/sources/github/map"
import { migratedExecutor } from "../../helpers/sqlite"

const rules = linkRules({ REPO_ALIASES: "example/old-name=example/new-name", BARE_REF_REPOS: "example/repo" })

type Delivery = { id: string; event: string; payload: Record<string, any>; receivedAt: number }

// ---- 既存の受け口（routes/webhook/github.ts）が書く行 ----
// 値は受け口と同じ関数（summarize、transferTarget、prBodyOf、extractLinks）で作る。upsert と入れ直しの条件は writeItem と links の入れ直しを SQL に写した

function writeItem(db: Database, s: Summary, event: string, now: number): boolean {
  if (!s.repo || s.number === null || !s.kind || s.title === null || !s.state || !s.itemUpdatedAt) return false
  const written = db
    .query(
      `INSERT INTO items (key, repo, number, kind, title, state, url, author, updated_at, created_at, closed_at, merged_at, last_event, last_action, last_received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET kind = excluded.kind, title = excluded.title,
         state = CASE WHEN items.state = 'transferred' AND excluded.updated_at = items.updated_at THEN items.state ELSE excluded.state END,
         url = excluded.url, author = excluded.author, updated_at = excluded.updated_at, last_event = excluded.last_event,
         last_action = excluded.last_action, last_received_at = excluded.last_received_at, created_at = coalesce(excluded.created_at, items.created_at)
         ${s.closedAt !== undefined ? ", closed_at = excluded.closed_at" : ""}${s.mergedAt !== undefined ? ", merged_at = excluded.merged_at" : ""}
       WHERE excluded.updated_at >= items.updated_at
       RETURNING key`,
    )
    .all(
      itemKey(s.repo, s.number),
      s.repo,
      s.number,
      s.kind,
      s.title,
      s.state,
      s.url,
      s.author,
      s.itemUpdatedAt,
      s.createdAt,
      s.closedAt ?? null,
      s.mergedAt ?? null,
      event,
      s.action,
      now,
    )
  return written.length > 0
}

function writeOld(db: Database, d: Delivery): void {
  const s = summarize(d.event, d.payload, rules.names)
  const raw = JSON.stringify(d.payload)
  const inserted = db
    .query(
      `INSERT INTO events (delivery_id, event, action, installation_id, account, repo, number, kind, title, state, actor, item_updated_at, received_at, payload, payload_bytes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id`,
    )
    .all(d.id, d.event, s.action, s.installationId, s.account, s.repo, s.number, s.kind, s.title, s.state, s.actor, s.itemUpdatedAt, d.receivedAt, raw, raw.length)
  if (inserted.length === 0) return
  const written = writeItem(db, s, d.event, d.receivedAt)
  const body = s.kind === "pr" ? prBodyOf(d.event, d.payload) : undefined
  if (written && body !== undefined && s.repo && s.number !== null && s.itemUpdatedAt) {
    db.query("DELETE FROM links WHERE pr_repo = ? AND pr_number = ?").run(s.repo, s.number)
    for (const l of extractLinks(body, s.repo, rules)) {
      db.query("INSERT INTO links (pr_repo, pr_number, issue_repo, issue_number, kind, pr_updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(
        s.repo,
        s.number,
        l.issueRepo,
        l.issueNumber,
        l.kind,
        s.itemUpdatedAt,
      )
    }
  }
  const moved = transferTarget(d.event, d.payload, rules.names)
  if (moved) writeItem(db, moved.summary, d.event, d.receivedAt)
}

// ---- toObservation の下書きを、設計5.2の record の決まりで行にしたもの（#7 の Core を呼ばずに比べるため） ----

type EventRow = {
  source: string
  type: string
  dedup_key: string
  resource_id: string | null
  actor: string | null
  occurred_at: number
  received_at: number
  before: string | null
  after: string | null
  payload: string | null
}
type ResourceRow = {
  id: string
  source: string
  type: string
  external_id: string
  title: string | null
  url: string | null
  state: string | null
  data: string
  created_at: number | null
  updated_at: number
  observed_at: number
}
type RelationRow = { from_id: string; origin: string; to_id: string; type: string }

const json = (v: object | null) => (v === null ? null : JSON.stringify(v))

function expectedRows(deliveries: Delivery[]) {
  const events: EventRow[] = []
  const resources = new Map<string, ResourceRow>()
  const relations = new Map<string, RelationRow>()
  for (const d of deliveries) {
    const o: Observation = toObservation(d.id, d.event, d.payload, rules, d.receivedAt)
    for (const e of o.events) {
      events.push({
        source: GITHUB_SOURCE,
        type: e.type,
        dedup_key: e.dedupKey,
        resource_id: e.resourceExternalId === null ? null : resourceId(GITHUB_SOURCE, e.resourceExternalId),
        actor: e.actor,
        occurred_at: e.occurredAt,
        received_at: d.receivedAt,
        before: json(e.before),
        after: json(e.after),
        payload: e.payload,
      })
    }
    for (const r of o.resources) {
      const id = resourceId(GITHUB_SOURCE, r.externalId)
      const prev = resources.get(id)
      if (prev && r.updatedAt < prev.updated_at) continue
      const kept = prev && prev.updated_at === r.updatedAt && prev.state !== null && github.statesKeptOnTie?.includes(prev.state)
      resources.set(id, {
        id,
        source: GITHUB_SOURCE,
        type: r.type,
        external_id: r.externalId,
        title: r.title,
        url: r.url,
        state: kept ? prev.state : r.state,
        data: JSON.stringify(r.data),
        created_at: r.createdAt ?? prev?.created_at ?? null,
        updated_at: r.updatedAt,
        observed_at: d.receivedAt,
      })
      for (const set of r.relationSets ?? []) {
        for (const [k, rel] of relations) if (rel.from_id === id && rel.origin === set.origin) relations.delete(k)
        for (const rel of set.relations) relations.set(`${id} ${set.origin} ${rel.toId} ${rel.type}`, { from_id: id, origin: set.origin, to_id: rel.toId, type: rel.type })
      }
    }
  }
  return { events, resources: [...resources.values()].sort((a, b) => a.id.localeCompare(b.id)), relations: [...relations.values()].sort(byRelation) }
}

const byRelation = (a: RelationRow, b: RelationRow) => `${a.from_id} ${a.origin} ${a.to_id} ${a.type}`.localeCompare(`${b.from_id} ${b.origin} ${b.to_id} ${b.type}`)

// #7 の record の代わりに、新しい版が書いたはずの Core の行を入れる
function writeCore(db: Database, rows: ReturnType<typeof expectedRows>): void {
  for (const e of rows.events) {
    db.query(
      "INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(e.source, e.type, e.dedup_key, e.resource_id, e.actor, e.occurred_at, e.received_at, e.before, e.after, e.payload)
  }
  for (const r of rows.resources) {
    db.query("INSERT INTO resources (id, source, type, external_id, title, url, state, data, created_at, updated_at, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      r.id,
      r.source,
      r.type,
      r.external_id,
      r.title,
      r.url,
      r.state,
      r.data,
      r.created_at,
      r.updated_at,
      r.observed_at,
    )
  }
  for (const r of rows.relations) db.query("INSERT INTO resource_relations (from_id, origin, to_id, type) VALUES (?, ?, ?, ?)").run(r.from_id, r.origin, r.to_id, r.type)
}

const coreRows = (db: Database) => ({
  events: db.query("SELECT source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload FROM observation_events ORDER BY id").all() as EventRow[],
  resources: db.query("SELECT * FROM resources ORDER BY id").all() as ResourceRow[],
  relations: (db.query("SELECT * FROM resource_relations").all() as RelationRow[]).sort(byRelation),
})

const runOf = (exec: Executor) => async (sql: string) => (await exec.batch([{ sql, params: [] }]))[0]
const total = (results: StepResult[]) => results.reduce((a, r) => a + (r.changes ?? 0), 0)
const byStep = (results: StepResult[], prefix: string) => results.filter((r) => r.name.startsWith(prefix)).reduce((a, r) => a + (r.changes ?? 0), 0)
const sequence = (db: Database) => (db.query("SELECT seq FROM sqlite_sequence WHERE name = 'observation_events'").get() as { seq: number } | null)?.seq ?? 0

// 写す SQL は payload を読まないので before がいつも null になる（設計6.3）。下書きと違ってよい列はこれだけ
const BEFORE_ONLY_FROM_PAYLOAD = "before"
const withoutBefore = (rows: EventRow[]) => rows.map(({ [BEFORE_ONLY_FROM_PAYLOAD]: _, ...rest }) => rest)

// ---- payload ----

const T = (h: number, m = 0, s = 0) => `2026-12-01T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}Z`
const user = { login: "example" }
const installation = { id: 1, account: user }
const repository = (fullName = "example/repo") => ({ full_name: fullName, owner: user })
const clean = <V extends Record<string, unknown>>(o: V): V => JSON.parse(JSON.stringify(o))
const issue = (over: Record<string, unknown>) =>
  clean({
    number: 1,
    title: "最初の issue",
    state: "open",
    created_at: T(0),
    updated_at: T(1),
    closed_at: null,
    html_url: `https://github.com/example/repo/issues/${over.number ?? 1}`,
    user,
    labels: [],
    assignees: [],
    body: "",
    ...over,
  })
const pull = (over: Record<string, unknown>) =>
  clean({
    number: 3,
    title: "PR の題",
    state: "open",
    merged: false,
    merged_at: null,
    created_at: T(0),
    updated_at: T(1),
    closed_at: null,
    html_url: `https://github.com/example/repo/pull/${over.number ?? 3}`,
    user,
    labels: [],
    assignees: [],
    body: "",
    head: { ref: "feature" },
    ...over,
  })
const base = (fullName = "example/repo") => ({ installation, repository: repository(fullName), sender: user })
const RECEIVED0 = Date.UTC(2026, 11, 2)

const ODD_TITLE = `"引用" と \\ と改行\nと絵文字 😀`

const scenario: Omit<Delivery, "receivedAt">[] = [
  { id: "d-01", event: "issues", payload: { action: "opened", ...base(), issue: issue({}) } },
  { id: "d-02", event: "issues", payload: { action: "edited", ...base(), issue: issue({ title: ODD_TITLE, updated_at: T(2) }), changes: { title: { from: "最初の issue" } } } },
  { id: "d-03", event: "issues", payload: { action: "labeled", ...base(), issue: issue({ title: ODD_TITLE, updated_at: T(3), labels: [{ name: "wait" }] }) } },
  { id: "d-04", event: "issues", payload: { action: "closed", ...base(), issue: issue({ title: ODD_TITLE, state: "closed", closed_at: T(4), updated_at: T(4) }) } },
  { id: "d-05", event: "issues", payload: { action: "reopened", ...base(), issue: issue({ title: ODD_TITLE, updated_at: T(5) }) } },
  { id: "d-06", event: "issue_comment", payload: { action: "created", ...base(), issue: issue({ title: ODD_TITLE, updated_at: T(6) }), comment: { body: "c" } } },
  { id: "d-07", event: "issue_comment", payload: { action: "edited", ...base(), issue: issue({ title: ODD_TITLE, updated_at: T(6, 30) }), comment: { body: "c2" } } },
  { id: "d-08", event: "issue_comment", payload: { action: "deleted", ...base(), issue: issue({ title: ODD_TITLE, updated_at: T(6, 40) }), comment: { body: "c2" } } },
  // 遅れて届いた古い edited。Event は積むが、Resource は上書きしない
  { id: "d-09", event: "issues", payload: { action: "edited", ...base(), issue: issue({ title: "古い題", updated_at: T(1, 30) }), changes: { title: { from: "最初の issue" } } } },
  { id: "d-10", event: "issues", payload: { ...base(), issue: issue({ number: 2, title: "action の無い issue" }) } },

  { id: "d-11", event: "pull_request", payload: { action: "opened", ...base(), pull_request: pull({ body: "Closes #1\nRefs example/other#9\n#2" }) } },
  { id: "d-12", event: "pull_request", payload: { action: "edited", ...base(), pull_request: pull({ body: "Closes #1", updated_at: T(2) }), changes: { body: { from: "x" } } } },
  { id: "d-13", event: "pull_request", payload: { action: "synchronize", ...base(), pull_request: pull({ body: undefined, updated_at: T(3) }) } },
  {
    id: "d-14",
    event: "issue_comment",
    payload: {
      action: "created",
      ...base(),
      issue: issue({ number: 3, title: "PR の題", updated_at: T(4), html_url: "https://github.com/example/repo/pull/3", pull_request: { merged_at: null }, body: "Fixes #2\nCloses #1" }),
      comment: { body: "c" },
    },
  },
  { id: "d-15", event: "pull_request_review", payload: { action: "submitted", ...base(), pull_request: pull({ body: "Fixes #2\nCloses #1", updated_at: T(5) }), review: { state: "approved" } } },
  { id: "d-16", event: "pull_request_review_comment", payload: { action: "created", ...base(), pull_request: pull({ body: "Fixes #2\nCloses #1", updated_at: T(5, 30) }), comment: { body: "c" } } },
  { id: "d-17", event: "pull_request_review_thread", payload: { action: "resolved", ...base(), pull_request: pull({ body: "Fixes #2\nCloses #1", updated_at: T(5, 40) }) } },
  {
    id: "d-18",
    event: "pull_request",
    payload: { action: "closed", ...base(), pull_request: pull({ body: "Fixes #2\nCloses #1", state: "closed", merged: true, merged_at: T(6), closed_at: T(6), updated_at: T(6) }) },
  },
  // 遅れて届いた古い opened。関連を入れ直さない
  { id: "d-19", event: "pull_request", payload: { action: "reopened", ...base(), pull_request: pull({ body: "Closes #99", updated_at: T(2, 30) }) } },
  { id: "d-20", event: "pull_request", payload: { action: "opened", ...base(), pull_request: pull({ number: 4, body: null }) } },
  { id: "d-21", event: "pull_request", payload: { action: "closed", ...base(), pull_request: pull({ number: 4, body: null, state: "closed", closed_at: T(2), updated_at: T(2) }) } },
  { id: "d-22", event: "pull_request", payload: { action: "opened", ...base(), pull_request: pull({ number: 5, body: "参照の無い本文" }) } },
  { id: "d-23", event: "pull_request", payload: { ...base(), pull_request: pull({ number: 6, body: "Refs #1" }) } },

  // 改名した repo。新しい名前で届いても stored の名前にまとまる
  { id: "d-24", event: "issues", payload: { action: "opened", ...base("example/new-name"), issue: issue({ number: 7, html_url: "https://github.com/example/new-name/issues/7" }) } },
  {
    id: "d-25",
    event: "pull_request",
    payload: { action: "opened", ...base("example/new-name"), pull_request: pull({ number: 8, html_url: "https://github.com/example/new-name/pull/8", body: "Closes example/new-name#7" }) },
  },
  { id: "d-26", event: "issues", payload: { action: "edited", ...base("example/old-name"), issue: issue({ number: 7, title: "古い名前で届いた", updated_at: T(2) }), changes: { title: { from: "最初の issue" } } } },

  // transferred と、同じ時刻に遅れて届いた closed。移した元は transferred のまま
  {
    id: "d-27",
    event: "issues",
    payload: {
      action: "transferred",
      ...base(),
      issue: issue({ number: 10, title: "移す issue", updated_at: T(3) }),
      changes: { new_repository: repository("example/moved"), new_issue: issue({ number: 5, title: "移す issue", html_url: "https://github.com/example/moved/issues/5", updated_at: T(3, 0, 2) }) },
    },
  },
  { id: "d-28", event: "issues", payload: { action: "closed", ...base(), issue: issue({ number: 10, title: "移す issue", state: "closed", closed_at: T(3), updated_at: T(3) }) } },
  { id: "d-29", event: "issues", payload: { action: "opened", ...base("example/moved"), issue: issue({ number: 5, title: "移す issue", html_url: "https://github.com/example/moved/issues/5", updated_at: T(3, 0, 1) }) } },
  { id: "d-30", event: "issues", payload: { action: "deleted", ...base(), issue: issue({ number: 11, title: "消す issue", updated_at: T(4) }) } },

  // 秒未満と時差のある updated_at、created_at の無い issue
  { id: "d-31", event: "issues", payload: { action: "opened", ...base(), issue: issue({ number: 12, updated_at: "2026-12-01T01:00:00.789Z", created_at: undefined }) } },
  { id: "d-32", event: "issues", payload: { action: "edited", ...base(), issue: issue({ number: 12, updated_at: "2026-12-01T11:00:00+09:00", created_at: T(0) }) } },
  // updated_at の無い issue へのコメント。Event だけで、Resource は無い
  { id: "d-33", event: "issue_comment", payload: { action: "created", ...base(), issue: issue({ number: 13, updated_at: undefined }), comment: { body: "c" } } },

  { id: "d-34", event: "ping", payload: { zen: "Keep it logically awesome.", hook_id: 1 } },
  { id: "d-35", event: "installation", payload: { action: "created", installation, sender: user, repositories: [{ full_name: "example/repo" }] } },
  { id: "d-36", event: "installation_repositories", payload: { action: "added", installation, sender: user, repositories_added: [{ full_name: "example/moved" }] } },
  { id: "d-37", event: "star", payload: { action: "created", ...base() } },
  { id: "d-38", event: "push", payload: { ref: "refs/heads/main", ...base() } },
  { id: "d-39", event: "milestone", payload: { action: "edited", ...base(), milestone: { title: "v2" }, changes: { title: { from: "v1" } } } },
]

const deliveries: Delivery[] = scenario.map((d, i) => ({ ...d, receivedAt: RECEIVED0 + i * 1000 + 7 }))

// 戻している間に前の版だけが受けた webhook（設計10.5）。題の edited と、参照を消した PR の edited
const duringRollback: Delivery[] = [
  { id: "r-01", event: "issues", payload: { action: "edited", ...base(), issue: issue({ number: 2, title: "直した題", updated_at: T(9) }), changes: { title: { from: "action の無い issue" } } } },
  { id: "r-02", event: "pull_request", payload: { action: "edited", ...base(), pull_request: pull({ number: 6, body: "参照を消した", updated_at: T(9) }), changes: { body: { from: "Refs #1" } } } },
].map((d, i) => ({ ...d, receivedAt: RECEIVED0 + 100_000 + i }))

function oldTables(list: Delivery[]) {
  const { db, exec } = migratedExecutor()
  for (const d of list) writeOld(db, d)
  return { db, exec, run: runOf(exec) }
}

describe("payload の組", () => {
  test("6.1 の表の全部の行の type が入っている", () => {
    const types = new Set(expectedRows(deliveries).events.map((e) => e.type.replace(/^github\.(issue|pr)\./, "github.<kind>.")))
    for (const t of [
      "github.<kind>.created",
      "github.<kind>.edited",
      "github.<kind>.merged",
      "github.<kind>.closed",
      "github.<kind>.synchronize",
      "github.<kind>.comment_created",
      "github.<kind>.review_submitted",
      "github.<kind>.review_comment_created",
      "github.<kind>.review_thread_resolved",
      "github.<kind>.unknown",
      "github.ping",
      "github.installation.created",
      "github.installation_repositories.added",
      "github.star.created",
      "github.push",
    ]) {
      expect(types).toContain(t)
    }
  })
})

describe("写す SQL と toObservation の突き合わせ", () => {
  test("Event は before のほかの列が全部同じ。写した before はいつも null", async () => {
    const { db, run } = oldTables(deliveries)
    await backfillCore(run, { apply: true })
    const actual = coreRows(db).events
    const expected = expectedRows(deliveries).events
    expect(actual).toHaveLength(deliveries.length)
    expect(withoutBefore(actual)).toEqual(withoutBefore(expected))
    expect(actual.every((e) => e.before === null)).toBe(true)
    expect(expected.filter((e) => e.before !== null).map((e) => e.dedup_key)).toEqual(["d-02", "d-09", "d-26"])
  })

  test("Resource と関連は、下書きを record の決まりで重ねたものと同じ", async () => {
    const { db, run } = oldTables(deliveries)
    await backfillCore(run, { apply: true })
    const actual = coreRows(db)
    const expected = expectedRows(deliveries)
    expect(actual.resources).toEqual(expected.resources)
    expect(actual.relations).toEqual(expected.relations)
  })

  test("行の中身: 改名、transferred、遅れて届いた古い delivery、秒未満", async () => {
    const { db, run } = oldTables(deliveries)
    await backfillCore(run, { apply: true })
    const r = (id: string) => db.query("SELECT state, title, updated_at, created_at FROM resources WHERE id = ?").get(id)
    expect(r("github:example/old-name#7")).toMatchObject({ title: "古い名前で届いた" })
    expect(r("github:example/new-name#7")).toBeNull()
    expect(r("github:example/repo#10")).toMatchObject({ state: "transferred" })
    expect(r("github:example/moved#5")).toMatchObject({ state: "open", updated_at: Date.parse(T(3, 0, 2)) })
    expect(r("github:example/repo#1")).toMatchObject({ title: ODD_TITLE, updated_at: Date.parse(T(6, 40)) })
    expect(r("github:example/repo#12")).toMatchObject({ updated_at: Date.parse(T(2)), created_at: Date.parse(T(0)) })
    expect(r("github:example/repo#13")).toBeNull()
    const rel = db.query("SELECT from_id, to_id, type FROM resource_relations ORDER BY from_id, to_id").all()
    expect(rel).toEqual([
      { from_id: "github:example/old-name#8", to_id: "github:example/old-name#7", type: "closes" },
      { from_id: "github:example/repo#3", to_id: "github:example/repo#1", type: "closes" },
      { from_id: "github:example/repo#3", to_id: "github:example/repo#2", type: "closes" },
      { from_id: "github:example/repo#6", to_id: "github:example/repo#1", type: "refs" },
    ])
    const closed = db.query("SELECT type, after FROM observation_events WHERE dedup_key = 'd-28'").get()
    expect(closed).toEqual({ type: "github.issue.closed", after: JSON.stringify({ title: "移す issue", state: "closed" }) })
  })

  test("新しい版が書いた Core の行に写す台本を流しても、何も変わらない", async () => {
    const { db, run } = oldTables(deliveries)
    writeCore(db, expectedRows(deliveries))
    const before = coreRows(db)
    const results = await backfillCore(run, { apply: true })
    expect(total(results)).toBe(0)
    expect(coreRows(db)).toEqual(before)
  })
})

describe("写す台本", () => {
  test("2回目の changes は0で、AUTOINCREMENT の番号も進まない", async () => {
    const { db, run } = oldTables(deliveries)
    const first = await backfillCore(run, { apply: true })
    const seq = sequence(db)
    const second = await backfillCore(run, { apply: true })
    expect(total(first)).toBeGreaterThan(0)
    expect(total(second)).toBe(0)
    expect(seq).toBe(deliveries.length)
    expect(sequence(db)).toBe(seq)
  })

  test("--apply が無ければ数えるだけで、数えた件数は書いた件数と同じ", async () => {
    const { db, run } = oldTables(deliveries)
    const counted = await backfillCore(run, { apply: false })
    expect(counted.every((r) => r.changes === null)).toBe(true)
    expect(coreRows(db)).toEqual({ events: [], resources: [], relations: [] })
    const applied = await backfillCore(run, { apply: true })
    expect(applied.map((r) => r.changes)).toEqual(counted.map((r) => r.counted))
    expect(applied.map((r) => r.counted)).toEqual(counted.map((r) => r.counted))
  })

  test("範囲を細かく切っても、同じ行になる", async () => {
    const whole = oldTables(deliveries)
    await backfillCore(whole.run, { apply: true })
    const sliced = oldTables(deliveries)
    const results = await backfillCore(sliced.run, { apply: true, eventsPer: 4, itemsPer: 3 })
    expect(results.filter((r) => r.name.startsWith("events")).length).toBe(Math.ceil(deliveries.length / 4))
    expect(results.filter((r) => r.name.startsWith("resources")).length).toBeGreaterThan(3)
    expect(coreRows(sliced.db)).toEqual(coreRows(whole.db))
    expect(total(await backfillCore(sliced.run, { apply: true, eventsPer: 4, itemsPer: 3 }))).toBe(0)
  })

  test("戻している間に前の版が書いた分を埋める", async () => {
    const { db, run } = oldTables(deliveries)
    writeCore(db, expectedRows(deliveries))
    for (const d of duringRollback) writeOld(db, d)
    const results = await backfillCore(run, { apply: true })
    expect({ events: byStep(results, "events"), resources: byStep(results, "resources"), deleted: byStep(results, "relations delete"), inserted: byStep(results, "relations insert") }).toEqual({
      events: 2,
      resources: 2,
      deleted: 1,
      inserted: 0,
    })
    const expected = expectedRows([...deliveries, ...duringRollback])
    const actual = coreRows(db)
    expect(withoutBefore(actual.events)).toEqual(withoutBefore(expected.events))
    expect(actual.resources).toEqual(expected.resources)
    expect(actual.relations).toEqual(expected.relations)
    expect(total(await backfillCore(run, { apply: true }))).toBe(0)
  })

  test("関連を消す文は、github: の github.body の行だけを消す", async () => {
    const { db, exec, run } = oldTables(deliveries)
    const others: [string, string, string, string][] = [
      ["github-2:example/x#1", "github.body", "github-2:example/x#2", "closes"],
      ["github:example/repo#3", "manual", "test:thing-1", "refs"],
      ["test:thing-1", "test.body", "github:example/repo#1", "refs"],
      ["github:example/repo#5", "github.body", "github:example/repo#404", "refs"],
    ]
    for (const r of others) db.query("INSERT INTO resource_relations (from_id, origin, to_id, type) VALUES (?, ?, ?, ?)").run(...r)
    const [del] = relationSteps()
    const [result] = await exec.batch([{ sql: del.apply, params: [] }])
    expect(result.changes).toBe(1)
    const left = (db.query("SELECT from_id, origin, to_id, type FROM resource_relations").all() as RelationRow[]).map((r) => [r.from_id, r.origin, r.to_id, r.type])
    expect(left).toEqual(expect.arrayContaining(others.slice(0, 3)))
    expect(left).not.toContainEqual(others[3])
    await backfillCore(run, { apply: true })
    expect(db.query("SELECT count(*) AS n FROM resource_relations WHERE from_id NOT LIKE 'github:%' OR origin <> 'github.body'").get()).toEqual({ n: 3 })
  })

  test("同じ updated_at で Core が transferred なら、items が closed でも state を残し、何度流しても書き直さない", async () => {
    const { db, run } = oldTables([])
    const t = Date.parse(T(3))
    db.query(
      "INSERT INTO items (key, repo, number, kind, title, state, url, author, updated_at, created_at, last_event, last_received_at) VALUES ('example/repo#10', 'example/repo', 10, 'issue', '移す issue', 'closed', 'u', 'example', ?, ?, 'issues', 2)",
    ).run(T(3), T(0))
    const resource = (observedAt: number) =>
      db
        .query(
          "INSERT OR REPLACE INTO resources (id, source, type, external_id, title, url, state, data, created_at, updated_at, observed_at) VALUES ('github:example/repo#10', 'github', 'issue', 'example/repo#10', '移す issue', 'u', 'transferred', ?, ?, ?, ?)",
        )
        .run(JSON.stringify({ repo: "example/repo", number: 10, author: "example" }), Date.parse(T(0)), t, observedAt)
    resource(1)
    const first = await backfillCore(run, { apply: true })
    expect(byStep(first, "resources")).toBe(1)
    expect(db.query("SELECT state, observed_at FROM resources").get()).toEqual({ state: "transferred", observed_at: 2 })
    resource(2)
    expect(byStep(await backfillCore(run, { apply: true }), "resources")).toBe(0)
  })

  test("items に読めない updated_at があれば、1件も書かずに止める", async () => {
    const { db, run } = oldTables(deliveries.slice(0, 3))
    db.query("INSERT INTO items (key, repo, number, kind, title, state, updated_at, last_event, last_received_at) VALUES ('example/repo#900', 'example/repo', 900, 'issue', 't', 'open', 'yesterday', 'issues', 1)").run()
    await expect(backfillCore(run, { apply: true })).rejects.toThrow("updated_at を読めない行が 1 件")
    expect(coreRows(db)).toEqual({ events: [], resources: [], relations: [] })
  })
})
