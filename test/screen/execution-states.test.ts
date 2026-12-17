// 実行の状態の言葉（docs/design/phase-6-dashboard.md の3.3）を、Core の処理が書いた行で見る。表に直に書いた行では、due_at と expires_at の組が本物と違うことがある
import { describe, expect, test } from "bun:test"
import * as event from "../../routes/(screen)/events/[id]"
import * as one from "../../routes/(screen)/executions/[id]"
import * as list from "../../routes/(screen)/executions/index"
import * as hook from "../../routes/(screen)/hooks/[id]"
import * as overview from "../../routes/(screen)/overview"
import { startFakeAi } from "../../scripts/fake-ai"
import { dispatch, prepareWaiting } from "../../src/core/hooks/dispatch"
import { sendDue } from "../../src/core/hooks/send"
import { createHook, readExecution, readExecutions, retryExecution, updateHook } from "../../src/core/hooks/store"
import type { ExecutionStatus, HookDefinition } from "../../src/core/hooks/types"
import { respond } from "../../src/core/interventions"
import { runJudgments } from "../../src/core/judgment"
import { hookDeps } from "../../src/server/hook-env"
import * as words from "../../src/server/screen/words"
import { readers } from "../../src/sources/registry"
import { sqliteExecutor } from "../helpers/sqlite"
import { elementsIn, screenApp, textsIn } from "./helpers"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const QUESTION = "見積もりの依頼か"
const AI = { provider: "anthropic", model: "example", price: { inputPerMTok: 1, outputPerMTok: 5 }, limits: { usdPerCall: 0.01, usdPerDay: 0.5, callsPerDay: 300, callsPerHookPerDay: 50, testCallsPerDay: 20 } }
const AI_KEY = "fake-ai-key"
const routes = { "/executions": list, "/executions/:id": one, "/hooks/:id": hook, "/overview": overview, "/events/:id": event }

type Over = { delayMinutes?: number; question?: string; conditions?: HookDefinition["conditions"]; policy?: HookDefinition["policy"]; body?: string; target?: string }

function world(aiUrl = "http://127.0.0.1:9") {
  const env = {
    DEV_NO_AUTH: "1",
    HOOK_TARGETS: JSON.stringify({ notify: { origin: "https://notify.example.com" }, guarded: { origin: "https://guarded.example.com", approval: true } }),
    AI_API_KEY: AI_KEY,
    AI_SETTINGS: JSON.stringify({ ...AI, baseUrl: aiUrl }),
  }
  const app = screenApp(routes, { env })
  const exec = sqliteExecutor(app.db)
  let at = Date.now()
  let answer = 200
  let hooks = 0
  const types = new Map<string, string>()
  const deps = { ...hookDeps({ ...env, DB: undefined as never }, readers), now: () => at, log: () => {}, fetch: async () => new Response("{}", { status: answer }) }
  return {
    db: app.db,
    exec,
    counts: app.counts,
    html: async (path: string) => (await app.get(path)).text(),
    later: (ms: number) => void (at += ms),
    answers: (status: number) => void (answer = status),
    /** 自分だけの type の Event で動く Hook */
    async hook({ delayMinutes, question, conditions = [], policy, body = "{{event.after.title}}", target = "notify" }: Over = {}): Promise<string> {
      const type = `github.issue.kind${(hooks += 1)}`
      const judge: HookDefinition["conditions"] = question === undefined ? [] : [{ path: "judgment.match", op: "eq", value: true, judge: { question, fields: ["event.after.title"] } }]
      const definition: HookDefinition = {
        name: "知らせる",
        trigger: { event: type, ...(delayMinutes === undefined ? {} : { delayMinutes }) },
        conditions: [...conditions, ...judge],
        action: { type: "http", target, method: "POST", path: "/messages", body: { text: body } },
        ...(policy === undefined ? {} : { policy }),
      }
      const made = await createHook(exec, { definition, enabled: true, createdBy: null }, at)
      if (!made.ok) throw new Error(made.error)
      types.set(made.hook.id, type)
      return made.hook.id
    },
    /** Hook の Event を1つ足して判定の段を流し、作られた実行の id を返す */
    async fire(hookId: string, depth = 0, after: Record<string, unknown> = { title: "題" }): Promise<string> {
      const { lastInsertRowid } = app.db
        .prepare("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, after, payload, depth) VALUES ('github', ?1, ?2, ?3, ?3, ?4, '{}', ?5)")
        .run(types.get(hookId)!, crypto.randomUUID(), at, JSON.stringify(after), depth)
      await dispatch(exec, deps)
      return `${hookId}:${lastInsertRowid}`
    },
    prepare: () => prepareWaiting(exec, deps),
    send: () => sendDue(exec, deps),
    judge: () => runJudgments(exec, deps),
    async stop(hookId: string) {
      const stopped = await updateHook(exec, hookId, { version: 1, enabled: false, createdBy: null }, at)
      if (!stopped.ok) throw new Error(stopped.error)
    },
    /** 承認の要る宛先に変えた後のやり直しは approval を true にした targets で渡す */
    async retry(executionId: string, targets = deps.targets) {
      const retried = await retryExecution(exec, executionId, at, targets)
      if (!retried.ok) throw new Error(retried.error)
    },
    async reject(executionId: string) {
      const answered = await respond(exec, `${executionId}:approval`, { decision: "reject", text: null, respondedBy: null }, at)
      if (!answered.ok) throw new Error(answered.error)
    },
  }
}
type World = ReturnType<typeof world>

const pathOf = (id: string) => `/executions/${encodeURIComponent(id)}`
const rowOf = (html: string, id: string) => elementsIn(html).find(({ tag, attributes }) => tag === "tr" && attributes["data-id"] === id)?.attributes
const wordIn = (html: string, id: string) => textsIn(html, `tr[data-id="${id}"] .status`)[0]
const countsIn = (html: string): (string | null)[][] =>
  elementsIn(html).flatMap(({ attributes: a }) => (a["data-status"] !== undefined && a["data-count"] !== undefined ? [[a["data-status"], a["data-approval"] ?? a["data-judging"] ?? null, a["data-count"]]] : []))

type Shown = { words: string[]; judging: (string | null)[]; counts: (string | null)[][][] }

/** 同じ実行を、5つの画面がどの言葉で出すか */
async function shownIn(w: World, id: string): Promise<Shown> {
  const [hookId, eventId] = id.split(":")
  const pages = { one: await w.html(pathOf(id)), list: await w.html("/executions"), hook: await w.html(`/hooks/${hookId}`), event: await w.html(`/events/${eventId}`) }
  const head = elementsIn(pages.one).find(({ attributes }) => attributes["data-testid"] === "execution")!.attributes
  return {
    words: [textsIn(pages.one, '[data-testid="status"]')[0], ...[pages.list, pages.hook, pages.event].map((html) => wordIn(html, id))],
    judging: [head, ...[pages.list, pages.hook, pages.event].map((html) => rowOf(html, id)!)].map((a) => a["data-judging"] ?? null),
    counts: [countsIn(pages.hook), countsIn(await w.html("/overview"))],
  }
}
const everywhere = (word: string, judging: string | null) => ({ words: [word, word, word, word], judging: [judging, judging, judging, judging] })

test("判定を待つ実行は、見出し、一覧、Hook の直近の表、Event の表で「AIの判定待ち」と出る", async () => {
  const w = world()
  const id = await w.fire(await w.hook({ question: QUESTION }))
  expect(await shownIn(w, id)).toEqual({ ...everywhere("AIの判定待ち", "true"), counts: [[["waiting", "true", "1"]], [["waiting", "true", "1"]]] })
})

test("delayMinutes の Hook の実行は、待つ間は「時刻を待っている」、待った後に「AIの判定待ち」になる", async () => {
  const w = world()
  const id = await w.fire(await w.hook({ delayMinutes: 60, question: QUESTION }))
  expect(await shownIn(w, id)).toEqual({ ...everywhere("時刻を待っている", null), counts: [[["waiting", null, "1"]], [["waiting", null, "1"]]] })
  w.later(HOUR)
  await w.prepare()
  expect(await shownIn(w, id)).toEqual({ ...everywhere("AIの判定待ち", "true"), counts: [[["waiting", "true", "1"]], [["waiting", "true", "1"]]] })
})

test("承認を待つ実行は「承認待ち」のまま。期限と送る予定が同じ時刻でも、判定待ちと混ざらない", async () => {
  const w = world()
  const id = await w.fire(await w.hook({ target: "guarded" }))
  expect(await shownIn(w, id)).toEqual({ ...everywhere("承認待ち", null), counts: [[["waiting", "pending", "1"]], [["waiting", "pending", "1"]]] })
})

test("3つの待ちを分けて数える。文の数は、分ける前と同じ", async () => {
  const w = world()
  const [both, timed, asked] = [await w.hook({ delayMinutes: 60, question: QUESTION }), await w.hook({ delayMinutes: 60 }), await w.hook({ target: "guarded" })]
  for (let i = 0; i < 2; i += 1) await w.fire(both)
  w.later(HOUR)
  await w.prepare()
  for (const hookId of [both, timed, timed, asked]) await w.fire(hookId)
  expect(countsIn(await w.html("/overview"))).toEqual([["waiting", "pending", "1"], ["waiting", "true", "2"], ["waiting", null, "3"]])
  expect(w.counts()).toEqual({ batches: 2, statements: 8 })
  expect(countsIn(await w.html(`/hooks/${both}`))).toEqual([["waiting", null, "1"], ["waiting", "true", "2"]])
  expect(w.counts()).toEqual({ batches: 2, statements: 10 })
  await w.html("/events/1")
  expect(w.counts()).toEqual({ batches: 2, statements: 5 })
})

/** 「送った要求」の節。unsent は送っていない理由の印、link は AI の判定の節へのリンク */
type SentShown = { status: ExecutionStatus; started: boolean; unsent: string | null; text: string; request: boolean; link: boolean }

async function sentOf(w: World, id: string): Promise<SentShown> {
  const html = await w.html(pathOf(id))
  const section = elementsIn(html).find(({ attributes }) => attributes["data-testid"] === "sent")!.attributes
  const { status, startedAt } = (await readExecution(w.exec, id))!
  return {
    status,
    started: startedAt !== null,
    unsent: section["data-unsent"] ?? null,
    text: textsIn(html, '[data-testid="sent"] > p').join("|"),
    request: textsIn(html, '[data-testid="sent"] [data-testid="request"]').length === 1,
    link: elementsIn(html).some(({ attributes }) => attributes["data-testid"] === "sent-to-judgment" && attributes.href === "#judgment"),
  }
}
const unsent = (status: ExecutionStatus, key: string, text: string, over: Partial<SentShown> = {}): SentShown => ({ status, started: false, unsent: key, text, request: false, link: false, ...over })

test("判定を待つ実行の「送った要求」は、組み立てていないと言わず、AI の答えを待っていると書く", async () => {
  const w = world()
  expect(await sentOf(w, await w.fire(await w.hook({ question: QUESTION })))).toEqual(unsent("waiting", "judging", "まだ送っていない。AIが当てはまると答えるまで送らない。AIの判定を見る", { link: true }))
})

describe("AI の答えが出た実行の「送った要求」", () => {
  const judgedBy = async (over: Over, look: (w: World, ids: string[]) => Promise<void>, times = 1) => {
    const fake = startFakeAi({ key: AI_KEY })
    try {
      const w = world(fake.url)
      const hookId = await w.hook(over)
      const ids: string[] = []
      for (let i = 0; i < times; i += 1) ids.push(await w.fire(hookId))
      await w.judge()
      await look(w, ids)
    } finally {
      await fake.stop()
    }
  }
  test("当てはまらなければ、送らなかった理由と、判定の節へのリンクが出る", () =>
    judgedBy({ question: QUESTION }, async (w, [id]) => {
      expect(await sentOf(w, id)).toEqual(unsent("skipped", "judged_no", "送らなかった。AIの判定が、当てはまらないと答えた（judged_no）。AIの判定を見る", { link: true }))
    }))
  test("当てはまれば、要求だけが出る。その後のクールダウンで送らなかった実行は、判定のせいにしない", () =>
    judgedBy(
      { question: `${QUESTION} [fake:yes]`, policy: { cooldownMinutes: 60 } },
      async (w, [yes, cooldown]) => {
        expect(await sentOf(w, yes)).toEqual({ status: "pending", started: false, unsent: null, text: "", request: true, link: false })
        expect(await sentOf(w, cooldown)).toEqual(unsent("skipped", "cooldown", "送らなかった。クールダウンの中（cooldown）"))
      },
      2,
    ))
})

test("判定を待つ間に終わった実行は、取り消しと期限切れを分けて書く", async () => {
  const w = world()
  const [stopping, held] = [await w.hook({ question: QUESTION }), await w.hook({ question: QUESTION })]
  const [cancelled, expired] = [await w.fire(stopping), await w.fire(held)]
  await w.stop(stopping)
  w.later(DAY)
  await w.send()
  expect(await sentOf(w, cancelled)).toEqual(unsent("cancelled", "hook_stopped", "送らなかった。Hookが止まった（hook_stopped）"))
  expect(await sentOf(w, expired)).toEqual(unsent("expired", "expired", "送らなかった。AIの判定が出る前に期限が切れた。AIの判定を見る", { link: true }))
})

test("時刻を待つ実行は「まだ組み立てていない」のまま。待った後に送らなければ、理由に替わる", async () => {
  const w = world()
  const changed = await w.fire(await w.hook({ delayMinutes: 60, conditions: [{ path: "resource.state", op: "eq", value: "open" }] }))
  expect(await sentOf(w, changed)).toEqual({ status: "waiting", started: false, unsent: null, text: "まだ組み立てていない", request: false, link: false })
  w.later(HOUR)
  await w.prepare()
  expect(await sentOf(w, changed)).toEqual(unsent("skipped", "condition", "送らなかった。条件に合わなくなった（condition）"))
  const late = await w.fire(await w.hook({ delayMinutes: 60 }))
  w.later(2 * DAY)
  await w.send()
  expect(await sentOf(w, late)).toEqual(unsent("expired", "expired", "送らなかった。送る前に期限が切れた"))
})

test("要求が作られずに終わった実行も、理由を書く", async () => {
  const w = world()
  const [deep, broken] = [await w.fire(await w.hook(), 5), await w.fire(await w.hook({ body: "{{event.after.none}}" }))]
  await w.send()
  expect(await sentOf(w, deep)).toEqual(unsent("skipped", "depth_limit", "送らなかった。Hookの連鎖が深さの上限に達した（depth_limit）"))
  expect(await sentOf(w, broken)).toEqual(unsent("failed", "template", "送らなかった。要求を組み立てられなかった（template）", { started: true }))
})

test("要求を組み立てた後に送らなかった実行は、要求の表の上に理由を書く", async () => {
  const w = world()
  const guarded = await w.hook({ target: "guarded" })
  const stopping = await w.hook()
  const [rejected, unanswered, stopped] = [await w.fire(guarded), await w.fire(guarded), await w.fire(stopping)]
  for (const id of [rejected, stopped]) expect(await sentOf(w, id)).toMatchObject({ unsent: null, text: "", request: true })
  await w.reject(rejected)
  await w.stop(stopping)
  w.later(8 * DAY)
  await w.send()
  const because = (why: string) => `送らなかった。${why}。送るはずだった要求は次のとおり`
  expect(await sentOf(w, rejected)).toEqual(unsent("cancelled", "rejected_by_person", because("人が断った（rejected_by_person）"), { request: true }))
  expect(await sentOf(w, unanswered)).toEqual(unsent("expired", "expired", because("承認の無いまま期限が切れた"), { request: true }))
  expect(await sentOf(w, stopped)).toEqual(unsent("cancelled", "hook_stopped", because("Hookが止まった（hook_stopped）"), { request: true }))
})

test("1度でも送り始めた実行には、後で取り消しても期限が切れても、送らなかったと書かない", async () => {
  for (const [status, answer] of [["cancelled", 503], ["expired", 503], ["failed", 401], ["sent", 200]] as const) {
    const w = world()
    const hookId = await w.hook()
    const id = await w.fire(hookId)
    w.answers(answer)
    await w.send()
    if (status === "cancelled") await w.stop(hookId)
    if (status === "expired") {
      w.later(2 * DAY)
      await w.send()
    }
    expect(await sentOf(w, id)).toEqual({ status, started: true, unsent: null, text: "", request: true, link: false })
  }
})

test("「時刻を待っている」の選択肢は、承認待ちと判定待ちも出ると読める。3つの待ちの行は、それぞれの言葉のまま", async () => {
  const w = world()
  const ids = [await w.fire(await w.hook({ delayMinutes: 60 })), await w.fire(await w.hook({ target: "guarded" })), await w.fire(await w.hook({ question: QUESTION }))]
  const html = await w.html("/executions?status=waiting")
  expect(ids.map((id) => wordIn(html, id))).toEqual(["時刻を待っている", "承認待ち", "AIの判定待ち"])
  expect(textsIn(html, "#filter-status option[selected]")).toEqual(["待っている（時刻、承認、AIの判定）"])
  expect(textsIn(await w.html("/executions"), "#filter-status option")).toEqual(["すべて", "待っている（時刻、承認、AIの判定）", "次の処理で送る", "送っている", "送った", "失敗", "送らなかった", "取り消した", "期限切れ"])
})

const attemptsIn = async (w: World, id: string) => textsIn(await w.html(pathOf(id)), '[data-testid="response"] td')[2]

test("組み立てられなかった要求は、失敗になる前から送らないと書く。失敗した後も、送った回数は0回", async () => {
  const w = world()
  const now = await w.fire(await w.hook({ body: "{{event.after.none}}" }))
  const delayed = await w.fire(await w.hook({ delayMinutes: 60, body: "{{event.after.none}}" }))
  w.later(HOUR)
  await w.prepare()
  for (const id of [now, delayed]) {
    expect(await sentOf(w, id)).toEqual(unsent("pending", "template", "送らない。要求を組み立てられなかった（template）。次の処理で失敗にする"))
    expect(await attemptsIn(w, id)).toBe("0回（多くて3回）")
  }
  await w.send()
  for (const id of [now, delayed]) {
    expect(await sentOf(w, id)).toEqual(unsent("failed", "template", "送らなかった。要求を組み立てられなかった（template）", { started: true }))
    expect([(await readExecution(w.exec, id))!.attempts, await attemptsIn(w, id)]).toEqual([1, "0回（多くて3回）"])
  }
})

const NEXT_SENDS = "次の処理で送る"
const NEXT_FAILS = "次の処理で失敗にする"
const pendingCounts = (html: string): (string | null)[][] => elementsIn(html).flatMap(({ attributes: a }) => (a["data-status"] === "pending" && a["data-count"] !== undefined ? [[a["data-unbuilt"] ?? null, a["data-held"] ?? null, a["data-count"]]] : []))
const dueIn = async (w: World, id: string) => textsIn(await w.html(pathOf(id)), '[data-testid="times"] tr').find((row) => row.startsWith("送る予定"))

async function unbuiltIn(w: World, id: string): Promise<(string | null)[]> {
  const [hookId, eventId] = id.split(":")
  const pages = [await w.html("/executions"), await w.html(`/hooks/${hookId}`), await w.html(`/events/${eventId}`)]
  const head = elementsIn(await w.html(pathOf(id))).find(({ attributes }) => attributes["data-testid"] === "execution")!.attributes
  return [head, ...pages.map((html) => rowOf(html, id)!)].map((a) => a["data-unbuilt"] ?? null)
}

test("組み立てられなかった pending は、見出し、行、件数、送る予定のどれでも、送るとは書かず、次の処理で失敗にすると書く。core はそのとおりに動く", async () => {
  const w = world()
  const hookId = await w.hook()
  const delayedHook = await w.hook({ delayMinutes: 60 })
  const [sends, broken, delayed] = [await w.fire(hookId), await w.fire(hookId, 0, {}), await w.fire(delayedHook, 0, {})]
  w.later(HOUR)
  await w.prepare()
  for (const id of [broken, delayed]) {
    expect([id, (await shownIn(w, id)).words, await unbuiltIn(w, id)]).toEqual([id, [NEXT_FAILS, NEXT_FAILS, NEXT_FAILS, NEXT_FAILS], ["true", "true", "true", "true"]])
    expect(await dueIn(w, id)).toBe(`送る予定${NEXT_FAILS}`)
  }
  expect([(await shownIn(w, sends)).words, await unbuiltIn(w, sends)]).toEqual([[NEXT_SENDS, NEXT_SENDS, NEXT_SENDS, NEXT_SENDS], [null, null, null, null]])
  expect(await dueIn(w, sends)).toMatch(/^送る予定\d/)
  const [hookHtml, overviewHtml] = [await w.html(`/hooks/${hookId}`), await w.html("/overview")]
  expect(pendingCounts(hookHtml)).toEqual([[null, null, "1"], ["true", null, "1"]])
  expect(textsIn(hookHtml, '[data-testid="statuses"] span[data-count]')).toEqual([`${NEXT_SENDS} 1`, `、${NEXT_FAILS} 1`])
  expect(pendingCounts(overviewHtml)).toEqual([[null, null, "1"], ["true", null, "2"]])
  expect(textsIn(overviewHtml, '[data-testid="counts"] tr .status')).toEqual([NEXT_SENDS, NEXT_FAILS])

  await w.send()
  expect((await shownIn(w, sends)).words[0]).toBe("送った")
  for (const id of [broken, delayed]) {
    expect([id, (await shownIn(w, id)).words, await unbuiltIn(w, id)]).toEqual([id, ["失敗", "失敗", "失敗", "失敗"], [null, null, null, null]])
    expect((await readExecution(w.exec, id))!.responseStatus).toBeNull()
  }
})

test("止め置いた間に組み立てられなかった実行は、止め置きだけに数える。429 や一時的な失敗の pending は、次の処理で送る実行と同じ件数のまま。行の見分けは件数の SQL と同じ", async () => {
  const w = world()
  const [limited, flaky, plain] = [await w.hook(), await w.hook(), await w.hook()]
  const transient = await w.fire(flaky)
  w.answers(503)
  await w.send()
  await w.fire(limited)
  const heldIds = [await w.fire(limited), await w.fire(limited, 0, {})]
  w.answers(429)
  await w.send()
  await w.fire(plain)
  const broken = await w.fire(plain, 0, {})
  expect((await readExecution(w.exec, transient))!).toMatchObject({ status: "pending", errorCode: "transient" })
  expect(pendingCounts(await w.html(`/hooks/${limited}`))).toEqual([[null, null, "1"], [null, "true", "2"]])
  const overviewHtml = await w.html("/overview")
  expect(pendingCounts(overviewHtml)).toEqual([[null, null, "3"], ["true", null, "1"], [null, "true", "2"]])
  expect(textsIn(overviewHtml, '[data-testid="counts"] tr .status')).toEqual([NEXT_SENDS, NEXT_FAILS, "429で止め置いている"])
  for (const id of heldIds) expect([id, (await shownIn(w, id)).words[0], await unbuiltIn(w, id)]).toEqual([id, "429で止め置いている", [null, null, null, null]])

  const summaries = await readExecutions(w.exec, { limit: 100 })
  const bySql = w.db.query(`SELECT id, ${words.unbuiltPending()} AS unbuilt FROM executions`).all() as { id: string; unbuilt: number | null }[]
  expect(bySql.length).toBe(6)
  expect(summaries.map((s) => [s.id, Number(words.isUnbuilt(s))]).sort()).toEqual(bySql.map((r) => [r.id, r.unbuilt]).sort() as [string, number][])
  expect(summaries.filter((s) => words.isUnbuilt(s)).map((s) => s.id)).toEqual([broken])
  expect(summaries.filter((s) => words.isHeld(s)).map((s) => s.id).sort()).toEqual(heldIds.sort())
})

const headingOf = async (w: World, id: string) => textsIn(await w.html(pathOf(id)), '[data-testid="sent"] > h3')[0]

test("まだ送り始めていない実行の見出しは「送る要求」。送り始めた実行と、送らないと決まった実行は「送った要求」のまま", async () => {
  const w = world()
  const asked = await w.fire(await w.hook({ target: "guarded" }))
  const timed = await w.fire(await w.hook({ delayMinutes: 60 }))
  const judging = await w.fire(await w.hook({ question: QUESTION }))
  const broken = await w.fire(await w.hook({ body: "{{event.after.none}}" }))
  const flaky = await w.fire(await w.hook())
  const shown = async (ids: string[]) => Promise.all(ids.map((id) => headingOf(w, id)))
  expect(await shown([asked, timed, judging, flaky, broken])).toEqual(["送る要求", "送る要求", "送る要求", "送る要求", "送った要求"])
  w.answers(503)
  await w.send()
  expect(await shown([flaky, asked, broken])).toEqual(["送った要求", "送る要求", "送った要求"])
  const [refused, again] = [await w.fire(await w.hook()), await w.fire(await w.hook())]
  w.answers(400)
  await w.send()
  expect(await shown([refused, again])).toEqual(["送った要求", "送った要求"])
  await w.retry(refused)
  await w.retry(again, { notify: { origin: "https://notify.example.com", approval: true }, guarded: { origin: "https://guarded.example.com", approval: true } })
  expect([(await readExecution(w.exec, refused))!.status, (await readExecution(w.exec, again))!.approval]).toEqual(["pending", "pending"])
  expect(await shown([refused, again])).toEqual(["送る要求", "送る要求"])
})
