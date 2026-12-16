import { LIMITED_DEFAULT_MS, LIMITED_MAX_MS, LIMITED_MIN_MS } from "./hooks/classify"
import { assertD1Limits, planRecord, readResources } from "./store"
import type { StoredResource } from "./store"
import type { AdapterIdentity, Executor, Observation, Statement, StatementResult } from "./types"

export class PollError extends Error {
  constructor(
    readonly kind: "limited" | "auth" | "config",
    message: string,
    readonly retryAt: number | null = null,
  ) {
    super(message)
  }
}

export type PollContext = {
  /** batch の回数を数え、cost.queries を超えたら投げる */
  exec: Executor
  /** 回数を数え、cost.requests を超えたら投げる。外への要求は、どれもこれで送る。転送は追わず、応答の本文を読み終えるまで10秒で切る */
  fetch: (input: string, init?: RequestInit) => Promise<Response>
  /** この Poller の adapter.id の Resource を external_id で引く。100件まで。1回の batch として cost.queries に数え、空なら数えない */
  previous(externalIds: string[]): Promise<Map<string, StoredResource>>
}

/** position は GET /api/hooks が返すので、秘密の値を入れない。more が true なら、everyMinutes を待たずに次の tick で続きを読む */
export type PollResult = { observation: Observation; position: string; more?: boolean }

export type Poller = {
  name: string
  everyMinutes: number
  adapter: AdapterIdentity
  /** 1回の poll で使う上限。Core が結果を書く分は含まない。省くと { queries: 0, requests: 1 } */
  cost?: { queries: number; requests: number }
  /** 設定と認証の値の指紋（src/sources/credentials.ts の fingerprint）。auth か config で止まった後に変われば戻す。無ければ、止まった後に自分では戻らない */
  fingerprint?: string
  poll(position: string | null, now: number, ctx: PollContext): Promise<PollResult>
}

const MINUTE = 60_000
/** 1回の tick で全部の Poller が使う D1 の batch の上限。読む1回、取る1回と、Poller ごとの PER_POLLER_QUERIES + cost.queries */
export const POLL_QUERIES_PER_TICK = 8
export const POLL_REQUESTS_PER_TICK = 30
const SHARED_QUERIES = 2
// 結果を書く1回と、それが通らなかったときに理由を書く1回
const PER_POLLER_QUERIES = 2
export const POLL_FETCH_TIMEOUT_MS = 10_000
export const POLL_LEASE_MS = MINUTE
export const POLL_MAX_INTERVAL_MS = 24 * 60 * MINUTE
export const POLL_ERROR_MAX = 200
// 2の16乗分の間隔は、最小の5分でも1日を超える
const BACKOFF_EXPONENT_MAX = 16

export const pollJobName = (poller: Pick<Poller, "name">) => `poll:${poller.name}`

// last_error は GET /api/hooks と source.stopped の Event に出る。実行環境が作る例外の文は、JSON.parse の SyntaxError のように、読めなかった応答の一部を含む
function errorText(error: unknown): string {
  if (!(error instanceof Error)) return "Error でない値が投げられた"
  const written = error instanceof PollError || error.constructor === Error
  return (written ? error.message : `${error.name}（文は応答の一部を含みうるので残さない）`).slice(0, POLL_ERROR_MAX)
}

const costOf = (poller: Poller) => poller.cost ?? { queries: 0, requests: 1 }
const queriesOf = (poller: Poller) => PER_POLLER_QUERIES + costOf(poller).queries

const isCount = (value: number) => Number.isSafeInteger(value) && value >= 0

function assertPollers(pollers: Poller[]): void {
  if (new Set(pollers.map(pollJobName)).size !== pollers.length) throw new Error("Poller の name が重なっている")
  for (const p of pollers) {
    if (!(isCount(p.everyMinutes) && p.everyMinutes >= 1)) throw new RangeError(`${p.name} の everyMinutes は1以上の整数にする`)
    const { queries, requests } = costOf(p)
    if (!isCount(queries) || !isCount(requests)) throw new RangeError(`${p.name} の cost は0以上の整数にする`)
    if (SHARED_QUERIES + queriesOf(p) > POLL_QUERIES_PER_TICK) throw new RangeError(`${p.name} の cost.queries は ${POLL_QUERIES_PER_TICK - SHARED_QUERIES - PER_POLLER_QUERIES} までにする`)
    if (requests > POLL_REQUESTS_PER_TICK) throw new RangeError(`${p.name} の cost.requests は ${POLL_REQUESTS_PER_TICK} までにする`)
  }
}

type JobRow = { name: string; next_at: number | null; lease_until: number | null; stopped_at: number | null; stopped_fingerprint: string | null; updated_at: number }

async function readJobs(exec: Executor, pollers: Poller[]): Promise<Map<string, JobRow>> {
  const [found] = await exec.batch([
    { sql: "SELECT name, next_at, lease_until, stopped_at, stopped_fingerprint, updated_at FROM jobs WHERE name IN (SELECT value FROM json_each(?))", params: [JSON.stringify(pollers.map(pollJobName))] },
  ])
  return new Map((found.rows as JobRow[]).map((row) => [row.name, row]))
}

function isDue(poller: Poller, job: JobRow | undefined, now: number): boolean {
  if (!job) return true
  if (job.lease_until !== null && job.lease_until > now) return false
  if (job.stopped_at !== null) return job.stopped_fingerprint !== (poller.fingerprint ?? null)
  return job.next_at === null || job.next_at <= now
}

// 入らない Poller は飛ばす。飛ばされた行は next_at も updated_at も変わらないので、次の tick では先に見る。先頭の Poller は必ず入る
function choose(pollers: Poller[], jobs: Map<string, JobRow>, now: number): Poller[] {
  const due = pollers.flatMap((poller) => {
    const job = jobs.get(pollJobName(poller))
    return isDue(poller, job, now) ? [{ poller, nextAt: job?.next_at ?? 0, updatedAt: job?.updated_at ?? 0 }] : []
  })
  due.sort((a, b) => a.nextAt - b.nextAt || a.updatedAt - b.updatedAt || (a.poller.name < b.poller.name ? -1 : 1))
  const left = { queries: POLL_QUERIES_PER_TICK - SHARED_QUERIES, requests: POLL_REQUESTS_PER_TICK }
  return due.flatMap(({ poller }) => {
    const { requests } = costOf(poller)
    if (queriesOf(poller) > left.queries || requests > left.requests) return []
    left.queries -= queriesOf(poller)
    left.requests -= requests
    return [poller]
  })
}

// 取った時点で、失敗したときの時刻と回数を先に書く。poll の後に落ちても、結果を書く batch が通らなくても、次は伸ばした間隔の後になる。
// 読んだ後に別の tick が取っていれば0行になる
function claim(poller: Poller, now: number, lease: number): Statement {
  const interval = poller.everyMinutes * MINUTE
  return {
    sql:
      "INSERT INTO jobs (name, next_at, lease_until, failures, updated_at) VALUES (?1, ?2 + min(?3, ?4 * 2), ?5, 1, ?2) " +
      "ON CONFLICT(name) DO UPDATE SET lease_until = excluded.lease_until, failures = jobs.failures + 1, " +
      `next_at = ?2 + min(?3, ?4 * (1 << min(jobs.failures + 1, ${BACKOFF_EXPONENT_MAX}))), ` +
      "stopped_reason = NULL, stopped_at = NULL, stopped_fingerprint = NULL, updated_at = excluded.updated_at " +
      "WHERE (jobs.lease_until IS NULL OR jobs.lease_until <= ?2) " +
      "AND CASE WHEN jobs.stopped_at IS NULL THEN jobs.next_at IS NULL OR jobs.next_at <= ?2 ELSE jobs.stopped_fingerprint IS NOT ?6 END " +
      "RETURNING name, position",
    params: [pollJobName(poller), now, POLL_MAX_INTERVAL_MS, interval, lease, poller.fingerprint ?? null],
  }
}

type Claimed = { name: string; position: string | null }

const held = "WHERE name = ? AND lease_until = ?"

function succeeded(poller: Poller, { position, more = false }: PollResult, now: number, lease: number): Statement {
  return {
    sql: `UPDATE jobs SET position = ?, next_at = ?, lease_until = NULL, failures = 0, last_error = NULL, last_success_at = ?, updated_at = ? ${held}`,
    params: [position, more ? now : now + poller.everyMinutes * MINUTE, now, now, pollJobName(poller), lease],
  }
}

// 取ったときに、回数と時刻は失敗の分を書いてある
function failed(poller: Poller, error: unknown, now: number, lease: number): Statement {
  return {
    sql: `UPDATE jobs SET lease_until = NULL, last_error = ?, updated_at = ? ${held}`,
    params: [errorText(error), now, pollJobName(poller), lease],
  }
}

// 7.2 と同じく、時刻まで待つ失敗は数えない
function limited(poller: Poller, error: PollError, now: number, lease: number): Statement {
  const retryAt = Math.min(Math.max(error.retryAt ?? now + LIMITED_DEFAULT_MS, now + LIMITED_MIN_MS), now + LIMITED_MAX_MS)
  return {
    sql: `UPDATE jobs SET next_at = ?, failures = failures - 1, lease_until = NULL, last_error = ?, updated_at = ? ${held}`,
    params: [retryAt, errorText(error), now, pollJobName(poller), lease],
  }
}

// 直すまで通らない失敗は、待つ時刻も回数も持たない
function stopped(poller: Poller, error: PollError, now: number, lease: number): Statement[] {
  const name = pollJobName(poller)
  const sourceId = poller.adapter.id
  const after = JSON.stringify({ sourceId, poller: poller.name, reason: error.kind, error: errorText(error) })
  return [
    {
      sql: `UPDATE jobs SET stopped_reason = ?, stopped_at = ?, stopped_fingerprint = ?, next_at = NULL, failures = failures - 1, lease_until = NULL, last_error = ?, updated_at = ? ${held}`,
      params: [error.kind, now, poller.fingerprint ?? null, errorText(error), now, name, lease],
    },
    // 上の文が、持ち時間を取り直されて0行だったときは書かない
    {
      sql:
        "INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at, after) " +
        "SELECT 'source', 'source.stopped', ?1 || ':' || stopped_at, 'source:' || ?1, stopped_at, stopped_at, ?2 FROM jobs WHERE name = ?3 AND stopped_at = ?4 ON CONFLICT(source, dedup_key) DO NOTHING",
      params: [sourceId, after, name, now],
    },
  ]
}

function outcomeOf(poller: Poller, error: unknown, now: number, lease: number): Statement[] {
  if (!(error instanceof PollError)) return [failed(poller, error, now, lease)]
  return error.kind === "limited" ? [limited(poller, error, now, lease)] : stopped(poller, error, now, lease)
}

async function write(exec: Executor, statements: Statement[]): Promise<StatementResult[]> {
  for (const s of statements) assertD1Limits(s)
  return exec.batch(statements)
}

function contextOf(exec: Executor, poller: Poller, fetch: PollContext["fetch"]): PollContext {
  const left = { ...costOf(poller) }
  const spend = (what: keyof typeof left) => {
    if (left[what] === 0) throw new Error(`${poller.name} が cost.${what} の ${costOf(poller)[what]} 回を超えた`)
    left[what] -= 1
  }
  const counted: Executor = {
    async batch(statements) {
      spend("queries")
      return write(exec, statements)
    },
  }
  return {
    exec: counted,
    async fetch(input, init) {
      spend("requests")
      // 転送を追うと、1回と数えた要求が何回にもなり、header の認証の値が転送先へも届く
      return fetch(input, { redirect: "manual", signal: AbortSignal.timeout(POLL_FETCH_TIMEOUT_MS), ...init })
    },
    previous: (externalIds) => readResources(counted, poller.adapter.id, externalIds),
  }
}

async function runOne(exec: Executor, poller: Poller, position: string | null, now: number, lease: number, fetch: PollContext["fetch"]): Promise<void> {
  let outcome: Statement[]
  try {
    const result = await poller.poll(position, now, contextOf(exec, poller, fetch))
    outcome = [...planRecord(poller.adapter, result.observation, now), succeeded(poller, result, now, lease)]
  } catch (error) {
    outcome = outcomeOf(poller, error, now, lease)
  }
  try {
    await write(exec, outcome)
  } catch (error) {
    // 1回だけ理由を残す。これも通らなければ、取ったときに書いた時刻まで待つ
    await write(exec, [failed(poller, error, now, lease)]).catch(() => {})
  }
}

export async function runPollers(exec: Executor, pollers: Poller[], now: number, fetch: PollContext["fetch"] = (input, init) => globalThis.fetch(input, init)): Promise<void> {
  if (pollers.length === 0) return
  assertPollers(pollers)
  const chosen = choose(pollers, await readJobs(exec, pollers), now)
  if (chosen.length === 0) return
  const lease = now + POLL_LEASE_MS
  const claims = await write(
    exec,
    chosen.map((p) => claim(p, now, lease)),
  )
  await Promise.all(
    chosen.map((poller, i) => {
      const taken = claims[i].rows[0] as Claimed | undefined
      return taken && runOne(exec, poller, taken.position, now, lease, fetch)
    }),
  )
}
