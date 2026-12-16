// hooks-local.sh が場面ごとに呼ぶ。webhook、API、tick を送り、起きたこと（偽の宛先が受けた要求、D1 の行、API の応答）を facts.json に書く。良し悪しは hooks-check.ts が決める。
// 使い方: bun hooks-drive.ts <証拠の dir> <版の dir> <開発サーバーの URL か -> <場面>
import { Database } from "bun:sqlite"
import { createHmac } from "node:crypto"
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { Glob } from "bun"

const [out, app, base, scene, ...rest] = process.argv.slice(2)
if (!out || !app || !base || !scene) {
  console.error("usage: bun hooks-drive.ts <証拠の dir> <版の dir> <開発サーバーの URL か -> <場面>")
  process.exit(2)
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WEBHOOK_SECRET = "local-test-secret"
const SECRETS = {
  dest: { token: "fake-dest-token" },
  guarded: { token: "fake-guarded-token" },
  yonabe: { clientId: "fake-client.access", clientSecret: "fake-client-secret", token: "yon_fake_token" },
}
const ACTIVE = "status IN ('waiting', 'pending', 'sending')"

type Row = Record<string, any>
type Facts = Record<string, any>
type Call = { at: number; method: string; path: string; headers: Record<string, string>; raw: string }

const factsFile = `${out}/facts.json`
const facts: Facts = existsSync(factsFile) ? JSON.parse(readFileSync(factsFile, "utf8")) : { ticks: [] }
const save = () => writeFileSync(factsFile, JSON.stringify(facts, null, 1))

let opened: Database | undefined
function db(): Database {
  if (opened) return opened
  const files = [...new Glob(".void/v3/d1/**/*.sqlite").scanSync({ cwd: app, dot: true })].filter((f) => !f.endsWith("metadata.sqlite"))
  if (files.length !== 1) throw new Error(`手元の D1 が1つでない: ${files.join(", ")}`)
  opened = new Database(`${app}/${files[0]}`)
  opened.exec("PRAGMA busy_timeout = 5000")
  return opened
}
const rows = (sql: string, ...params: (string | number | null)[]): Row[] => db().query(sql).all(...params) as Row[]
const one = (sql: string, ...params: (string | number | null)[]): Row => rows(sql, ...params)[0] ?? {}
const run = (sql: string, ...params: (string | number | null)[]): void => void db().prepare(sql).run(...params)

const callsOf = (file: string, path: string): Call[] =>
  readFileSync(`${out}/${file}.jsonl`, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Call)
    .filter((c) => c.path === path || c.path.startsWith(`${path}/`))
const calls = (path: string) => callsOf("dest", path)
const bodies = (path: string) => calls(path).map((c) => JSON.parse(c.raw))

const executions = (hookId: string) =>
  rows(
    "SELECT id, event_id, hook_version, depth, status, attempts, due_at, expires_at, lease_until, request, response_status, response_excerpt, error_code, created_at, updated_at, started_at, finished_at FROM executions WHERE hook_id = ? ORDER BY event_id, id",
    hookId,
  )
const statuses = (hookId: string) => executions(hookId).map((e) => `${e.status}${e.error_code ? `/${e.error_code}` : ""}`)
const hookRow = (id: string) => one("SELECT * FROM hooks WHERE id = ?", id)

async function until(what: string, ready: () => boolean, ms = 20_000): Promise<void> {
  for (const end = Date.now() + ms; !ready(); await Bun.sleep(50)) if (Date.now() > end) throw new Error(`${ms / 1000} 秒待っても ${what}にならない`)
}

async function tick(): Promise<void> {
  const token = readFileSync(`${app}/.void/dev-trigger-token`, "utf8").trim()
  const at = Date.now()
  const res = await fetch(`${base}/__void/scheduled`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-void-dev-trigger": token },
    body: JSON.stringify({ cron: "* * * * *", scheduledTime: at }),
  })
  facts.ticks.push({ scene, status: res.status, body: await res.text(), lateness: one("SELECT updated_at AS at FROM jobs WHERE name = 'tick'").at - at })
}
async function ticks(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await tick()
}
/** 送る時刻の来た行が無くなるまで tick を呼ぶ */
async function settle(...hookIds: string[]): Promise<void> {
  const due = () => hookIds.some((id) => rows(`SELECT 1 FROM executions WHERE ${ACTIVE} AND hook_id = ? AND due_at <= ?`, id, Date.now()).length > 0)
  await tick()
  for (let i = 0; i < 15 && due(); i++) await tick()
}

type Answer = { status: number; body: any }
async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const raw = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body)
  const res = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: raw })
  const text = await res.text()
  appendFileSync(`${out}/api.jsonl`, `${JSON.stringify({ scene, method, path, sent: raw?.slice(0, 4000), status: res.status, answer: text })}\n`)
  try {
    return { status: res.status, body: JSON.parse(text) }
  } catch {
    return { status: res.status, body: text }
  }
}
async function must(method: string, path: string, body?: unknown): Promise<any> {
  const res = await api(method, path, body)
  if (res.status !== 200 && res.status !== 201) throw new Error(`${method} ${path} が ${res.status}: ${JSON.stringify(res.body)}`)
  return res.body
}
const addHook = async (definition: unknown, enabled = true): Promise<Row> => (await must("POST", "/api/hooks", { definition, enabled })).hook
const patch = async (id: string, change: Row): Promise<Row> => (await must("PATCH", `/api/hooks/${id}`, { version: hookRow(id).version, ...change })).hook
const refusal = ({ status, body }: Answer) => ({ status, details: Array.isArray(body?.details) ? body.details.length : null, error: typeof body?.error })

/** 後の場面の tick で動かないよう、場面で作った Hook を止める */
function retire(...hookIds: string[]): void {
  for (const id of hookIds) {
    run("UPDATE hooks SET enabled = 0 WHERE id = ?", id)
    run(`UPDATE executions SET status = 'cancelled' WHERE ${ACTIVE} AND hook_id = ?`, id)
  }
}

let numbers = facts.numbers ?? 100
type Issue = { repo: string; action?: string; number?: number; title?: string; state?: string; label?: string; sender?: string; assignees?: string[]; pull?: boolean; delivery?: string }
async function webhook(issue: Issue): Promise<{ delivery: string; number: number; eventId: number | null; answer: any }> {
  const number = issue.number ?? ++numbers
  facts.numbers = numbers
  const delivery = issue.delivery ?? `${scene.replace(":", "-")}-${number}-${issue.action ?? "opened"}-${issue.label ?? "none"}`
  const labels = issue.label ? [{ name: issue.label }] : []
  const body = JSON.stringify({
    action: issue.action ?? "opened",
    installation: { id: 1 },
    repository: { full_name: issue.repo, owner: { login: "example" } },
    sender: { login: issue.sender ?? "example" },
    ...(issue.label && { label: { name: issue.label } }),
    issue: {
      number,
      title: issue.title ?? `題 ${number}`,
      state: issue.state ?? "open",
      updated_at: new Date().toISOString(),
      created_at: "2026-12-01T00:00:00Z",
      html_url: `https://github.com/${issue.repo}/issues/${number}`,
      user: { login: "example" },
      labels,
      assignees: (issue.assignees ?? []).map((login) => ({ login })),
      ...(issue.pull && { pull_request: { url: `https://api.github.com/repos/${issue.repo}/pulls/${number}` } }),
    },
  })
  const res = await fetch(`${base}/webhook/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "issues",
      "x-github-delivery": delivery,
      "x-hub-signature-256": `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex")}`,
    },
    body,
  })
  const answer = await res.json()
  appendFileSync(`${out}/webhook.jsonl`, `${JSON.stringify({ scene, delivery, status: res.status, answer })}\n`)
  if (res.status !== 200) throw new Error(`webhook ${delivery} が ${res.status}: ${JSON.stringify(answer)}`)
  return { delivery, number, eventId: one("SELECT id FROM observation_events WHERE source = 'github' AND dedup_key = ?", delivery).id ?? null, answer }
}

const repoIs = (repo: string) => ({ path: "event.payload.repository.full_name", op: "eq", value: repo })
const issueHook = (name: string, path: string, over: Row = {}, action: Row = {}) => ({
  name,
  trigger: { event: "github.issue.created" },
  conditions: [repoIs(`example/${name}`)],
  action: {
    type: "http",
    target: "dest",
    method: "POST",
    path,
    headers: { authorization: "Bearer {{secret.token}}" },
    body: { text: "{{event.after.title}}", number: "{{event.payload.issue.number}}" },
    ...action,
  },
  policy: { maxPerHour: 100 },
  ...over,
})
// 設計7.4の例のまま。どの Hook が止まったかは、届いた本文の hookId で分ける
const notifyHook = (path: string) => ({
  name: "Hookが止まったら知らせる",
  trigger: { event: "hook.stopped" },
  conditions: [],
  action: {
    type: "http",
    target: "dest",
    method: "POST",
    path,
    headers: { authorization: "Bearer {{secret.token}}" },
    body: { text: "Hookが止まった: {{event.after.name}}（{{event.after.reason}}）", hookId: "{{event.after.hookId}}" },
  },
  policy: { maxPerHour: 50 },
})

/** events にある行を、写す台本と同じ文で Core に写す */
async function copyEvents(lo: number, hi: number): Promise<void> {
  const { eventsStep } = await import(`${app}/src/sources/github/backfill-sql.ts`)
  db().exec(eventsStep(lo, hi).apply)
}

const nthWeekday = (after: number): number => {
  let at = (Math.floor(after / DAY) + 1) * DAY
  while ([0, 6].includes(new Date(at).getUTCDay())) at += DAY
  return at
}

const watchFile = (value: unknown) => writeFileSync(`${out}/served/watch.json`, JSON.stringify(value))

const scenes: Record<string, (f: Facts) => Promise<void> | void> = {
  async basic(f) {
    const hook = await addHook(issueHook("basic", "/basic/ok"))
    const title = `題 "引用符" と \\ と {"a":1}`
    const sent = await webhook({ repo: "example/basic", title })
    await webhook({ repo: "example/another" })
    const unsent = calls("/basic").length
    await ticks(2)
    const again = await webhook({ repo: "example/basic", title, number: sent.number, delivery: sent.delivery })
    await tick()
    Object.assign(f, { hook: hook.id, title, number: sent.number, eventId: sent.eventId, unsent, again: again.answer, calls: calls("/basic"), executions: executions(hook.id), versions: rows("SELECT version, created_by FROM hook_versions WHERE hook_id = ?", hook.id) })
    retire(hook.id)
  },

  async api(f) {
    const counts = () => one("SELECT (SELECT count(*) FROM executions) AS executions, (SELECT count(*) FROM observation_events) AS events, (SELECT count(*) FROM hook_versions) AS versions, (SELECT count(*) FROM hooks) AS hooks")
    const v1 = issueHook("api", "/api-v1/ok")
    const before = counts()
    f.refused = {
      twoMistakes: refusal(await api("POST", "/api/hooks", { definition: { ...v1, condition: [], action: { ...v1.action, target: "unknown" } } })),
      secretInBody: refusal(await api("POST", "/api/hooks", { definition: { ...v1, action: { ...v1.action, body: { t: "{{secret.token}}" } } } })),
    }
    f.refusedWrites = JSON.stringify(counts()) !== JSON.stringify(before)

    const created: Row = (await must("POST", "/api/hooks", { definition: v1 })).hook
    f.created = { enabled: created.enabled, version: created.version, name: created.definition?.name }
    const whileOff = await webhook({ repo: "example/api", title: "止まっている間" })
    const other = await webhook({ repo: "example/other-api" })
    await tick()
    f.whileOff = { executions: executions(created.id).length }

    const beforeTest = counts()
    const tested = (await must("POST", `/api/hooks/${created.id}/test`, {})).results as Row[]
    const testedOne = (await must("POST", `/api/hooks/${created.id}/test`, { eventId: other.eventId })).results as Row[]
    const hit = tested.find((r) => r.eventId === whileOff.eventId)
    f.tested = {
      request: hit?.request ?? null,
      matched: hit?.evaluation?.matched ?? null,
      other: testedOne.map((r) => ({ eventId: r.eventId === other.eventId, matched: r.evaluation?.matched, request: r.request })),
      wrote: JSON.stringify(counts()) !== JSON.stringify(beforeTest),
      calls: calls("/api-v1").length,
    }

    const stale = await api("PATCH", `/api/hooks/${created.id}`, { version: created.version + 1, enabled: true })
    f.stale = { ...refusal(stale), enabled: hookRow(created.id).enabled }
    const enabled = await patch(created.id, { enabled: true })
    const first = await webhook({ repo: "example/api", title: "有効にした後" })
    await tick()
    f.enabled = { enabled: enabled.enabled, texts: bodies("/api-v1").map((b) => b.text) }

    const changed = await patch(created.id, { definition: issueHook("api", "/api-v2/ok") })
    await webhook({ repo: "example/api", title: "変えた後" })
    await tick()
    f.changed = {
      version: changed.version,
      v1: calls("/api-v1").length,
      v2: bodies("/api-v2").map((b) => b.text),
      used: executions(created.id).map((e) => e.hook_version),
      kept: rows("SELECT version FROM hook_versions WHERE hook_id = ? ORDER BY version", created.id).map((r) => r.version),
      shown: ((await must("GET", `/api/hooks/${created.id}`)).versions as Row[]).map((v) => v.version).sort(),
    }

    const started: Row = (await must("POST", `/api/hooks/${created.id}/run`, { eventId: first.eventId })).execution
    const stopped = await patch(created.id, { enabled: false })
    const whileStopped = await webhook({ repo: "example/api", title: "止めている間" })
    const written = JSON.stringify(executions(created.id))
    const refusedRun = await api("POST", `/api/hooks/${created.id}/run`, { eventId: first.eventId })
    const refusedRetry = await api("POST", `/api/executions/${encodeURIComponent(started.id)}/retry`)
    const untouched = JSON.stringify(executions(created.id)) === written
    await tick()
    const cancelled = one("SELECT status, error_code, attempts FROM executions WHERE id = ?", started.id)
    const listedCancelled = (await must("GET", `/api/executions?hook=${created.id}&status=cancelled`)).executions as Row[]
    await patch(created.id, { enabled: true })
    await tick()
    f.stopped = {
      enabled: stopped.enabled,
      cancelled,
      listed: listedCancelled.map((e) => [e.id === started.id, e.status]),
      refused: [refusedRun.status, refusedRetry.status],
      untouched,
      v2: calls("/api-v2").length,
      firedForStopped: rows("SELECT 1 FROM executions WHERE hook_id = ? AND event_id = ?", created.id, whileStopped.eventId).length,
      events: rows("SELECT 1 FROM observation_events WHERE type = 'hook.stopped' AND resource_id = ?", `hook:${created.id}`).length,
    }

    const retried = await api("POST", `/api/executions/${encodeURIComponent(started.id)}/retry`)
    await settle(created.id)
    const retriedSent = await api("POST", `/api/executions/${encodeURIComponent(started.id)}/retry`)
    f.retried = {
      ok: retried.status === 200 || retried.status === 201,
      status: one("SELECT status FROM executions WHERE id = ?", started.id).status,
      keys: calls("/api-v2").slice(1).map((c) => c.headers["idempotency-key"] === started.id),
      text: bodies("/api-v2").at(-1)?.text,
      again: retriedSent.status,
      manualId: started.id.startsWith(`${created.id}:m`),
    }

    const listed = (await must("GET", `/api/executions?hook=${created.id}&status=sent&limit=2`)).executions as Row[]
    const shown = (await must("GET", `/api/executions/${encodeURIComponent(started.id)}`)).execution as Row
    const overview = await must("GET", "/api/hooks")
    f.read = {
      listed: listed.map((e) => [e.hookId === created.id, e.status]),
      newestFirst: listed.length === 2 && Date.parse(listed[0].createdAt) >= Date.parse(listed[1].createdAt),
      authorization: shown.request?.headers?.authorization,
      excerpt: shown.responseExcerpt,
      hook: (overview.hooks as Row[]).some((h) => h.id === created.id && h.enabled === true),
      tick: [Date.now() - Date.parse(overview.tick?.lastRunAt) < MINUTE, overview.tick?.lastError],
      polls: (overview.polls as Row[] | undefined)?.map((p) => p.name),
    }

    await must("POST", `/api/hooks/${created.id}/run`, { eventId: first.eventId })
    await must("DELETE", `/api/hooks/${created.id}`)
    const callsBefore = calls("/api-v2").length
    await webhook({ repo: "example/api", title: "消した後" })
    await tick()
    f.deleted = {
      hooks: rows("SELECT 1 FROM hooks WHERE id = ?", created.id).length,
      versions: rows("SELECT 1 FROM hook_versions WHERE hook_id = ?", created.id).length,
      executions: executions(created.id).length,
      active: rows(`SELECT 1 FROM executions WHERE ${ACTIVE} AND hook_id = ?`, created.id).length,
      newCalls: calls("/api-v2").length - callsBefore,
      get: (await api("GET", `/api/hooks/${created.id}`)).status,
    }
  },

  // 受け口の events と Core の書き込みの間に、写す台本が割り込んだ形を作る。events の行から写し、同じ delivery をもう一度受けて record を後にする
  async "copied-first"(f) {
    const hook = await addHook(issueHook("copied-first", "/copied-first/ok"))
    const sent = await webhook({ repo: "example/copied-first" })
    const row = one("SELECT id FROM events WHERE delivery_id = ?", sent.delivery)
    run("DELETE FROM observation_events WHERE dedup_key = ?", sent.delivery)
    await copyEvents(row.id, row.id)
    const copied = one("SELECT id FROM observation_events WHERE dedup_key = ?", sent.delivery)
    run("DELETE FROM events WHERE id = ?", row.id)
    const again = await webhook({ repo: "example/copied-first", number: sent.number, delivery: sent.delivery })
    await ticks(2)
    Object.assign(f, {
      copied: typeof copied.id === "number",
      stored: again.answer.stored,
      events: rows("SELECT id FROM observation_events WHERE dedup_key = ?", sent.delivery).map((r) => r.id === copied.id),
      numbers: bodies("/copied-first").map((b) => b.number === sent.number),
      statuses: statuses(hook.id),
    })
    retire(hook.id)
  },

  async old(f) {
    const COUNT = 5000
    const hook = await addHook(issueHook("old", "/old/ok"))
    const late = await addHook(issueHook("old-day", "/old-day/ok"))
    run("UPDATE hooks SET active_since = ? WHERE id = ?", Date.now() - 2 * DAY, late.id)
    const insert = (delivery: string, number: number, receivedAt: number, repo: string) =>
      db()
        .prepare("INSERT INTO events (delivery_id, event, action, account, repo, number, kind, title, state, actor, received_at, payload, payload_bytes) VALUES (?, 'issues', 'opened', 'example', ?, ?, 'issue', '昔', 'open', 'example', ?, ?, 0)")
        .run(delivery, repo, number, receivedAt, JSON.stringify({ repository: { full_name: repo }, issue: { number } }))
    db().transaction(() => {
      insert("old-day", 1, Date.now() - 25 * HOUR, "example/old-day")
      // 初めの10件は、もう片方の Hook を有効にした時刻より後になる。有効にした時刻を Hook ごとに見ないと動く。残りは、どの Hook の時刻よりも前なので読まれない
      for (let i = 1; i <= COUNT; i++) insert(`old-${i}`, i, Date.now() - (i <= 10 ? HOUR : 10 * DAY) + i, "example/old")
    })()
    const range = one("SELECT min(id) AS lo, max(id) AS hi FROM events WHERE delivery_id LIKE 'old-%'")
    await copyEvents(range.lo, range.lo)
    await copyEvents(range.lo + 1, range.hi)
    f.copied = one("SELECT count(*) AS n FROM observation_events WHERE dedup_key LIKE 'old-%'").n
    f.newest = one("SELECT max(id) AS id FROM observation_events").id
    await ticks(2)
    f.position = Number(one("SELECT position FROM jobs WHERE name = 'dispatch'").position)
    f.statuses = statuses(hook.id)
    f.dayStatuses = statuses(late.id)
    f.calls = calls("/old").length + calls("/old-day").length
    await webhook({ repo: "example/old" })
    const expired = executions(late.id)[0]
    const retried = await api("POST", `/api/executions/${encodeURIComponent(expired?.id ?? "none")}/retry`)
    await settle(hook.id, late.id)
    f.after = { fresh: calls("/old").length, retried: retried.status < 300, day: calls("/old-day").length }
    retire(hook.id, late.id)
  },

  async overlap(f) {
    const hook = await addHook(issueHook("overlap", "/overlap/ok"))
    const sent: number[] = []
    await Promise.all([...Array.from({ length: 20 }, () => webhook({ repo: "example/overlap" }).then((w) => void sent.push(w.number))), ...Array.from({ length: 5 }, tick)])
    // 新しい Event が無いと、重ねた tick は判定で競わない。1回だけでは重ならずに終わることがあるので、4回くり返す
    for (let i = 0; i < 4; i++) {
      await Promise.all(Array.from({ length: 3 }, () => webhook({ repo: "example/overlap" }).then((w) => void sent.push(w.number))))
      await Promise.all([tick(), tick(), tick()])
    }
    await settle(hook.id)
    Object.assign(f, {
      sent: sent.sort((a, b) => a - b),
      arrived: bodies("/overlap").map((b) => b.number).sort((a, b) => a - b),
      keys: new Set(calls("/overlap").map((c) => c.headers["idempotency-key"])).size,
      executions: executions(hook.id).map((e) => [e.status, e.attempts]),
    })
    retire(hook.id)
  },

  async limited(f) {
    const hook = await addHook(issueHook("limited", "/limited/limit-once"))
    await webhook({ repo: "example/limited" })
    await webhook({ repo: "example/limited" })
    const at = Date.now()
    await tick()
    const held = hookRow(hook.id)
    f.held = {
      calls: calls("/limited").length,
      pausedFor: held.paused_until - at,
      failures: held.consecutive_failures,
      executions: executions(hook.id).map((e) => ({ status: e.status, attempts: e.attempts, waits: e.due_at === held.paused_until })),
      shown: Date.parse((await must("GET", `/api/hooks/${hook.id}`)).hook.pausedUntil) === held.paused_until,
    }
    await webhook({ repo: "example/limited" })
    await ticks(2)
    f.still = { calls: calls("/limited").length, executions: executions(hook.id).map((e) => [e.status, e.due_at === held.paused_until]) }
    run("UPDATE hooks SET paused_until = ? WHERE id = ?", Date.now() - 1, hook.id)
    run("UPDATE executions SET due_at = ? WHERE hook_id = ? AND status = 'pending'", Date.now() - 1, hook.id)
    await settle(hook.id)
    const keys = calls("/limited").map((c) => c.headers["idempotency-key"])
    f.released = { calls: keys.length, keys: new Set(keys).size, sameKey: keys.filter((k) => k === keys[0]).length, executions: executions(hook.id).map((e) => [e.status, e.attempts]), enabled: hookRow(hook.id).enabled }
    retire(hook.id)

    const resumed = await addHook(issueHook("resumed", "/resumed/limit-once"))
    await webhook({ repo: "example/resumed", title: "止まる前" })
    await tick()
    const paused = hookRow(resumed.id).paused_until
    await patch(resumed.id, { enabled: false })
    await patch(resumed.id, { enabled: true })
    f.resumed = { wasPaused: typeof paused, paused: hookRow(resumed.id).paused_until }
    await webhook({ repo: "example/resumed", title: "戻した後" })
    await ticks(2)
    Object.assign(f.resumed, { texts: bodies("/resumed").map((b) => b.text), statuses: executions(resumed.id).map((e) => e.status) })
    retire(resumed.id)
  },

  async failing(f) {
    const down = await addHook(issueHook("failing", "/failing/s502"))
    const redirect = await addHook(issueHook("failing", "/failing/redirect"))
    const bare = await addHook(issueHook("failing", "/failing/ok", {}, { target: "bare" }))
    const absent = await addHook(issueHook("failing", "/failing/{{event.payload.issue.milestone.title}}/ok"))
    await webhook({ repo: "example/failing" })
    const step = async () => {
      const before = calls("/failing/s502").length
      await tick()
      const [e] = executions(down.id)
      return { calls: calls("/failing/s502").length - before, status: e?.status, code: e?.error_code, attempts: e?.attempts, waits: e?.status === "pending" ? e.due_at - e.updated_at : null }
    }
    const advance = () => run("UPDATE executions SET due_at = ? WHERE hook_id = ? AND status = 'pending'", Date.now() - 1, down.id)
    f.steps = [await step(), await step()]
    advance()
    f.steps.push(await step(), await step())
    advance()
    f.steps.push(await step())
    run("UPDATE executions SET due_at = ? WHERE hook_id = ?", Date.now() - 1, down.id)
    f.steps.push(await step())
    f.keys = new Set(calls("/failing/s502").map((c) => c.headers["idempotency-key"])).size
    f.hook = { enabled: hookRow(down.id).enabled, failures: hookRow(down.id).consecutive_failures }
    f.redirect = { calls: calls("/failing/redirect").length, landed: calls("/landed").length, statuses: statuses(redirect.id) }
    f.bare = { calls: calls("/failing/ok").length, statuses: statuses(bare.id) }
    f.absent = { statuses: statuses(absent.id), request: executions(absent.id)[0]?.request ?? null, failures: hookRow(absent.id).consecutive_failures }
    retire(down.id, redirect.id, bare.id, absent.id)
  },

  async late(f) {
    const hook = await addHook(issueHook("late", "/late/late"))
    await webhook({ repo: "example/late" })
    const at = Date.now()
    await tick()
    const [e] = executions(hook.id)
    Object.assign(f, { took: Date.now() - at, calls: calls("/late").length, status: e?.status, code: e?.error_code, attempts: e?.attempts })
    retire(hook.id)
  },

  async stop(f) {
    const notify = await addHook(notifyHook("/stopped/ok"))
    const notified = (hookId: string) => bodies("/stopped").filter((b) => b.hookId === hookId)
    const stopEvents = (hookId: string) => rows("SELECT source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth FROM observation_events WHERE resource_id = ?", `hook:${hookId}`)

    const denied = await addHook(issueHook("stop-denied", "/denied/s401"))
    for (let i = 0; i < 5; i++) await webhook({ repo: "example/stop-denied" })
    await settle(denied.id)
    await ticks(3)
    await webhook({ repo: "example/stop-denied" })
    await ticks(2)
    f.denied = {
      calls: calls("/denied").length,
      keys: new Set(calls("/denied").map((c) => c.headers["idempotency-key"])).size,
      statuses: statuses(denied.id),
      row: hookRow(denied.id),
      shown: (await must("GET", `/api/hooks/${denied.id}`)).hook,
      events: stopEvents(denied.id),
      third: executions(denied.id)[2]?.id,
      notified: notified(denied.id),
    }

    const hourly = await addHook(issueHook("stop-hourly", "/hourly/ok", { policy: { maxPerHour: 2 } }))
    for (let i = 0; i < 4; i++) await webhook({ repo: "example/stop-hourly" })
    await settle(hourly.id)
    await ticks(3)
    f.hourly = { calls: calls("/hourly").length, statuses: statuses(hourly.id), enabled: hookRow(hourly.id).enabled, reason: hookRow(hourly.id).stopped_reason, events: stopEvents(hourly.id).map((e) => JSON.parse(e.after)), notified: notified(hourly.id) }

    const manual = await addHook(issueHook("stop-manual", "/manual/ok"))
    await patch(manual.id, { enabled: false })
    await ticks(2)
    f.manual = { events: stopEvents(manual.id).length, notified: notified(manual.id).length, reason: hookRow(manual.id).stopped_reason }

    const restarted = await patch(denied.id, { enabled: true })
    await ticks(2)
    f.restarted = { enabled: restarted.enabled, failures: hookRow(denied.id).consecutive_failures, reason: hookRow(denied.id).stopped_reason, calls: calls("/denied").length }
    f.all = { notifyCalls: calls("/stopped").length, notifyEnabled: hookRow(notify.id).enabled }
    retire(notify.id, denied.id, hourly.id, manual.id)
  },

  async delay(f) {
    const definition = issueHook("delay", "/delay/ok", {
      trigger: { event: "github.issue.created", delayMinutes: 4320 },
      conditions: [repoIs("example/delay"), { path: "resource.state", op: "eq", value: "open" }, { path: "resource.detail.assignees", op: "empty" }],
    })
    const hook = await addHook(definition)
    const left = await webhook({ repo: "example/delay", title: "誰もいない" })
    const taken = await webhook({ repo: "example/delay", title: "担当が付く" })
    await webhook({ repo: "example/elsewhere" })
    await tick()
    f.waiting = executions(hook.id).map((e) => {
      const { received_at } = one("SELECT received_at FROM observation_events WHERE id = ?", e.event_id)
      return { status: e.status, request: e.request, waits: e.due_at - received_at, lives: e.expires_at - received_at }
    })
    await webhook({ repo: "example/delay", action: "assigned", number: taken.number, title: "担当が付く", assignees: ["example"] })
    await patch(hook.id, { definition: { ...definition, action: { ...definition.action, path: "/delay-v2/ok" } } })
    await tick()
    f.early = { calls: calls("/delay").length, statuses: statuses(hook.id) }
    run("UPDATE executions SET due_at = ? WHERE hook_id = ? AND status = 'waiting'", Date.now() - 1, hook.id)
    await settle(hook.id)
    f.due = { statuses: statuses(hook.id), numbers: bodies("/delay").map((b) => b.number === left.number), v2: calls("/delay-v2").length }
    retire(hook.id)
  },

  // 宛先 guarded は設定で承認が要る。その Hook に policy.approval を書くと、retry が宛先の一覧を見なくても承認待ちに戻るので書かない
  async approval(f) {
    const hook = await addHook(issueHook("approval", "/approval/ok", {}, { target: "guarded" }))
    const ask = async (title: string): Promise<string> => {
      const { eventId } = await webhook({ repo: "example/approval", title })
      await ticks(3)
      return `${hook.id}:${eventId}`
    }
    const state = (id: string) => one("SELECT status, approval, error_code, attempts FROM executions WHERE id = ?", id)
    const path = (id: string) => `/api/interventions/${encodeURIComponent(`${id}:approval`)}`
    const shown = async (id: string): Promise<Row> => (await must("GET", path(id))).intervention
    const listed = async () => ((await must("GET", "/api/interventions")).interventions as Row[]).map((i) => i.executionId)
    const respond = async (id: string, decision: string, text: string) => {
      const { status, body } = await api("POST", `${path(id)}/respond`, { decision, text })
      const { intervention: i } = body
      return { http: status, status: i?.status, decision: i?.decision, text: i?.text, respondedBy: i?.respondedBy }
    }

    const first = await ask(`承認 "引用符" と \\ と {"a":1}`)
    f.asked = { id: first, calls: calls("/approval").length, execution: state(first), listed: await listed(), shown: await shown(first) }
    f.approved = { answer: await respond(first, "approve", "送ってよい"), again: await respond(first, "reject", "後の人"), calls: calls("/approval").length }
    await ticks(3)
    f.sent = { calls: calls("/approval"), execution: state(first) }

    const second = await ask("断る")
    f.rejected = { answer: await respond(second, "reject", "送らない") }
    await ticks(3)
    Object.assign(f.rejected, { execution: state(second), calls: calls("/approval").length })

    const third = await ask("答えの無いまま止める")
    await patch(hook.id, { enabled: false })
    f.stopped = { id: third, execution: state(third), shown: (await shown(third)).status, listed: await listed() }
    await patch(hook.id, { enabled: true })
    const retried = await api("POST", `/api/executions/${encodeURIComponent(third)}/retry`)
    await ticks(3)
    f.retried = { http: retried.status, execution: state(third), shown: (await shown(third)).status, listed: await listed(), calls: calls("/approval").length }
    retire(hook.id)
  },

  async cooldown(f) {
    const hook = await addHook(issueHook("cooldown", "/cooldown/ok", { trigger: { event: "github.issue.labeled" }, policy: { maxPerHour: 100, cooldownMinutes: 60 } }))
    // delivery にはラベルが入る。同じ issue でもラベルを変えれば、別の Event になる
    const labeled = (label: string, title: string, number?: number) => webhook({ repo: "example/cooldown", action: "labeled", label, title, number })
    const first = await labeled("one", "1件目")
    await ticks(2)
    await labeled("two", "2件目", first.number)
    await ticks(2)
    Object.assign(f, {
      number: first.number,
      sent: bodies("/cooldown").map((b) => b.text),
      statuses: statuses(hook.id),
      resources: rows("SELECT o.resource_id FROM executions e JOIN observation_events o ON o.id = e.event_id WHERE e.hook_id = ?", hook.id).map((r) => r.resource_id),
    })
    retire(hook.id)
  },

  async schedule(f) {
    const body = { at: "{{event.payload.scheduledAt}}", hook: "{{event.payload.hookId}}" }
    const timed = (name: string, cron: string, timezone?: string) => ({ ...issueHook(name, `/${name}/ok`, { trigger: { schedule: { cron, ...(timezone && { timezone }) } }, conditions: [] }), action: { ...issueHook(name, `/${name}/ok`).action, body } })
    f.refused = {
      noZone: refusal(await api("POST", "/api/hooks", { definition: timed("schedule", "0 9 * * 1-5") })),
      tooOften: refusal(await api("POST", "/api/hooks", { definition: timed("schedule", "* * * * *", "UTC") })),
    }
    const hook = await addHook(timed("schedule", "0 9 * * 1-5", "Asia/Tokyo"))
    const other = await addHook(timed("schedule-other", "0 0 1 1 *", "UTC"))
    const made = hookRow(hook.id)
    const events = () => rows("SELECT source, type, dedup_key, occurred_at, received_at, payload FROM observation_events WHERE source = 'schedule' ORDER BY id")
    await tick()
    f.first = { next: made.next_run_at, expected: nthWeekday(made.created_at), events: events().length, calls: calls("/schedule").length }
    const missed = Math.floor((Date.now() - 3 * DAY) / MINUTE) * MINUTE
    run("UPDATE hooks SET next_run_at = ? WHERE id = ?", missed, hook.id)
    await ticks(3)
    const written = events()
    f.fired = {
      hook: hook.id,
      missed,
      events: written,
      bodies: bodies("/schedule"),
      other: calls("/schedule-other").length,
      otherStatuses: statuses(other.id),
      statuses: statuses(hook.id),
      next: hookRow(hook.id).next_run_at,
      expected: nthWeekday(written[0]?.received_at ?? 0),
    }
    retire(hook.id, other.id)
  },

  async chain(f) {
    const hook = await addHook({ ...issueHook("chain", "/chain/ok", { trigger: { event: "verify.chain" }, conditions: [] }), action: { ...issueHook("chain", "/chain/ok").action, body: { n: "{{event.payload.n}}" } } })
    const send = (n: number, causedBy?: string) => api("POST", "/api/events", { type: "verify.chain", deduplicationKey: `chain-${n}`, payload: { n }, ...(causedBy && { causedBy }) })
    f.root = await send(0)
    f.duplicate = await send(0)
    let answered = 0
    for (let round = 0; round < 8; round++) {
      await tick()
      for (const call of calls("/chain").slice(answered)) {
        answered += 1
        await send(answered, call.headers["x-observation-execution"])
      }
    }
    f.events = rows("SELECT id, source, dedup_key, depth, cause_execution_id FROM observation_events WHERE type = 'verify.chain' ORDER BY id")
    f.executions = executions(hook.id).map((e) => ({ id: e.id, event_id: e.event_id, depth: e.depth, status: e.status, code: e.error_code }))
    f.calls = bodies("/chain").map((b) => b.n)
    f.refused = {
      reserved: (await api("POST", "/api/events", { type: "hook.stopped", deduplicationKey: "x-1" })).status,
      unknownCause: (await api("POST", "/api/events", { type: "verify.other", deduplicationKey: "x-2", causedBy: "h_none:1" })).status,
      source: (await api("POST", "/api/events", { type: "verify.other", deduplicationKey: "x-3", source: "github" })).status,
      noKey: (await api("POST", "/api/events", { type: "verify.other" })).status,
      notJson: (await api("POST", "/api/events", "{")).status,
      form: (await api("POST", "/api/events", "{}", { "content-type": "text/plain" })).status,
      crossSite: (await api("POST", "/api/events", { type: "verify.other", deduplicationKey: "x-4" }, { "sec-fetch-site": "cross-site" })).status,
    }
    const large = JSON.stringify({ type: "verify.other", deduplicationKey: "x-5", payload: { text: "a".repeat(257 * 1024) } })
    const chunked = await fetch(`${base}/api/events`, { method: "POST", headers: { "content-type": "application/json" }, body: new Blob([large]).stream() })
    f.tooLarge = [(await api("POST", "/api/events", large)).status, chunked.status]
    f.refusedRows = rows("SELECT 1 FROM observation_events WHERE dedup_key LIKE 'x-%'").length
    retire(hook.id)
  },

  async watch(f) {
    const hook = await addHook({ ...issueHook("watch", "/watched/ok", { trigger: { event: "watch.changed" }, conditions: [] }), action: { ...issueHook("watch", "/watched/ok").action, body: { resource: "{{event.resourceId}}", incidents: "{{event.payload.incidents}}" } } })
    const look = async (value: unknown) => {
      watchFile(value)
      run("UPDATE jobs SET next_at = 0, lease_until = NULL WHERE name = 'poll:watch:state'")
      const before = { fetched: calls("/watch.json").length, at: Date.now() }
      await tick()
      const job = one("SELECT position, next_at, failures, last_error FROM jobs WHERE name = 'poll:watch:state'")
      return {
        fetched: calls("/watch.json").length - before.fetched,
        events: rows("SELECT 1 FROM observation_events WHERE source = 'watch'").length,
        sent: bodies("/watched"),
        waits: job.next_at - before.at,
        failures: job.failures,
        error: job.last_error,
      }
    }
    const first = { incidents: [], at: "1" }
    f.start = rows("SELECT 1 FROM observation_events WHERE source = 'watch'").length
    f.steps = { first: await look(first), same: await look({ incidents: [], at: "2" }), changed: await look({ incidents: ["障害"], at: "3" }), kept: await look({ at: "4", incidents: ["障害"] }), back: await look({ incidents: [], at: "5" }) }
    f.keys = rows("SELECT type, dedup_key, resource_id FROM observation_events WHERE source = 'watch' ORDER BY id")
    f.resource = rows("SELECT source, type, external_id FROM resources WHERE id = 'watch:state'")
    f.authorization = calls("/watch.json").map((c) => c.headers.authorization)
    watchFile("壊れた形")
    run("UPDATE jobs SET next_at = 0 WHERE name = 'poll:watch:state'")
    await tick()
    const broken = one("SELECT failures, last_error, next_at FROM jobs WHERE name = 'poll:watch:state'")
    f.broken = { failures: broken.failures, error: typeof broken.last_error, events: rows("SELECT 1 FROM observation_events WHERE source = 'watch'").length }
    f.polls = ((await must("GET", "/api/hooks")).polls as Row[]).map((p) => [p.name, p.failures])
    watchFile(first)
    retire(hook.id)
  },

  // いまの経路と Hook に同じ webhook を届け、2つの偽の Yonabe が受けた要求を比べる。定義は設計11.1のまま
  async yonabe(f) {
    const hook = await addHook({
      name: "yonabeラベルでPRを頼む",
      trigger: { event: "github.issue.labeled" },
      conditions: [
        { path: "event.payload.label.name", op: "eq", value: "yonabe", ignoreCase: true },
        { path: "event.payload.sender.login", op: "in", value: ["example"], ignoreCase: true },
        { path: "event.payload.issue.state", op: "eq", value: "open" },
        { path: "event.payload.issue.pull_request", op: "exists", not: true },
      ],
      action: {
        type: "http",
        target: "yonabe",
        method: "POST",
        path: "/api/runs",
        headers: {
          "cf-access-client-id": "{{secret.clientId}}",
          "cf-access-client-secret": "{{secret.clientSecret}}",
          authorization: "Bearer {{secret.token}}",
          "accept-language": "ja",
          "idempotency-key": "{{event.deduplicationKey}}",
        },
        body: { repo: "{{event.payload.repository.full_name}}", issue: "{{event.payload.issue.number}}", source: "observation" },
        acceptStatus: [409],
      },
      policy: { maxPerHour: 10 },
    })
    const labeled = (repo: string, over: Partial<Issue> = {}) => webhook({ repo: `example/${repo}`, action: "labeled", label: "yonabe", ...over })
    const asked = [await labeled("yonabe"), await labeled("yonabe", { label: "Yonabe", sender: "Example" }), await labeled("yonabe-s409")].map((w) => w.delivery)
    const skipped = [await labeled("yonabe", { label: "bug" }), await labeled("yonabe", { sender: "someone" }), await labeled("yonabe", { state: "closed" }), await labeled("yonabe", { pull: true })].map((w) => w.delivery)
    await until("いまの経路の呼び出しが終わった状態", () => rows("SELECT 1 FROM yonabe_requests WHERE outcome = 'pending'").length === 0 && callsOf("now", "/api/runs").length >= asked.length)
    f.before = calls("/api/runs").length
    await settle(hook.id)
    const byKey = (list: Call[]) => list.map(({ at, ...call }) => call).sort((a, b) => a.headers["idempotency-key"].localeCompare(b.headers["idempotency-key"]))
    Object.assign(f, { asked: asked.sort(), skipped, now: byKey(callsOf("now", "/api/runs")), hook: byKey(calls("/api/runs")), executions: executions(hook.id).map((e) => [e.status, e.response_status]) })
    retire(hook.id)
  },

  async "event-crash:before"(f) {
    const hook = await addHook(issueHook("event-crash", "/event-crash/ok"))
    const sent = await webhook({ repo: "example/event-crash" })
    f.hook = hook.id
    f.number = sent.number
    f.before = { event: typeof sent.eventId, executions: executions(hook.id).length, calls: calls("/event-crash").length }
  },
  async "event-crash:after"(f) {
    f.restarted = { executions: executions(f.hook).length, calls: calls("/event-crash").length }
    await ticks(2)
    f.after = { numbers: bodies("/event-crash").map((b) => b.number === f.number), statuses: statuses(f.hook) }
    retire(f.hook)
  },

  async "core-gap:before"(f) {
    const hook = await addHook(issueHook("core-gap", "/core-gap/ok"))
    await tick()
    f.job = rows("SELECT 1 FROM jobs WHERE name = 'catchup:github'").length
    const sent = await webhook({ repo: "example/core-gap" })
    Object.assign(f, { hook: hook.id, number: sent.number, delivery: sent.delivery })
  },
  // 受けてから2分の待ちを過ぎた形にする。received_at を戻すので、Hook を有効にした時刻も同じだけ戻す
  "core-gap:down"(f) {
    run("DELETE FROM observation_events WHERE dedup_key = ?", f.delivery)
    run("UPDATE events SET received_at = received_at - ? WHERE delivery_id = ?", 3 * MINUTE, f.delivery)
    run("UPDATE hooks SET active_since = active_since - ? WHERE id = ?", 10 * MINUTE, f.hook)
    f.gap = { events: rows("SELECT 1 FROM events WHERE delivery_id = ?", f.delivery).length, core: rows("SELECT 1 FROM observation_events WHERE dedup_key = ?", f.delivery).length }
  },
  async "core-gap:after"(f) {
    const core = () => rows("SELECT type, before FROM observation_events WHERE dedup_key = ?", f.delivery)
    await tick()
    f.beforeDue = core().length
    for (let i = 0; i < 5 && core().length === 0; i++) {
      run("UPDATE jobs SET next_at = 0 WHERE name = 'catchup:github'")
      await tick()
    }
    await settle(f.hook)
    f.after = { core: core(), numbers: bodies("/core-gap").map((b) => b.number === f.number), statuses: statuses(f.hook) }
    retire(f.hook)
  },

  async "in-flight:before"(f) {
    const hook = await addHook(issueHook("in-flight", "/in-flight/hang-once"))
    const once = await addHook(issueHook("in-flight-once", "/in-flight-once/hang-once", { policy: { maxPerHour: 100, maxAttempts: 1 } }))
    await webhook({ repo: "example/in-flight" })
    await webhook({ repo: "example/in-flight" })
    await webhook({ repo: "example/in-flight-once" })
    Object.assign(f, { hook: hook.id, once: once.id })
    const sending = tick()
    sending.catch(() => {})
    await until("2つの宛先に届いた状態", () => calls("/in-flight").length === 1 && calls("/in-flight-once").length === 1)
    f.before = { statuses: statuses(hook.id), once: statuses(once.id), lease: executions(hook.id).map((e) => (e.lease_until === null ? null : e.lease_until - e.updated_at)) }
    save()
    writeFileSync(`${out}/ready`, "")
    // この要求をつないだまま、開発サーバーが落ちるのを待つ。先に切ると、Worker が要求の取り消しとして送信をやめうる
    f.cut = await sending.then(() => false, () => true)
  },
  async "in-flight:after"(f) {
    // 立て直しに時間がかかっても、持ち時間の残っている tick を必ず1回見る
    run("UPDATE executions SET lease_until = max(lease_until, ?) WHERE hook_id IN (?, ?) AND status = 'sending'", Date.now() + 20_000, f.hook, f.once)
    await ticks(2)
    f.held = { calls: calls("/in-flight").length, once: calls("/in-flight-once").length, statuses: statuses(f.hook), onceStatuses: statuses(f.once) }
    run("UPDATE executions SET lease_until = ? WHERE hook_id IN (?, ?) AND status = 'sending'", Date.now() - 1, f.hook, f.once)
    await settle(f.hook, f.once)
    await tick()
    f.after = { calls: calls("/in-flight").map((c) => ({ key: c.headers["idempotency-key"], raw: c.raw })), ids: executions(f.hook).map((e) => e.id), executions: executions(f.hook).map((e) => [e.status, e.attempts]), once: calls("/in-flight-once").length, onceStatuses: statuses(f.once), onceFailures: hookRow(f.once).consecutive_failures }
    retire(f.hook, f.once)
  },

  async "off:before"(f) {
    const hook = await addHook(issueHook("off", "/off/ok"))
    const first = await webhook({ repo: "example/off" })
    await tick()
    await must("POST", `/api/hooks/${hook.id}/run`, { eventId: first.eventId })
    await webhook({ repo: "example/off" })
    Object.assign(f, { hook: hook.id, before: calls("/off").length })
  },
  async "off:after"(f) {
    const state = () => JSON.stringify([rows("SELECT * FROM jobs ORDER BY name"), rows("SELECT * FROM hooks ORDER BY id"), executions(f.hook)])
    const before = state()
    const token = readFileSync(`${app}/.void/dev-trigger-token`, "utf8").trim()
    const tried = await fetch(`${base}/__void/scheduled`, { method: "POST", headers: { "content-type": "application/json", "x-void-dev-trigger": token }, body: JSON.stringify({ cron: "* * * * *", scheduledTime: Date.now() }) })
    f.after = { tick: tried.status, unchanged: state() === before, calls: calls("/off").length, statuses: statuses(f.hook), add: refusal(await api("POST", "/api/hooks", { definition: issueHook("off", "/off/ok") })) }
  },
  async "off:again"(f) {
    await settle(f.hook)
    await tick()
    f.again = { calls: calls("/off").length, keys: new Set(calls("/off").map((c) => c.headers["idempotency-key"])).size, statuses: statuses(f.hook) }
    retire(f.hook)
  },
}

function environment(dest: string, now: string): string {
  const targets = dest ? JSON.stringify({ dest: { origin: dest }, bare: { origin: dest }, yonabe: { origin: dest }, guarded: { origin: dest, approval: true } }) : ""
  const watches = dest === "" ? [] : [{ id: "state", target: "dest", path: "/watch.json", everyMinutes: 5, select: "incidents", headers: { authorization: "Bearer {{secret.token}}" } }]
  return [
    "DEV_NO_AUTH=1",
    `GITHUB_WEBHOOK_SECRET=${WEBHOOK_SECRET}`,
    `YONABE_URL=${now}`,
    `YONABE_ACCESS_CLIENT_ID=${SECRETS.yonabe.clientId}`,
    `YONABE_ACCESS_CLIENT_SECRET=${SECRETS.yonabe.clientSecret}`,
    `YONABE_API_TOKEN=${SECRETS.yonabe.token}`,
    `HOOK_TARGETS='${targets}'`,
    `HOOK_SECRETS='${JSON.stringify(SECRETS)}'`,
    `WATCHES='${JSON.stringify(watches)}'`,
  ].join("\n")
}

/** 全部の場面が終わり、サーバーを止めた後に、残った物を見る */
function finish(): void {
  const secrets = Object.values(SECRETS).flatMap((s) => Object.values(s))
  const tables = rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").map((r) => r.name as string)
  const leaks = tables.filter((table) => rows(`SELECT * FROM "${table}"`).some((row) => secrets.some((s) => JSON.stringify(row).includes(s))))
  const text = (file: string) => (existsSync(`${out}/${file}`) ? readFileSync(`${out}/${file}`, "utf8") : "")
  const devLog = text("dev.log")
  facts.end = {
    tables: tables.length,
    leaks: [...leaks, ...["api.jsonl", "webhook.jsonl", "dev.log"].filter((file) => secrets.some((s) => text(file).includes(s)))],
    delivered: secrets.map((s) => text("dest.jsonl").includes(s)),
    stageErrors: devLog.split("\n").filter((line) => /^(?:tick |core |yonabe )\S+: /.test(line)),
    stopLines: devLog.split("\n").filter((line) => /^hook h_\w+ を止めた/.test(line)).length,
    integrity: one("PRAGMA integrity_check").integrity_check,
  }
  db().exec(`VACUUM INTO '${out}/d1.sqlite'`)
}

if (scene === "init") watchFile({ incidents: [], at: "0" })
else if (scene === "env") console.log(environment(rest[0] ?? "", rest[1] ?? ""))
else if (scene === "finish") finish()
else {
  const name = scene.split(":")[0]
  const f = (facts[name] ??= { errors: [], parts: [] })
  const part = scenes[scene]
  try {
    if (part) await part(f)
    f.parts.push(scene)
  } catch (error) {
    f.errors.push(`${scene}: ${error instanceof Error ? error.message : String(error)}`)
    console.error(`${scene}: ${error instanceof Error ? error.stack : String(error)}`)
  }
  console.log(`${scene}: ${f.errors.length === 0 ? "流した" : "途中で止まった"}`)
}
save()
opened?.close()
process.exit(0)
