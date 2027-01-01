// 既存の表（events、items、links）を正として、Core の表へ D1 の中で写す SQL（設計8.2、付録A）。
// 対応は map.ts の toObservation と同じでなければならない。test/sources/github/backfill.test.ts が同じ payload を両方に通して比べる
import { BODY_ORIGIN, GITHUB_SOURCE } from "./map"

export const EVENTS_PER_STATEMENT = 5000
export const ITEMS_PER_STATEMENT = 1000

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`
const SOURCE = lit(GITHUB_SOURCE)
const PREFIX = `${GITHUB_SOURCE}:`
// from_id が "github:" で始まる行を、主キーの索引の範囲で引く。";" は ":" の次の文字。同じ種類の2つ目の実体（github-2: など）の行に触らない
const FROM_GITHUB = `from_id >= ${lit(PREFIX)} AND from_id < ${lit(`${GITHUB_SOURCE};`)}`
const FIRST = PREFIX.length + 1

const EVENT_TYPE = `CASE
    WHEN e.kind IS NULL THEN 'github.' || e.event || coalesce('.' || e.action, '')
    WHEN e.event IN ('issues', 'pull_request') THEN 'github.' || e.kind || '.' || CASE
      WHEN e.action = 'opened' THEN 'created'
      WHEN e.event = 'pull_request' AND e.action = 'closed' AND e.state = 'merged' THEN 'merged'
      ELSE coalesce(e.action, 'unknown') END
    ELSE 'github.' || e.kind || '.' || CASE
      WHEN substr(e.event, 1, 6) = 'issue_' THEN substr(e.event, 7)
      WHEN substr(e.event, 1, 13) = 'pull_request_' THEN substr(e.event, 14)
      ELSE e.event END || coalesce('_' || e.action, '')
  END`

const ms = (column: string) => `CAST(strftime('%s', ${column}) AS INTEGER) * 1000`

export type Step = { name: string; count: string; apply: string }

function intOf(n: number): number {
  if (!Number.isSafeInteger(n)) throw new Error(`整数でない: ${n}`)
  return n
}

export function eventsStep(lo: number, hi: number): Step {
  const rows = `FROM events e WHERE e.id BETWEEN ${intOf(lo)} AND ${intOf(hi)}
  AND NOT EXISTS (SELECT 1 FROM observation_events o WHERE o.source = ${SOURCE} AND o.dedup_key = e.delivery_id)`
  return {
    name: `events ${lo}-${hi}`,
    count: `SELECT count(*) AS n ${rows}`,
    apply: `INSERT OR IGNORE INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload)
SELECT ${SOURCE}, ${EVENT_TYPE},
  e.delivery_id,
  CASE WHEN e.kind IS NOT NULL AND e.repo IS NOT NULL AND e.number IS NOT NULL THEN ${lit(PREFIX)} || e.repo || '#' || e.number END,
  e.actor,
  coalesce(${ms("e.item_updated_at")}, e.received_at),
  e.received_at,
  NULL,
  CASE WHEN e.kind IS NOT NULL THEN json_object('title', e.title, 'state', e.state) END,
  NULL
${rows}`,
  }
}

// 同じ updated_at で transferred の行は state を残す。items と GitHub の Adapter の statesKeptOnTie と同じ決まり
const keptState = (next: string, prev: string) => `CASE WHEN ${prev}.state = 'transferred' AND ${next}.updated_at = ${prev}.updated_at THEN ${prev}.state ELSE ${next}.state END`

// 書いたら値が変わる行だけを書く。付録Aは state を書く前の値で比べていたので、同じ時刻の transferred の行を毎回書き直しうる。付録Aは created_at を比べていない
const changes = (next: string, prev: string) => `${next}.updated_at > ${prev}.updated_at
  OR (${next}.updated_at = ${prev}.updated_at
    AND (${next}.type, ${next}.title, ${next}.url, ${keptState(next, prev)}, ${next}.data, coalesce(${next}.created_at, ${prev}.created_at), ${next}.observed_at)
      IS NOT (${prev}.type, ${prev}.title, ${prev}.url, ${prev}.state, ${prev}.data, ${prev}.created_at, ${prev}.observed_at))`

export function resourcesStep(after: string, upto: string | null): Step {
  const select = `SELECT ${lit(PREFIX)} || i.key AS id, ${SOURCE} AS source, i.kind AS type, i.key AS external_id, i.title AS title, i.url AS url, i.state AS state,
  json_object('repo', i.repo, 'number', i.number, 'author', i.author) AS data,
  ${ms("i.created_at")} AS created_at,
  ${ms("i.updated_at")} AS updated_at,
  i.last_received_at AS observed_at
FROM items i WHERE i.key > ${lit(after)}${upto === null ? "" : ` AND i.key <= ${lit(upto)}`}`
  return {
    name: `resources (${after}, ${upto ?? ""}]`,
    count: `SELECT count(*) AS n FROM (${select}) src LEFT JOIN resources cur ON cur.id = src.id WHERE cur.id IS NULL OR ${changes("src", "cur")}`,
    apply: `INSERT INTO resources (id, source, type, external_id, title, url, state, data, created_at, updated_at, observed_at)
${select}
ON CONFLICT(id) DO UPDATE SET
  type = excluded.type, title = excluded.title, url = excluded.url, state = ${keptState("excluded", "resources")},
  data = excluded.data, created_at = coalesce(excluded.created_at, resources.created_at),
  updated_at = excluded.updated_at, observed_at = excluded.observed_at
WHERE ${changes("excluded", "resources")}`,
  }
}

export function itemsBoundary(after: string, per = ITEMS_PER_STATEMENT): string {
  return `SELECT key FROM items WHERE key > ${lit(after)} ORDER BY key LIMIT 1 OFFSET ${intOf(per) - 1}`
}

const relationPart = (side: "from_id" | "to_id") => ({
  repo: `substr(resource_relations.${side}, ${FIRST}, instr(resource_relations.${side}, '#') - ${FIRST})`,
  number: `CAST(substr(resource_relations.${side}, instr(resource_relations.${side}, '#') + 1) AS INTEGER)`,
})

export function relationSteps(): Step[] {
  const from = relationPart("from_id")
  const to = relationPart("to_id")
  const stale = `FROM resource_relations
WHERE ${FROM_GITHUB} AND origin = ${lit(BODY_ORIGIN)} AND NOT EXISTS (
  SELECT 1 FROM links l
  WHERE l.pr_repo = ${from.repo}
    AND l.pr_number = ${from.number}
    AND l.issue_repo = ${to.repo}
    AND l.issue_number = ${to.number}
    AND l.kind = resource_relations.type)`
  const fromId = `${lit(PREFIX)} || l.pr_repo || '#' || l.pr_number`
  const toId = `${lit(PREFIX)} || l.issue_repo || '#' || l.issue_number`
  const missing = `FROM links l WHERE NOT EXISTS (
  SELECT 1 FROM resource_relations r WHERE r.from_id = ${fromId} AND r.origin = ${lit(BODY_ORIGIN)} AND r.to_id = ${toId} AND r.type = l.kind)`
  return [
    { name: "relations delete", count: `SELECT count(*) AS n ${stale}`, apply: `DELETE ${stale}` },
    {
      name: "relations insert",
      count: `SELECT count(*) AS n ${missing}`,
      apply: `INSERT OR IGNORE INTO resource_relations (from_id, origin, to_id, type)
SELECT ${fromId}, ${lit(BODY_ORIGIN)}, ${toId}, l.kind ${missing}`,
    },
  ]
}

// resources.updated_at は NOT NULL なので、読めない updated_at が1件でもあると resources の文が落ちる
export const UNREADABLE_ITEMS = `SELECT count(*) AS n FROM items WHERE strftime('%s', updated_at) IS NULL`
export const EVENT_IDS = `SELECT min(id) AS lo, max(id) AS hi FROM events`

export type Run = (sql: string) => Promise<{ rows: Record<string, unknown>[]; changes: number }>
export type StepResult = { name: string; counted: number; changes: number | null }

const countOf = async (run: Run, sql: string) => Number((await run(sql)).rows[0]?.n ?? 0)

// apply が false なら数えるだけで書かない。events は始めた時点の最大の id までを写す。それより後は新しい版が書いている
export async function backfillCore(run: Run, opts: { apply: boolean; eventsPer?: number; itemsPer?: number }): Promise<StepResult[]> {
  const unreadable = await countOf(run, UNREADABLE_ITEMS)
  if (unreadable > 0) throw new Error(`items に updated_at を読めない行が ${unreadable} 件ある。1件も書かずに止める`)
  const results: StepResult[] = []
  const step = async (s: Step) => {
    const counted = await countOf(run, s.count)
    const changes = opts.apply ? (await run(s.apply)).changes : null
    results.push({ name: s.name, counted, changes })
  }

  const ids = (await run(EVENT_IDS)).rows[0] as { lo: number | null; hi: number | null } | undefined
  const per = intOf(opts.eventsPer ?? EVENTS_PER_STATEMENT)
  if (ids?.lo != null && ids.hi != null) for (let lo = ids.lo; lo <= ids.hi; lo += per) await step(eventsStep(lo, Math.min(lo + per - 1, ids.hi)))

  let after = ""
  for (;;) {
    const upto = ((await run(itemsBoundary(after, opts.itemsPer))).rows[0]?.key as string | undefined) ?? null
    await step(resourcesStep(after, upto))
    if (upto === null) break
    after = upto
  }

  for (const s of relationSteps()) await step(s)
  return results
}

// PR の本文のキーを持つ event（pull_request.body か、PR への issue_comment の issue.body）
const HAS_BODY = `(json_type(e.payload, '$.pull_request.body') IS NOT NULL
  OR (e.event = 'issue_comment' AND json_type(e.payload, '$.issue.pull_request') IS NOT NULL AND json_type(e.payload, '$.issue.body') IS NOT NULL))`

/** scripts/backfill-links.ts が読む、PR ごとに最も新しい本文。本文を空にした行は数えない */
export const LINK_BODIES = `SELECT repo, number, item_updated_at, body FROM (
  SELECT e.repo, e.number, e.item_updated_at,
    CASE WHEN json_type(e.payload, '$.pull_request.body') IS NOT NULL THEN json_extract(e.payload, '$.pull_request.body') ELSE json_extract(e.payload, '$.issue.body') END AS body,
    row_number() OVER (PARTITION BY e.repo, e.number ORDER BY e.item_updated_at DESC, e.id DESC) AS rn
  FROM events e
  WHERE e.kind = 'pr' AND e.repo IS NOT NULL AND e.number IS NOT NULL AND e.item_updated_at IS NOT NULL
    AND e.payload IS NOT NULL AND json_valid(e.payload) AND ${HAS_BODY}
) WHERE rn = 1 ORDER BY repo, number`

/** items がその event の後に動いていたら入れない。古い本文で、後から消した参照を戻さないため */
export function linkInsert(p: { repo: string; number: number; item_updated_at: string }, l: { issueRepo: string; issueNumber: number; kind: string }): string {
  return (
    `INSERT OR IGNORE INTO links (pr_repo, pr_number, issue_repo, issue_number, kind, pr_updated_at) ` +
    `SELECT ${lit(p.repo)}, ${intOf(p.number)}, ${lit(l.issueRepo)}, ${intOf(l.issueNumber)}, ${lit(l.kind)}, ${lit(p.item_updated_at)} ` +
    `WHERE (SELECT updated_at FROM items WHERE key = ${lit(`${p.repo}#${p.number}`)}) = ${lit(p.item_updated_at)} ` +
    `AND NOT EXISTS (SELECT 1 FROM links WHERE pr_repo = ${lit(p.repo)} AND pr_number = ${intOf(p.number)} AND pr_updated_at > ${lit(p.item_updated_at)});`
  )
}
