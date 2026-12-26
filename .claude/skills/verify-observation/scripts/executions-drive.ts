// executions-local.sh が場面ごとに呼ぶ。webhook、API、tick、人とトークンの答えを送り、起きたことを facts.json に書く。良し悪しは executions-check.ts が決める。
// 使い方: ACTION_AT=<偽の action> ACCESS_AT=<偽の Access> DEST_AT=<偽の宛先> bun executions-drive.ts <証拠の dir> <版の dir> <開発サーバーの URL か -> <場面>
import { readFileSync } from "node:fs"
import { accessHeaders, ACTIVE, addHook, api, app, base, callsOf, checkNow, clear, close, executions, facts, finish, hookRow, HOUR, must, one, out, patch, person, play, refusal, rest, retire, rows, run, scene, settle, statuses, tick, ticks, token, unread, until, webhook, WEBHOOK_SECRET, type Answer, type Facts, type Issue, type Row } from "./drive-lib"
import { readmeHook } from "./readme-json"

const { ACTION_AT = "", ACCESS_AT = "", DEST_AT = "" } = process.env
const AUD = "a".repeat(64)
const HOOK_CLIENT = "hook-client.access"
const READ_CLIENT = "read-client.access"
// 移す場面のほかは、この無い Hook の id を ACTION_HOOK に入れ、受け口の経路を動かさない
const NOBODY = "h_000000000000"
const SECRETS = {
  action: { clientId: "fake-client.access", clientSecret: "fake-client-secret", token: "yon_fake_token" },
  "action-answer": { clientId: "fake-client.access", clientSecret: "fake-client-secret", token: "yon_fake_answer" },
  notify: { token: "fake-notify-token" },
  guarded: { token: "fake-guarded-token" },
}

const { SENDS_PER_TICK, STOP_AFTER_FAILURES } = await import(`${app}/src/core/hooks/send.ts`)
const { CHECKS_PER_TICK } = await import(`${app}/src/core/hooks/track.ts`)

const ASK_ACTION = "actionラベルでPRを頼む"
const TELL_PERSON = "人の番を知らせる"
const TELL_STOP = "Hookが止まったら知らせる"
const TELL_PR = "PRができたら知らせる"
const SEND_ANSWER = "質問への答えで続きを頼む"

// executions-local.sh の --label が渡す、設定の action.label の名前。README の手順4の注記のとおり、Hook の条件の値もこの名前にする
const LABEL = process.env.DRIVE_LABEL || "action"
const readme = (name: string, hookId?: string): Record<string, any> => {
  const definition = readmeHook(name, hookId)
  if (name !== ASK_ACTION) return definition
  return { ...definition, conditions: definition.conditions.map((c: Record<string, unknown>) => (c.path === "event.payload.label.name" ? { ...c, value: LABEL } : c)) }
}

const label = (repo: string, over: Partial<Issue> = {}) => webhook({ repo: `example/${repo}`, action: "labeled", label: LABEL, ...over })

type Seen = { at: number; method: string; path: string; key: string | null; execution: string | null; hasAccessId: boolean; hasAccessSecret: boolean; bearer: boolean; lang: string | null; body: any }
const seen = (): Seen[] =>
  readFileSync(`${out}/action.jsonl`, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
const posts = (key: string) => seen().filter((c) => c.method === "POST" && c.path === "/api/runs" && c.key === key)
const postsTo = (repo: string) => seen().filter((c) => c.method === "POST" && c.body?.repo === `example/${repo}`)
const atAttr = async (path: string, selector: string, name: string): Promise<string | null> => {
  let value: string | null = null
  const res = await fetch(`${base}${path}`)
  if (res.status !== 200) throw new Error(`${path} が ${res.status}`)
  await new HTMLRewriter().on(selector, { element: (e) => void (value = e.getAttribute(name)) }).transform(res).text()
  return value
}
const runsOf = async (repo: string): Promise<Row[]> => ((await (await fetch(`${ACTION_AT}/api/runs?repo=example/${repo}`)).json()) as { runs: Row[] }).runs
const told = () => callsOf("dest", "/messages").map((c) => JSON.parse(c.raw))

/** 人かサービストークンとして、middleware の JWT の検査を通して呼ぶ。localhost と 127.0.0.1 のほかの Host では DEV_NO_AUTH が効かない */
async function as(claims: Row | null, method: string, path: string, body?: unknown): Promise<Answer> {
  return api(method, path, body, { host: "observation.localhost", ...(await accessHeaders(claims)) })
}
const respondPath = (id: string) => `/api/interventions/${encodeURIComponent(id)}/respond`
const shownAnswer = ({ status, body }: Answer) => ({ http: status, status: body?.intervention?.status ?? null, decision: body?.intervention?.decision ?? null, by: body?.intervention?.respondedBy ?? null })

const shown = async (id: string): Promise<Row> => (await must("GET", `/api/executions/${encodeURIComponent(id)}`)).execution
const stateOf = (id: string) => one("SELECT status, approval, error_code FROM executions WHERE id = ?", id)
const eventsFrom = (executionId: string, source = "execution"): Row[] =>
  rows("SELECT type, after, depth, resource_id FROM observation_events WHERE source = ? AND cause_execution_id = ? ORDER BY id", source, executionId).map((e) => ({ ...e, after: JSON.parse(e.after) }))

/** 仕事が終わるまで状態を読み、読むたびの runState を返す */
async function follow(hookId: string, id: string): Promise<string[]> {
  const states = [(await shown(id)).runState]
  for (let i = 0; i < 6 && unread(hookId) > 0; i++) {
    checkNow(hookId)
    await tick()
    states.push((await shown(id)).runState)
  }
  return states
}
const issueHook = (name: string, over: Row = {}) => ({
  name,
  trigger: { event: "github.issue.created" },
  conditions: [{ path: "event.payload.repository.full_name", op: "eq", value: `example/${name}` }],
  action: { type: "http", target: "guarded", method: "POST", path: `/${name}/ok`, headers: { authorization: "Bearer {{secret.token}}" }, body: { text: "{{event.after.title}}" } },
  policy: { maxPerHour: 100 },
  ...over,
})

type Page = { delivery: string; outcome: string; hook: string | null; state: string; run: string; result: string }
/** /item の action の表 */
async function page(repo: string, number: number): Promise<Page[]> {
  const found: Page[] = []
  const last = () => found[found.length - 1]
  const rowsOf = '[data-testid="action-requests"] tbody tr'
  const res = await fetch(`${base}/item?repo=example/${repo}&number=${number}`)
  if (res.status !== 200) throw new Error(`/item が ${res.status}`)
  await new HTMLRewriter()
    .on(rowsOf, { element: (e) => void found.push({ delivery: e.getAttribute("data-delivery") ?? "", outcome: e.getAttribute("data-outcome") ?? "", hook: e.getAttribute("data-hook"), state: e.getAttribute("data-run-state") ?? "", run: "", result: "" }) })
    .on(`${rowsOf} td:nth-child(3)`, { text: (t) => void (last().result += t.text) })
    .on(`${rowsOf} [data-testid="action-run"]`, { text: (t) => void (last().run += t.text) })
    .transform(res)
    .text()
  return found.map((p) => ({ ...p, result: p.result.replaceAll(/\s+/g, " ").trim(), run: p.run.trim().slice(0, p.run.trim().length - p.state.length) }))
}

const asked = (delivery: string) => one("SELECT outcome, run_id, http_status FROM action_requests WHERE delivery_id = ?", delivery)
const answered = (delivery: string) => until(`いまの経路が ${delivery} を書き終えた状態`, () => asked(delivery).outcome !== "pending")

/** 移す場面で付けたラベル。最後に、届いた要求と run の数を全部で数える */
function keep(f: Row, name: string, repo: string, sent: { delivery: string; number: number }): void {
  f.labels = { ...f.labels, [name]: { repo, number: sent.number, delivery: sent.delivery } }
}
async function count(f: Row): Promise<void> {
  f.counts = {}
  for (const [name, { repo, number, delivery }] of Object.entries(f.labels as Row)) f.counts[name] = { posts: posts(delivery).length, runs: (await runsOf(repo)).filter((r) => r.issue === number).length }
}

const scenes: Record<string, (f: Facts) => Promise<void>> = {
  async result(f) {
    const hook = await addHook(readme(ASK_ACTION))
    const { eventId, delivery, number } = await label("result-step")
    await settle(hook.id)
    const id = `${hook.id}:${eventId}`
    const first = await shown(id)
    const calls = posts(delivery)
    const states = await follow(hook.id, id)
    const before = eventsFrom(id)
    run("UPDATE executions SET check_at = NULL WHERE hook_id <> ?", hook.id)
    checkNow(hook.id)
    await ticks(2)
    Object.assign(f, {
      number,
      calls,
      wait: Date.parse(first.nextCheckAt) - Date.parse(first.finishedAt),
      states,
      execution: await shown(id),
      listed: (await must("GET", `/api/executions?hook=${hook.id}&runState=succeeded`)).executions.map((e: Row) => [e.id, e.runState, e.artifactUrls]),
      id,
      events: before,
      later: eventsFrom(id).length,
      reads: seen().filter((c) => c.method === "GET" && c.execution === id).length,
    })
    clear(hook.id)
  },

  async chain(f) {
    const first = await addHook(readme(ASK_ACTION))
    const other = await addHook({ ...readme(ASK_ACTION), name: "別の仕事", trigger: { event: "github.issue.created" }, conditions: [] })
    const second = await addHook(readme(TELL_PR, first.id))
    const { eventId, number } = await label("chain-done")
    const unrelated = await webhook({ repo: "example/chain-other-done" })
    await settle(first.id, other.id)
    checkNow(other.id)
    await follow(first.id, `${first.id}:${eventId}`)
    await settle(second.id)
    const sent = () => told().filter((m) => m.text.startsWith("PRができた"))
    const once = sent()
    await ticks(3)
    Object.assign(f, {
      number,
      once,
      later: sent().length,
      second: executions(second.id).map((e) => [e.depth, e.status]),
      source: rows("SELECT o.type, o.cause_execution_id AS cause FROM executions e JOIN observation_events o ON o.id = e.event_id WHERE e.hook_id = ?", second.id),
      first: `${first.id}:${eventId}`,
      unrelated: eventsFrom(`${other.id}:${unrelated.eventId}`).map((e) => e.type),
    })
    clear(first.id, other.id, second.id)
  },

  async question(f) {
    const ask = await addHook(readme(ASK_ACTION))
    const reply = await addHook(readme(SEND_ANSWER))
    const tell = await addHook(readme(TELL_PERSON))
    const { eventId } = await label("question-ask")
    const id = `${ask.id}:${eventId}`
    await settle(ask.id)
    const states = await follow(ask.id, id)
    await settle(tell.id)
    const listed = (await must("GET", "/api/interventions")).interventions.filter((i: Row) => i.executionId === id)
    const stopped = await shown(id)
    const question = `${id}:question`
    // 元になる Resource の無い Event でも、人の番の知らせが届くか
    const bare = await addHook({ ...issueHook("question-bare"), trigger: { event: "ci.deploy.asked" }, conditions: [], action: { ...issueHook("question-bare").action, body: { text: "{{event.type}}" } } })
    await must("POST", "/api/events", { type: "ci.deploy.asked", deduplicationKey: "question-bare" })
    await settle(bare.id)
    await settle(tell.id)
    const bareTold = told().filter((m) => m.detail?.hookId === bare.id).map((m) => m.text)
    const empty = await as(person("one@example.com"), "POST", respondPath(question), { decision: "answer" })
    const messagesTo = (runId: string) => seen().filter((c) => c.method === "POST" && c.path === `/api/runs/${runId}/messages`)
    const early = messagesTo(stopped.runId).length
    const given = await as(person("one@example.com"), "POST", respondPath(question), { decision: "answer", text: "B にする" })
    await settle(reply.id)
    const [next] = executions(reply.id)
    const resumed = await follow(reply.id, next.id)
    await ticks(2)
    const ended = await shown(next.id)
    Object.assign(f, {
      states,
      error: stopped.runError,
      listed: listed.map((i: Row) => ({ id: i.id, kind: i.kind, question: i.question, runId: i.runId })),
      id,
      runId: stopped.runId,
      told: told().filter((m) => m.detail?.executionId === id).map((m) => m.text.split(":")[0]),
      bareTold,
      empty: empty.status,
      early,
      given: shownAnswer(given),
      messages: messagesTo(stopped.runId),
      resumed,
      sameThread: ended.runUrl !== null && ended.runUrl === stopped.runUrl,
      artifacts: ended.artifactUrls,
      events: eventsFrom(next.id).map((e) => [e.type, e.depth]),
      replies: executions(reply.id).length,
    })
    clear(ask.id, reply.id, tell.id, bare.id)
  },

  async review(f) {
    const ask = await addHook({ ...readme(ASK_ACTION), policy: { maxPerHour: 20, review: true } })
    const after = await addHook({
      ...issueHook("review"),
      trigger: { event: "intervention.resolved" },
      conditions: [
        { path: "event.after.kind", op: "eq", value: "review" },
        { path: "event.after.decision", op: "eq", value: "approve" },
      ],
      action: { ...issueHook("review").action, target: "notify", body: { pr: "{{event.after.artifactUrls.0}}", text: "{{event.after.text}}" } },
    })
    const made = [await label("review-a-done"), await label("review-b-done")].map((w) => `${ask.id}:${w.eventId}`)
    await settle(ask.id)
    for (const id of made) await follow(ask.id, id)
    const listed = (await must("GET", "/api/interventions")).interventions.filter((i: Row) => made.includes(i.executionId))
    const answers = [
      shownAnswer(await as(person("one@example.com"), "POST", respondPath(`${made[0]}:review`), { decision: "approve", text: "見た" })),
      shownAnswer(await as(person("one@example.com"), "POST", respondPath(`${made[1]}:review`), { decision: "reject" })),
    ]
    await settle(after.id)
    await ticks(2)
    Object.assign(f, { made, listed: listed.map((i: Row) => [i.executionId, i.kind, i.artifactUrls.length]), answers, calls: callsOf("dest", "/review").map((c) => JSON.parse(c.raw)) })
    clear(ask.id, after.id)
  },

  // 待つ処理は delayMinutes の待ち。1時間後の tick は、承認待ちの行と介入の時刻を1時間戻して作る（設計の付録B）
  async recheck(f) {
    const hook = await addHook(issueHook("recheck", { trigger: { event: "github.issue.created", delayMinutes: 1 }, conditions: [...issueHook("recheck").conditions, { path: "resource.state", op: "eq", value: "open" }] }))
    const open = await webhook({ repo: "example/recheck", title: "開いたまま" })
    const closed = await webhook({ repo: "example/recheck", title: "待つ間に閉じる" })
    await ticks(2)
    const [a, b] = [open, closed].map((w) => `${hook.id}:${w.eventId}`)
    f.delayed = [stateOf(a), stateOf(b)]
    await webhook({ repo: "example/recheck", number: closed.number, action: "closed", state: "closed", title: "待つ間に閉じる" })
    run("UPDATE executions SET due_at = ? WHERE hook_id = ? AND status = 'waiting'", Date.now() - 1, hook.id)
    await tick()
    f.rechecked = [stateOf(a), stateOf(b)]
    run("UPDATE executions SET due_at = due_at - ?, expires_at = expires_at - ? WHERE id = ?", HOUR, HOUR, a)
    run("UPDATE interventions SET expires_at = expires_at - ?, created_at = created_at - ? WHERE execution_id = ?", HOUR, HOUR, a)
    const row = () => ({ execution: one("SELECT * FROM executions WHERE id = ?", a), asked: rows("SELECT * FROM interventions WHERE execution_id = ?", a), events: eventsFrom(a, "intervention").length })
    const kept = row()
    await ticks(2)
    const calls = () => callsOf("dest", "/recheck").map((c) => JSON.parse(c.raw).text)
    f.hourLater = { unchanged: JSON.stringify(row()) === JSON.stringify(kept), asked: kept.asked.length, events: kept.events, calls: calls().length }
    f.answer = shownAnswer(await as(person("one@example.com"), "POST", respondPath(`${a}:approval`), { decision: "approve" }))
    await tick()
    f.sent = calls()
    await ticks(3)
    f.later = { calls: calls(), states: [stateOf(a), stateOf(b)] }
    clear(hook.id)
  },

  // どちらが先に通るかは決められないので、両方の勝ちが出るまで、先に送る側を入れ替えて繰り返す
  async race(f) {
    const hook = await addHook(issueHook("race"))
    const calls = () => callsOf("dest", "/race").length
    f.rounds = []
    for (let i = 0; i < 12 && new Set(f.rounds.map((r: Row) => r.winner.decision)).size < 2; i++) {
      const { eventId } = await webhook({ repo: "example/race" })
      await settle(hook.id)
      const id = `${hook.id}:${eventId}`
      const before = calls()
      const path = respondPath(`${id}:approval`)
      const asks = [
        { email: "one@example.com", decision: "approve" },
        { email: "two@example.com", decision: "reject" },
      ]
      if (i % 2 === 1) asks.reverse()
      const answers = (await Promise.all(asks.map((a) => as(person(a.email), "POST", path, { decision: a.decision, text: a.email })))).map(shownAnswer)
      const at = answers.findIndex((a) => a.http === 200)
      await settle(hook.id)
      await tick()
      const sent = calls() - before
      const third = shownAnswer(await as(person("three@example.com"), "POST", path, { decision: "approve" }))
      await ticks(2)
      f.rounds.push({
        winner: { decision: asks[at]?.decision ?? null, by: asks[at]?.email ?? null },
        codes: answers.map((a) => a.http).sort(),
        loser: answers[1 - at] ?? null,
        third,
        resolved: eventsFrom(id, "intervention").filter((e) => e.type === "intervention.resolved").map((e) => e.after.decision),
        sent,
        later: calls() - before,
        execution: stateOf(id),
      })
    }
    clear(hook.id)
  },

  async access(f) {
    const own = { ...issueHook("access"), action: { ...issueHook("access").action, target: "notify" }, policy: { maxPerHour: 100, approval: true } }
    const hook = await addHook(own)
    const { eventId } = await webhook({ repo: "example/access" })
    await settle(hook.id)
    const id = `${hook.id}:${eventId}`
    const callers: Record<string, Row | null> = { none: null, read: token(READ_CLIENT), hook: token(HOOK_CLIENT), other: token("other-client.access"), person: person("one@example.com") }
    f.list = {}
    for (const [name, claims] of Object.entries(callers)) f.list[name] = (await as(claims, "GET", "/api/interventions")).status
    f.respond = {}
    for (const name of ["none", "read", "hook", "other"]) f.respond[name] = (await as(callers[name], "POST", respondPath(`${id}:approval`), { decision: "approve" })).status
    const { approval: _, ...open } = own.policy
    f.unlock = refusal(await as(callers.hook, "PATCH", `/api/hooks/${hook.id}`, { version: 1, definition: { ...own, policy: open } })).status
    // 宛先の approval は、別の Hook を作っても外せない
    const made = await as(callers.hook, "POST", "/api/hooks", { definition: { ...issueHook("access-guarded"), policy: { maxPerHour: 100, approval: false } }, enabled: true })
    const guarded = await webhook({ repo: "example/access-guarded" })
    await ticks(3)
    f.waiting = { own: stateOf(id), guarded: stateOf(`${made.body.hook?.id}:${guarded.eventId}`), calls: callsOf("dest", "/access").length + callsOf("dest", "/access-guarded").length }
    f.person = shownAnswer(await as(callers.person, "POST", respondPath(`${id}:approval`), { decision: "approve" }))
    await settle(hook.id)
    f.calls = [callsOf("dest", "/access").length, callsOf("dest", "/access-guarded").length]
    clear(hook.id, made.body.hook.id)
  },

  async limits(f) {
    const total = Math.max(SENDS_PER_TICK, CHECKS_PER_TICK) + 2
    const hook = await addHook({ ...readme(ASK_ACTION), policy: { maxPerHour: total * 2 } })
    const made = []
    for (let i = 0; i < total; i++) made.push(await label("limits-done"))
    const reads = () => seen().filter((c) => c.method === "GET" && c.execution?.startsWith(`${hook.id}:`)).length
    const perTick = async (value: () => number): Promise<number[]> => {
      const counts: number[] = []
      for (let i = 0; i < 12 && value() < total; i++) {
        const before = value()
        await tick()
        counts.push(value() - before)
      }
      return counts.filter((n, i) => n > 0 || counts.slice(0, i).some((m) => m > 0))
    }
    const sends = await perTick(() => postsTo("limits-done").length)
    checkNow(hook.id)
    const checks = await perTick(reads)
    await ticks(2)
    Object.assign(f, {
      total,
      sendsPerTick: SENDS_PER_TICK,
      checksPerTick: CHECKS_PER_TICK,
      sends,
      checks,
      later: postsTo("limits-done").length,
      keys: new Set(postsTo("limits-done").map((c) => c.key)).size,
      runs: (await runsOf("limits-done")).length,
      events: made.map((w) => eventsFrom(`${hook.id}:${w.eventId}`).map((e) => e.type)),
    })
    clear(hook.id)
  },

  async runfail(f) {
    const tell = await addHook(readme(TELL_STOP))
    const expiredPath = "/runfail-expired/ok"
    const tellExpired = await addHook({
      name: "期限切れを知らせる",
      trigger: { event: "execution.expired" },
      conditions: [],
      action: { type: "http", target: "notify", method: "POST", path: expiredPath, headers: { authorization: "Bearer {{secret.token}}" }, body: { hookName: "{{event.after.hookName}}", status: "{{event.after.status}}", count: "{{event.after.count}}" } },
      policy: { maxPerHour: 50 },
    })
    const asking = readme(ASK_ACTION)
    const hook = await addHook({ ...asking, name: "runfail", policy: { ...asking.policy, stopOnRunFailures: true } })
    const seq: Row[] = []
    const failures: Row[] = []
    for (const mode of ["fail", "fail", "done", "fail", "fail", "fail"]) {
      const { eventId } = await label(`runfail-${mode}`)
      await settle(hook.id)
      const id = `${hook.id}:${eventId}`
      await follow(hook.id, id)
      const row = hookRow(hook.id)
      seq.push({ mode, runState: (await shown(id)).runState, failures: row.consecutive_failures, enabled: row.enabled })
      const listed = (await must("GET", `/api/executions?hook=${hook.id}`)).executions.find((e: Row) => e.id === id)
      for (const e of [listed, await shown(id)]) failures.push({ mode, resource: e.resource, hookName: e.hookName, code: e.runErrorCode, retryAt: e.retryAt })
    }
    await settle(tell.id)
    await ticks(2)
    const after = await label("runfail-fail")
    const shownHook = (await must("GET", `/api/hooks/${hook.id}`)).hook
    const stopped = rows("SELECT after FROM observation_events WHERE type = 'hook.stopped' AND resource_id = ?", `hook:${hook.id}`).map((e) => JSON.parse(e.after))
    const lastId = executions(hook.id).at(-1)?.id

    const slow = await addHook({
      name: "runfail-429",
      trigger: { event: "github.issue.created" },
      conditions: [{ path: "event.payload.repository.full_name", op: "eq", value: "example/runfail-429" }],
      action: { type: "http", target: "notify", method: "POST", path: "/runfail/s429", headers: { authorization: "Bearer {{secret.token}}" }, body: { text: "{{event.after.title}}" } },
      policy: { maxPerHour: 10 },
    })
    const opened = await webhook({ repo: "example/runfail-429" })
    await tick()
    const limited = statuses(slow.id)
    // 24時間を待つ代わりに、期限を過ぎた行にする
    run(`UPDATE executions SET due_at = ?1, expires_at = ?1 WHERE hook_id = ?2 AND ${ACTIVE}`, Date.now() - 1, slow.id)
    await tick()
    await settle(tellExpired.id)
    await ticks(2)
    const slowId = `${slow.id}:${opened.eventId}`

    const OLD = 60
    const old = await addHook({
      name: "runfail-old",
      trigger: { event: "runfail.old" },
      conditions: [],
      action: { type: "http", target: "notify", method: "POST", path: "/runfail-old/ok", headers: { authorization: "Bearer {{secret.token}}" }, body: { type: "{{event.type}}" } },
    })
    // Hook を有効にしたまま Cron が25時間止まっていた代わりに、時刻をさかのぼらせる
    const longAgo = Date.now() - 25 * 3_600_000
    run("UPDATE hooks SET active_since = ? WHERE id = ?", longAgo - 1, old.id)
    run(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2) INSERT INTO observation_events (source, type, dedup_key, resource_id, occurred_at, received_at) SELECT 'push', 'runfail.old', 'runfail-old-' || i, 'push:' || i, ?1, ?1 FROM n",
      longAgo,
      OLD,
    )
    const heldRows = () => rows("SELECT position FROM jobs WHERE name = ?", `expired:${old.id}`).map((j) => JSON.parse(j.position).count)
    const oldEvents = () => rows("SELECT resource_id, depth, after FROM observation_events WHERE type = 'execution.expired' AND json_extract(after, '$.hookId') = ?", old.id).map((e) => ({ resource: e.resource_id, depth: e.depth, count: JSON.parse(e.after).count, last: JSON.parse(e.after).executionId }))
    await tick()
    const halfway = { held: heldRows(), events: oldEvents().length }
    await tick()
    const finished = { held: heldRows(), events: oldEvents() }
    await settle(tellExpired.id)
    await ticks(2)
    Object.assign(f, {
      seq,
      failures,
      row: (({ enabled, consecutive_failures, stopped_reason }) => ({ enabled, consecutive_failures, stopped_reason }))(hookRow(hook.id)),
      api: { enabled: shownHook.enabled, stoppedReason: shownHook.stoppedReason, consecutiveFailures: shownHook.consecutiveFailures },
      stopped: stopped.map(({ reason, consecutiveFailures, executionId, errorCode, name }) => ({ reason, consecutiveFailures, executionId, errorCode, name })),
      lastId,
      afterStop: { label: after.eventId !== null, made: executions(hook.id).length },
      told: told().filter((m) => typeof m.text === "string" && m.text.startsWith("Hookが止まった") && m.hookId === hook.id).map((m) => m.text),
      screen: { list: await atAttr("/hooks", `tr[data-id="${hook.id}"]`, "data-state"), detail: await atAttr(`/hooks/${hook.id}`, '[data-testid="stopped"]', "data-reason") },
      expired: {
        limited,
        statuses: statuses(slow.id),
        events: eventsFrom(slowId).map((e) => ({ type: e.type, depth: e.depth, status: e.after.status, hookName: e.after.hookName, responseStatus: e.after.responseStatus })),
        failedEvents: rows("SELECT 1 FROM observation_events WHERE type = 'execution.failed' AND cause_execution_id = ?", slowId).length,
        told: callsOf("dest", expiredPath).map((c) => JSON.parse(c.raw)),
      },
      old: { halfway, finished, lastId: executions(old.id).at(-1)?.id, statuses: [...new Set(statuses(old.id))], made: executions(old.id).length, sent: callsOf("dest", "/runfail-old/ok").length },
    })
    clear(hook.id, tell.id, tellExpired.id, slow.id, old.id)
  },

  async "move:now"(f) {
    const first = await label("move")
    keep(f, "now", "move", first)
    const stranger = await label("move", { sender: "someone" })
    await answered(first.delivery)
    const hook = await addHook(readme(ASK_ACTION), false)
    f.hook = hook.id
    f.tells = [(await addHook(readme(TELL_PERSON))).id, (await addHook(readme(TELL_STOP))).id]
    const { results } = await must("POST", `/api/hooks/${hook.id}/test`, {})
    const tried = (id: number | null) => results.find((r: Row) => r.eventId === id)?.evaluation.matched ?? null
    f.tried = [tried(first.eventId), tried(stranger.eventId)]
    await ticks(2)
    f.now = { request: posts(first.delivery), rows: asked(first.delivery), executions: executions(hook.id).length, stranger: posts(stranger.delivery).length }
  },

  async "move:both"(f) {
    keep(f, "beforeEnable", "move", await label("move"))
    await patch(f.hook, { enabled: true })
    const both = await label("move")
    keep(f, "both", "move", both)
    await answered(both.delivery)
    await settle(f.hook)
    const [latest] = (await must("GET", `/api/executions?hook=${f.hook}`)).executions
    f.both = { status: latest.status, responseStatus: latest.responseStatus, runId: latest.runId, page: await page("move", both.number) }

    // いまの経路の応答を待たずに tick を呼び、2つの要求を重ねる
    const overlap = await label("move-slow")
    keep(f, "overlap", "move-slow", overlap)
    await until("いまの経路の要求が届いた状態", () => posts(overlap.delivery).length > 0)
    f.overlapping = asked(overlap.delivery).outcome
    await settle(f.hook)
    await answered(overlap.delivery)

    // 動いている run のある issue に、もう一度ラベルを付ける
    const again = await label("move", { number: both.number, delivery: "move-both-again" })
    await answered(again.delivery)
    await settle(f.hook)
    f.again = { posts: posts(again.delivery).length, rows: asked(again.delivery), runs: (await runsOf("move")).filter((r) => r.issue === both.number).length }

    const edge = await label("move")
    keep(f, "beforeHookOnly", "move", edge)
    await answered(edge.delivery)
    const cut = await label("move-cut")
    keep(f, "cut", "move-cut", cut)
    await until("いまの経路の要求が届いた状態", () => posts(cut.delivery).length > 0)
    f.cut = { ...cut, before: asked(cut.delivery).outcome }
  },

  async "move:hook"(f) {
    f.cut.restarted = asked(f.cut.delivery).outcome
    await settle(f.hook)
    f.cut.page = await page("move-cut", f.cut.number)

    const only = await label("move")
    keep(f, "hookOnly", "move", only)
    const stranger = await label("move", { sender: "someone" })
    const waiting = await page("move", only.number)
    const before = posts(only.delivery).length
    await settle(f.hook)
    f.only = { waiting, before, request: posts(only.delivery), run: (await runsOf("move")).find((r) => r.issue === only.number)?.id ?? null, page: await page("move", only.number), stranger: [posts(stranger.delivery).length, asked(stranger.delivery).outcome] }

    const again = await label("move", { number: only.number, delivery: "move-only-again" })
    await settle(f.hook)
    f.onlyAgain = { posts: posts(again.delivery).length, page: await page("move", only.number), delivery: again.delivery }
  },

  // README の「Hook に任せた」の行に出る状態と、Hook を止めない断り
  async "move:screen"(f) {
    const look = async (repo: string, number: number) => (await page(repo, number)).map((p) => p.hook ?? p.outcome)
    const refused: Awaited<ReturnType<typeof label>>[] = []
    for (let i = 0; i <= STOP_AFTER_FAILURES; i++) refused.push(await label("move-s422"))
    await settle(f.hook)
    await ticks(2)
    f.refused = {
      wanted: STOP_AFTER_FAILURES + 1,
      posts: postsTo("move-s422").length,
      enabled: hookRow(f.hook).enabled,
      pages: await Promise.all(refused.map(async (w) => (await look("move-s422", w.number))[0])),
      told: told().filter((m) => m.text.startsWith("execution.failed") && refused.some((w) => m.detail.executionId === `${f.hook}:${w.eventId}`)).length,
    }

    const other = await label("move", { sender: "another" })
    await settle(f.hook)
    const unmatched = { page: await look("move", other.number), posts: posts(other.delivery).length }
    const definition = readme(ASK_ACTION)
    await patch(f.hook, { definition: { ...definition, policy: { ...definition.policy, approval: true } } })
    const guarded = await label("move")
    keep(f, "approved", "move", guarded)
    await ticks(3)
    const held = { page: await look("move", guarded.number), posts: posts(guarded.delivery).length }
    const answer = shownAnswer(await as(person("one@example.com"), "POST", respondPath(`${f.hook}:${guarded.eventId}:approval`), { decision: "approve" }))
    await patch(f.hook, { definition })
    await settle(f.hook)

    const limited = await label("move-s429")
    await settle(f.hook)
    const paused = { page: await look("move-s429", limited.number), until: hookRow(f.hook).paused_until > Date.now() }
    run("UPDATE hooks SET paused_until = NULL WHERE id = ?", f.hook)
    run("UPDATE executions SET status = 'cancelled' WHERE id = ?", `${f.hook}:${limited.eventId}`)

    await patch(f.hook, { enabled: false })
    const off = await label("move")
    await tick()
    const stopped = await look("move", off.number)
    await patch(f.hook, { enabled: true })
    f.screen = { unmatched, held, answer, approved: await look("move", guarded.number), paused, stopped, beforeHook: await look("move", off.number), offPosts: posts(off.delivery).length }

    const unopened = await label("move")
    keep(f, "unopened", "move", unopened)
    await settle(f.hook)
    f.unopened = { number: unopened.number, run: (await runsOf("move")).find((r) => r.issue === unopened.number)?.id ?? null }
    keep(f, "beforeBack", "move", await label("move"))
  },

  // README の戻す手順の2。出し直す直前のラベルを Hook が送るまで待ってから、Hook を止める
  async "move:back"(f) {
    const deployed = Date.now()
    const left = async () => {
      const lists = await Promise.all(["pending", "waiting"].map((status) => must("GET", `/api/executions?hook=${f.hook}&status=${status}`)))
      return lists.flatMap((l) => l.executions).length
    }
    const both = await label("move")
    keep(f, "backBoth", "move", both)
    await answered(both.delivery)
    await ticks(2)
    f.back = { left: await left(), ticked: Date.parse((await must("GET", "/api/hooks")).tick.lastRunAt) >= deployed }
    await patch(f.hook, { enabled: false })
    const only = await label("move")
    keep(f, "backNow", "move", only)
    await answered(only.delivery)
    await ticks(2)
    f.back.page = await page("move", only.number)
    f.back.unopened = await page("move", f.unopened.number)
    await patch(f.hook, { enabled: true })
  },

  async "move:again"(f) {
    f.reopened = await page("move", f.unopened.number)
    f.early = await label("move")
  },

  // 待たずに Hook を止めると、出し直す直前のラベルがどちらからも頼まれない。README に書いた理由を見る
  async "move:end"(f) {
    f.kept = await page("move", f.unopened.number)
    await patch(f.hook, { enabled: false })
    await ticks(3)
    f.early.posts = posts(f.early.delivery).length
    await count(f)
    f.orphans = seen().filter((c) => c.method === "POST" && c.path === "/api/runs" && c.key === null).length
    f.stops = told().filter((m) => m.text.startsWith("Hookが止まった") && m.hookId === f.hook).length
    clear(f.hook, ...f.tells)
  },
}

function environment(hook: string): string {
  const origins = { action: { origin: ACTION_AT }, "action-answer": { origin: ACTION_AT }, notify: { origin: DEST_AT }, guarded: { origin: DEST_AT, approval: true } }
  return [
    "DEV_NO_AUTH=1",
    `GITHUB_WEBHOOK_SECRET=${WEBHOOK_SECRET}`,
    `CF_ACCESS_TEAM_DOMAIN=${ACCESS_AT}`,
    `CF_ACCESS_AUD=${AUD}`,
    `ACCESS_HOOK_CLIENT_IDS=${HOOK_CLIENT}`,
    `ACCESS_API_CLIENT_IDS=${READ_CLIENT}`,
    `ACTION_URL=${ACTION_AT}`,
    `ACTION_HOOK=${hook}`,
    `ACTION_ACCESS_CLIENT_ID=${SECRETS.action.clientId}`,
    `ACTION_ACCESS_CLIENT_SECRET=${SECRETS.action.clientSecret}`,
    `ACTION_API_TOKEN=${SECRETS.action.token}`,
    `HOOK_TARGETS='${JSON.stringify(origins)}'`,
    `HOOK_SECRETS='${JSON.stringify(SECRETS)}'`,
  ].join("\n")
}

if (scene === "env") console.log(environment({ none: NOBODY, now: "", hook: facts.move?.hook ?? NOBODY }[rest[0]] ?? NOBODY))
else if (scene === "finish") finish(Object.values(SECRETS).flatMap((s) => Object.values(s)))
else await play(scenes)
close()
