import { assertD1Limits, planRecord } from "./store"
import type { StoredResource } from "./store"
import type { AdapterIdentity, Executor, Observation, Statement } from "./types"

export class PollError extends Error {
  constructor(
    readonly kind: "limited" | "auth" | "config",
    message: string,
    readonly retryAt?: number,
  ) {
    super(message)
  }
}

export type PollContext = {
  /** batch の回数を数え、cost.queries を超えたら投げる */
  exec: Executor
  /** 回数を数え、cost.requests を超えたら投げる。外への要求は、どれもこれで送る */
  fetch: (input: string, init?: RequestInit) => Promise<Response>
  /** この Poller の adapter.id の Resource を external_id で引く。100件まで。1回の batch として cost.queries に数える */
  previous(externalIds: string[]): Promise<Map<string, StoredResource>>
}

/** position は GET /api/hooks が返すので、秘密の値を入れない。more が true なら、everyMinutes を待たずに次の tick で続きを読む */
export type PollResult = { observation: Observation; position: string; more?: boolean }

export type Poller = {
  name: string
  everyMinutes: number
  adapter: AdapterIdentity
  /** 1回の poll で使う上限。取り合いと結果の書き込みの2回は含まない。省くと { queries: 0, requests: 1 } */
  cost?: { queries: number; requests: number }
  /** 設定と認証の値の指紋（src/sources/credentials.ts の fingerprint）。auth か config で止まった後に変われば戻す */
  fingerprint?: string
  poll(position: string | null, now: number, ctx: PollContext): Promise<PollResult>
}

const MINUTE = 60_000
export const POLLS_PER_TICK = 2
export const POLL_LEASE_MS = MINUTE
export const POLL_MAX_INTERVAL_MS = 24 * 60 * MINUTE
export const LIMITED_DEFAULT_MS = 60 * MINUTE
export const LIMITED_MIN_MS = 5 * MINUTE
export const LIMITED_MAX_MS = 7 * 24 * 60 * MINUTE
export const POLL_ERROR_MAX = 200
// 2の16乗分の間隔は、最小の5分でも1日を超える
const BACKOFF_EXPONENT_MAX = 16

export const pollJobName = (poller: Pick<Poller, "name">) => `poll:${poller.name}`

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, POLL_ERROR_MAX)

// 取った時点で、失敗したときの時刻と回数を先に書く。poll の後に落ちても、結果を書く batch が通らなくても、次は伸ばした間隔の後になる
function claim(pollers: Poller[], now: number, lease: number): Statement[] {
  const registered = JSON.stringify(pollers.map((p) => [pollJobName(p), p.everyMinutes]))
  return [
    {
      sql: "INSERT INTO jobs (name, updated_at) SELECT json_extract(value, '$[0]'), ? FROM json_each(?) WHERE true ON CONFLICT(name) DO NOTHING",
      params: [now, registered],
    },
    {
      sql:
        "WITH registered(name, every) AS (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)), " +
        "due(name) AS (SELECT j.name FROM jobs j JOIN registered r ON r.name = j.name WHERE (j.next_at IS NULL OR j.next_at <= ?) AND (j.lease_until IS NULL OR j.lease_until <= ?) ORDER BY j.next_at, j.name LIMIT ?) " +
        "UPDATE jobs SET lease_until = ?, failures = failures + 1, " +
        "next_at = ? + min(?, (SELECT every FROM registered WHERE registered.name = jobs.name) * ? * (1 << min(failures + 1, ?))), updated_at = ? " +
        "WHERE name IN (SELECT name FROM due) RETURNING name, position, failures",
      params: [registered, now, now, POLLS_PER_TICK, lease, now, POLL_MAX_INTERVAL_MS, MINUTE, BACKOFF_EXPONENT_MAX, now],
    },
  ]
}

type Claimed = { name: string; position: string | null; failures: number }

const held = "WHERE name = ? AND lease_until = ?"

function succeeded(poller: Poller, position: string, now: number, lease: number): Statement {
  return {
    sql: `UPDATE jobs SET position = ?, next_at = ?, lease_until = NULL, failures = 0, last_error = NULL, updated_at = ? ${held}`,
    params: [position, now + poller.everyMinutes * MINUTE, now, pollJobName(poller), lease],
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

async function write(exec: Executor, statements: Statement[]): Promise<void> {
  for (const s of statements) assertD1Limits(s)
  await exec.batch(statements)
}

const notYet = (): never => {
  throw new Error("まだ無い: #48")
}
const CONTEXT: PollContext = { exec: { batch: notYet }, fetch: notYet, previous: notYet }

async function runOne(exec: Executor, poller: Poller, job: Claimed, now: number, lease: number): Promise<void> {
  let outcome: Statement[]
  try {
    const { observation, position } = await poller.poll(job.position, now, CONTEXT)
    outcome = [...planRecord(poller.adapter, observation, now), succeeded(poller, position, now, lease)]
  } catch (error) {
    outcome = [error instanceof PollError && error.kind === "limited" ? limited(poller, error, now, lease) : failed(poller, error, now, lease)]
  }
  try {
    await write(exec, outcome)
  } catch (error) {
    // 1回だけ理由を残す。これも通らなければ、取ったときに書いた時刻まで待つ
    await write(exec, [failed(poller, error, now, lease)]).catch(() => {})
  }
}

export async function runPollers(exec: Executor, pollers: Poller[], now: number): Promise<void> {
  if (pollers.length === 0) return
  const names = pollers.map(pollJobName)
  if (new Set(names).size !== names.length) throw new Error("Poller の name が重なっている")
  for (const p of pollers) if (!(Number.isSafeInteger(p.everyMinutes) && p.everyMinutes >= 1)) throw new RangeError(`${p.name} の everyMinutes は1以上の整数にする`)
  const lease = now + POLL_LEASE_MS
  const statements = claim(pollers, now, lease)
  for (const s of statements) assertD1Limits(s)
  const [, taken] = await exec.batch(statements)
  const byName = new Map(pollers.map((p) => [pollJobName(p), p]))
  await Promise.all((taken.rows as Claimed[]).map((job) => runOne(exec, byName.get(job.name)!, job, now, lease)))
}
