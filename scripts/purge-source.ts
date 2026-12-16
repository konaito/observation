// 設定から外した Source の行を D1 から消す（docs/design/phase-4-sources.md の9.4）。保持期間の Poller は設定にある Source しか消さないので、外した分はこれで消す。
//
//   bun scripts/purge-source.ts --source <id> [--credential <kind>:<name>] [--remote]           数えるだけ
//   bun scripts/purge-source.ts --source <id> [--credential <kind>:<name>] [--remote] --apply   消す
//
// 消すのは、その source の observation_events、resources、その Resource から出る resource_relations、jobs の poll:<id> の行である。
// source_credentials の行は --credential を渡したときだけ消す。行の名前は <kind>:<credential> で、設定から外した後は id から引けず、ほかの Source と共有もしうるためである。
// 文は保持期間の削除（src/core/retention.ts）と同じ形で、期限の条件を外したもの。1文ずつ流し、1文で消す数に上限がある。
import { PURGED_EVENTS_MAX, PURGED_RESOURCES_MAX, RETENTION_POLLER } from "../src/core/retention"
import { KINDS, sourcesIn } from "../src/sources/kinds"
import { workerVars } from "./lib/config"
import { d1, q } from "./lib/d1"

export const USAGE = "usage: bun scripts/purge-source.ts --source <id> [--credential <kind>:<name>] [--remote] [--apply]"

// lib/settings.ts の RESERVED_SOURCE、SOURCE_ID、CREDENTIAL と同じ。export されていないので写し、test/purge-source.test.ts で文字列を突き合わせる
export const RESERVED_SOURCE = /^(github(-.*)?|schedule|watch|manual|hook|source|execution|intervention|judgment)$/
export const SOURCE_ID = /^[a-z][a-z0-9-]{1,31}$/
export const CREDENTIAL = /^[a-z][a-z0-9-]{0,23}$/

export type Options = { source: string; credential: string | null; remote: boolean; apply: boolean }

/** いまの設定。sources は既定を埋めた後の値で、credential を省いた Source も名前を持つ */
export type Current = { sources: { id: string; kind: string; credential: string }[]; pushed: string[] }

export type Run = (sql: string) => Promise<{ rows: Record<string, unknown>[]; changes: number }>

export type Counts = { events: number; resources: number; relations: number; jobs: number; credentials: number }

export class PurgeStopped extends Error {}

/** 誤りがあれば、その文を返す */
export function parseArgs(args: string[]): Options | string {
  const options: Options = { source: "", credential: null, remote: false, apply: false }
  const seen = new Set<string>()
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (seen.has(flag)) return `${flag} を2回書いている`
    seen.add(flag)
    if (flag === "--remote" || flag === "--apply") {
      options[flag === "--remote" ? "remote" : "apply"] = true
      continue
    }
    if (flag !== "--source" && flag !== "--credential") return `知らない引数: ${flag}`
    const value = args[++i]
    if (value === undefined || value.startsWith("--")) return `${flag} の値が無い`
    if (flag === "--source") options.source = value
    else options.credential = value
  }
  return options.source === "" ? "--source が無い" : options
}

export function currentOf(vars: Record<string, string>): Current {
  const pushed = (vars.ACCESS_EVENT_CLIENTS ?? "")
    .split(",")
    .filter(Boolean)
    .map((entry) => entry.slice(entry.indexOf("=") + 1))
  return { sources: sourcesIn(vars).map(({ id, kind, credential }) => ({ id, kind, credential })), pushed }
}

/** 断る理由。断らなければ null。D1 を読む前に決める */
export function refusal({ source, credential }: Options, current: Current): string | null {
  if (!SOURCE_ID.test(source)) return `--source の "${source}" は、設定の sources の id の形（英小文字で始まる2〜32文字の英小文字、数字、-）でない`
  if (RESERVED_SOURCE.test(source) || source === RETENTION_POLLER) return `${source} は GitHub の source か Worker が自分で書く source なので、この台本では消さない`
  if (current.sources.some((s) => s.id === source)) return `${source} は、いまの設定の sources にある。設定から外して出し直してから流す`
  if (current.pushed.includes(source)) return `${source} は、いまの設定の access.eventClients にある。動いている送り手の行なので消さない`
  if (credential === null) return null
  const [kind, name, ...rest] = credential.split(":")
  if (rest.length > 0 || name === undefined || !Object.hasOwn(KINDS, kind) || !CREDENTIAL.test(name)) {
    return `--credential の "${credential}" は <種類>:<名前> の形でない。種類は ${Object.keys(KINDS).join("、")} のどれかで、名前は設定の credential の値`
  }
  const users = current.sources.filter((s) => `${s.kind}:${s.credential}` === credential).map((s) => s.id)
  return users.length > 0 ? `${credential} は ${users.join("、")} が使っている` : null
}

const sourceIs = (source: string) => `source = ${q(source)}`
const RESOURCES_OF = (source: string) => `SELECT id FROM resources WHERE ${sourceIs(source)} ORDER BY observed_at LIMIT ${PURGED_RESOURCES_MAX}`
const NO_EVENTS = (source: string) => `NOT EXISTS (SELECT 1 FROM observation_events WHERE ${sourceIs(source)})`

export function countSql(source: string, credential: string | null): string {
  return (
    "SELECT " +
    [
      `(SELECT count(*) FROM observation_events WHERE ${sourceIs(source)}) AS events`,
      `(SELECT count(*) FROM resources WHERE ${sourceIs(source)}) AS resources`,
      // Resource の id は <source>:<external_id> で、source の id は : を含まない。消した Resource から残った関連も数える
      `(SELECT count(*) FROM resource_relations WHERE from_id >= ${q(`${source}:`)} AND from_id < ${q(`${source};`)}) AS relations`,
      `(SELECT count(*) FROM jobs WHERE name = ${q(`poll:${source}`)}) AS jobs`,
      credential === null ? "0 AS credentials" : `(SELECT count(*) FROM source_credentials WHERE name = ${q(credential)}) AS credentials`,
    ].join(", ")
  )
}

/** Event を消し終えるまで、関連と Resource の文は0件になる。Resource は、その Resource の Event より後に消す */
export function purgeSql(source: string) {
  return {
    events: `DELETE FROM observation_events WHERE rowid IN (SELECT rowid FROM observation_events WHERE ${sourceIs(source)} ORDER BY received_at LIMIT ${PURGED_EVENTS_MAX})`,
    relations: `DELETE FROM resource_relations WHERE from_id IN (${RESOURCES_OF(source)}) AND ${NO_EVENTS(source)}`,
    resources: `DELETE FROM resources WHERE id IN (${RESOURCES_OF(source)}) AND ${NO_EVENTS(source)}`,
    job: `DELETE FROM jobs WHERE name = ${q(`poll:${source}`)}`,
    credential: (name: string) => `DELETE FROM source_credentials WHERE name = ${q(name)}`,
  }
}

/** 数えた数を消し切るのに要る回数。1回で Event を200件、関連と Resource を100件ずつ消し、最後に0件を確かめる1回を足す */
export const roundsFor = ({ events, resources }: Counts) => Math.ceil(events / PURGED_EVENTS_MAX) + Math.ceil(resources / PURGED_RESOURCES_MAX) + 1

export async function count(run: Run, source: string, credential: string | null): Promise<Counts> {
  const [row] = (await run(countSql(source, credential))).rows as Counts[]
  return { events: Number(row.events), resources: Number(row.resources), relations: Number(row.relations), jobs: Number(row.jobs), credentials: Number(row.credentials) }
}

export type Ran = { sql: string; changes: number }

/** 0件の回まで流す。回数が尽きたときと、0件の回の後に行が残るときは、PurgeStopped を投げる。jobs と source_credentials は、ほかを消し終えてから消す */
export async function purge(run: Run, source: string, credential: string | null, counted: Counts): Promise<Ran[]> {
  const sql = purgeSql(source)
  const ran: Ran[] = []
  const exec = async (statement: string) => {
    const { changes } = await run(statement)
    ran.push({ sql: statement, changes })
    return changes
  }
  const rounds = roundsFor(counted)
  let finished = false
  for (let round = 0; round < rounds && !finished; round++) {
    let changes = 0
    for (const statement of [sql.events, sql.relations, sql.resources]) changes += await exec(statement)
    finished = changes === 0
  }
  if (!finished) {
    throw new PurgeStopped(
      `${rounds} 回流しても0件の回にならない。数えた後にも ${source} の行が書かれている。出ている Worker の設定にまだ ${source} があるかを確かめる。消した分は戻らないので、流し直せば続きから消す`,
    )
  }
  const left = await count(run, source, credential)
  if (left.events + left.resources + left.relations > 0) {
    throw new PurgeStopped(
      `1回で0件だったのに、Event ${left.events}、Resource ${left.resources}、関連 ${left.relations} が残っている。Event が残っている間は Resource と関連を消さないので、Event を消した後に ${source} の Event がまた書かれたか、文が行に当たっていない`,
    )
  }
  await exec(sql.job)
  if (credential !== null) await exec(sql.credential(credential))
  return ran
}

const describeCounts = (c: Counts, credential: string | null) =>
  `Event ${c.events}、Resource ${c.resources}、関連 ${c.relations}、jobs ${c.jobs}${credential === null ? "" : `、source_credentials ${c.credentials}`}`

export type Deps = { readVars(remote: boolean): Record<string, string>; runFor(remote: boolean): Run; out(line: string): void; err(line: string): void }

/** 終了コードを返す。引数の誤りは2、断ったときと止めたときは1 */
export async function main(args: string[], deps: Deps): Promise<number> {
  const options = parseArgs(args)
  if (typeof options === "string") {
    deps.err(options)
    deps.err(USAGE)
    return 2
  }
  let current: Current
  try {
    current = currentOf(deps.readVars(options.remote))
  } catch (error) {
    deps.err(error instanceof Error ? error.message : String(error))
    return 2
  }
  const refused = refusal(options, current)
  if (refused !== null) {
    deps.err(refused)
    return 1
  }
  const { source, credential } = options
  const run = deps.runFor(options.remote)
  const where = options.remote ? "本番" : "手元"
  const counted = await count(run, source, credential)
  deps.out(`${where}の D1 の ${source}: ${describeCounts(counted, credential)}`)
  if (!options.apply) {
    deps.out("--apply が無いので消していない")
    return 0
  }
  try {
    const ran = await purge(run, source, credential, counted)
    const left = await count(run, source, credential)
    deps.out(`文 ${ran.length}、changes ${ran.reduce((sum, r) => sum + r.changes, 0)}`)
    deps.out(`残り: ${describeCounts(left, credential)}`)
    return 0
  } catch (error) {
    if (!(error instanceof PurgeStopped)) throw error
    deps.err(error.message)
    return 1
  }
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2), {
    // 本番の D1 に流すときは設定ファイルを要る。無いまま既定の値で進むと、いまの sources にある id を断れない
    readVars: (remote) => workerVars(remote),
    runFor: (remote) => async (sql) => {
      const [result] = d1(remote, sql)
      return { rows: result.results ?? [], changes: result.meta?.changes ?? 0 }
    },
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  })
  process.exit(code)
}
