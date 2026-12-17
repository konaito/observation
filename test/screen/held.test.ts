import { describe, expect, test } from "bun:test"
import * as event from "../../routes/(screen)/events/[id]"
import * as one from "../../routes/(screen)/executions/[id]"
import * as list from "../../routes/(screen)/executions/index"
import * as hookPage from "../../routes/(screen)/hooks/[id]"
import * as overview from "../../routes/(screen)/overview"
import { dispatch } from "../../src/core/hooks/dispatch"
import { sendDue } from "../../src/core/hooks/send"
import { createHook, readExecutions } from "../../src/core/hooks/store"
import type { HookDefinition } from "../../src/core/hooks/types"
import { hookDeps } from "../../src/server/hook-env"
import * as words from "../../src/server/screen/words"
import { readers } from "../../src/sources/registry"
import { sqliteExecutor } from "../helpers/sqlite"
import { elementsIn, screenApp, textsIn } from "./helpers"

const NOW = Date.now()
const HELD = "429で止め置いている"
const HELD_DUE = "429を受けた1件が送れたら、順に戻して送る"
const QUEUED = "次の処理で送る"
const ENV = { HOOK_TARGETS: JSON.stringify({ notify: { origin: "https://notify.example.com" } }) }

/** 止め置いた行は、src/core/hooks/send.ts と dispatch.ts に書かせる（docs/design/phase-2-hooks.md の7.2） */
async function world() {
  const app = screenApp({ "/executions": list, "/executions/:id": one, "/events/:id": event, "/hooks/:id": hookPage, "/overview": overview }, { env: ENV })
  const exec = sqliteExecutor(app.db)
  const answers: number[] = []
  const deps = { ...hookDeps({ ...ENV, DB: undefined as never }, readers), now: () => NOW, log: () => {}, fetch: async () => new Response("{}", { status: answers.shift() ?? 200 }) }
  let fired = 0
  const types = new Map<string, string>()
  async function makeHook(name: string) {
    const type = `github.issue.kind${types.size + 1}`
    const definition: HookDefinition = { name, trigger: { event: type }, conditions: [], action: { type: "http", target: "notify", method: "POST", path: "/messages", body: { text: "{{event.after.title}}" } } }
    const made = await createHook(exec, { definition, enabled: true, createdBy: null }, NOW)
    if (!made.ok) throw new Error(made.error)
    types.set(made.hook.id, type)
    return made.hook.id
  }
  async function fire(hookId: string) {
    const { lastInsertRowid } = app.db
      .prepare("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, after, payload) VALUES ('github', ?1, ?2, ?3, ?3, ?4, '{}')")
      .run(types.get(hookId)!, `k${(fired += 1)}`, NOW, JSON.stringify({ title: "題" }))
    await dispatch(exec, deps)
    return { id: `${hookId}:${lastInsertRowid}`, eventId: Number(lastInsertRowid) }
  }
  async function send(...replies: number[]) {
    answers.push(...replies)
    await sendDue(exec, deps)
    expect(answers).toEqual([])
  }

  const limited = await makeHook("止める")
  const first = await fire(limited)
  const [held1, held2] = [await fire(limited), await fire(limited)]
  await send(429)
  const madeWhilePaused = await fire(limited)
  const flaky = await makeHook("揺れる")
  const [flakyFirst, flakySecond] = [await fire(flaky), await fire(flaky)]
  await send(503, 429)
  const plain = await makeHook("ふつう")
  const queued = await fire(plain)
  return { app, exec, limited, held: [held1, held2, madeWhilePaused, flakyFirst], notHeld: [first, flakySecond, queued] }
}

const html = async (app: ReturnType<typeof screenApp>, path: string) => {
  const res = await app.get(path)
  expect(res.status).toBe(200)
  return res.text()
}
const rowsOf = (page: string) => elementsIn(page).filter(({ tag, attributes }) => tag === "tr" && attributes["data-id"])
const executionPath = (id: string) => `/executions/${encodeURIComponent(id)}`

describe("429 で止め置いた実行（status が pending で、due_at が expires_at と同じ）", () => {
  test("core が作った行で、画面の見分けが SQL の式と同じになる", async () => {
    const { app, exec, held, notHeld } = await world()
    const bySql = new Map((app.db.query(`SELECT id, ${words.heldPending()} AS held FROM executions`).all() as { id: string; held: number }[]).map((r) => [r.id, r.held === 1]))
    const summaries = await readExecutions(exec, { limit: 100 })
    expect(summaries.length).toBe(bySql.size)
    for (const summary of summaries) expect([summary.id, words.isHeld(summary)]).toEqual([summary.id, bySql.get(summary.id) ?? "SQL に無い"])
    expect(summaries.filter((s) => words.isHeld(s)).map((s) => s.id).sort()).toEqual(held.map((h) => h.id).sort())
    expect(summaries.filter((s) => s.status === "pending" && !words.isHeld(s)).map((s) => s.id).sort()).toEqual(notHeld.map((h) => h.id).sort())
    expect(summaries.find((s) => s.id === held[3].id)?.errorCode).toBe("transient")
  })

  test("/executions の行は止め置いていると出し、data-held を付ける。止め置いていない pending は今までどおり", async () => {
    const { app, held, notHeld } = await world()
    const page = await html(app, "/executions")
    expect(rowsOf(page).filter(({ attributes }) => attributes["data-held"] === "true").map(({ attributes }) => attributes["data-id"]).sort()).toEqual(held.map((h) => h.id).sort())
    for (const { id } of held) expect(textsIn(page, `tr[data-id="${id}"] .status`)).toEqual([HELD])
    for (const { id } of notHeld) expect(textsIn(page, `tr[data-id="${id}"] .status`)).toEqual([QUEUED])
  })

  test("/executions/:id は、見出しの横と「送る予定」に止め置いていることを出し、期限の時刻を送る予定にしない", async () => {
    const { app, held, notHeld } = await world()
    for (const { id } of held) {
      const page = await html(app, executionPath(id))
      expect(elementsIn(page).find(({ attributes }) => attributes["data-testid"] === "execution")?.attributes["data-held"]).toBe("true")
      expect(textsIn(page, '[data-testid="status"]')).toEqual([HELD])
      const due = textsIn(page, '[data-testid="times"] tr').find((row) => row.startsWith("送る予定"))
      expect(due).toBe(`送る予定${HELD_DUE}`)
    }
    const page = await html(app, executionPath(notHeld[2].id))
    expect(elementsIn(page).find(({ attributes }) => attributes["data-testid"] === "execution")?.attributes["data-held"]).toBeUndefined()
    expect(textsIn(page, '[data-testid="status"]')).toEqual([QUEUED])
    expect(textsIn(page, '[data-testid="times"] tr').find((row) => row.startsWith("送る予定"))).not.toContain(HELD_DUE)
  })

  test("/events/:id の実行の表も、同じ言葉と data-held を出す", async () => {
    const { app, held, notHeld } = await world()
    for (const { id, eventId } of held) {
      const page = await html(app, `/events/${eventId}`)
      expect(rowsOf(page).find(({ attributes }) => attributes["data-id"] === id)?.attributes["data-held"]).toBe("true")
      expect(textsIn(page, `tr[data-id="${id}"] .status`)).toEqual([HELD])
    }
    const page = await html(app, `/events/${notHeld[2].eventId}`)
    expect(rowsOf(page).find(({ attributes }) => attributes["data-id"] === notHeld[2].id)?.attributes["data-held"]).toBeUndefined()
    expect(textsIn(page, `tr[data-id="${notHeld[2].id}"] .status`)).toEqual([QUEUED])
  })

  test("/hooks/:id は、直近の行と件数の両方で止め置きを言い分ける", async () => {
    const { app, limited, held } = await world()
    const page = await html(app, `/hooks/${limited}`)
    const counts = elementsIn(page)
      .filter(({ tag, attributes }) => tag === "span" && attributes["data-count"])
      .map(({ attributes }): (string | null)[] => [attributes["data-status"], attributes["data-held"] ?? null, attributes["data-count"]])
    expect(counts).toEqual([
      ["pending", null, "1"],
      ["pending", "true", "3"],
    ])
    expect(textsIn(page, '[data-testid="statuses"] span[data-count]').map((t) => t.replace(/^、/, ""))).toEqual([`${QUEUED} 1`, `${HELD} 3`])
    const mine = held.filter((h) => h.id.startsWith(`${limited}:`)).map((h) => h.id)
    expect(rowsOf(page).filter(({ attributes }) => attributes["data-held"] === "true").map(({ attributes }) => attributes["data-id"]).sort()).toEqual(mine.sort())
  })

  test("/overview の件数も、止め置きを別の行にして同じ言葉で出す", async () => {
    const { app } = await world()
    const page = await html(app, "/overview")
    const counts = elementsIn(page)
      .filter(({ tag, attributes }) => tag === "tr" && attributes["data-count"])
      .map(({ attributes }): (string | null)[] => [attributes["data-status"], attributes["data-held"] ?? null, attributes["data-count"]])
    expect(counts).toEqual([
      ["pending", null, "3"],
      ["pending", "true", "4"],
    ])
    expect(textsIn(page, '[data-testid="counts"] tr .status')).toEqual([QUEUED, HELD])
  })
})

describe("429 で止め置いた間に組み立てられなかった実行（template の pending）", () => {
  const HELD_FAIL = "429を受けた1件が送れたら、戻して失敗にする"
  const UNBUILT = "送らない。要求を組み立てられなかった（template）。"

  test("/executions/:id は、次の処理で失敗にするとも、戻して送るとも書かず、戻した後に失敗にすると書く。coreはそのとおりに動く", async () => {
    const app = screenApp({ "/executions/:id": one }, { env: ENV })
    const exec = sqliteExecutor(app.db)
    let now = NOW
    const answers: number[] = []
    const deps = { ...hookDeps({ ...ENV, DB: undefined as never }, readers), now: () => now, log: () => {}, fetch: async () => new Response("{}", { status: answers.shift() ?? 200 }) }
    let fired = 0
    const types = new Map<string, string>()
    async function makeHook(name: string) {
      const type = `github.issue.kind${types.size + 1}`
      const definition: HookDefinition = { name, trigger: { event: type }, conditions: [], action: { type: "http", target: "notify", method: "POST", path: "/messages", body: { text: "{{event.after.title}}" } } }
      const made = await createHook(exec, { definition, enabled: true, createdBy: null }, now)
      if (!made.ok) throw new Error(made.error)
      types.set(made.hook.id, type)
      return made.hook.id
    }
    async function fire(hookId: string, after: Record<string, unknown>) {
      const { lastInsertRowid } = app.db
        .prepare("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, after, payload) VALUES ('github', ?1, ?2, ?3, ?3, ?4, '{}')")
        .run(types.get(hookId)!, `k${(fired += 1)}`, now, JSON.stringify(after))
      await dispatch(exec, deps)
      return `${hookId}:${lastInsertRowid}`
    }
    async function send(...replies: number[]) {
      answers.push(...replies)
      await sendDue(exec, deps)
      expect(answers).toEqual([])
    }
    const shownOf = async (id: string) => {
      const page = await html(app, executionPath(id))
      const attributes = (testId: string): Record<string, string | undefined> => elementsIn(page).find((e) => e.attributes["data-testid"] === testId)?.attributes ?? {}
      return {
        status: attributes("execution")["data-status"],
        held: attributes("execution")["data-held"] ?? null,
        word: textsIn(page, '[data-testid="status"]')[0],
        unsent: attributes("sent")["data-unsent"] ?? null,
        text: textsIn(page, '[data-testid="sent"] > p').join("|"),
        due: textsIn(page, '[data-testid="times"] tr').find((row) => row.startsWith("送る予定")),
      }
    }
    const heldTemplate = { status: "pending", held: "true", word: HELD, unsent: "template", text: `${UNBUILT}${HELD_FAIL}`, due: `送る予定${HELD_FAIL}` }

    const limited = await makeHook("止める")
    const first = await fire(limited, { title: "題" })
    const before = await fire(limited, {})
    await send(429)
    const whilePaused = await fire(limited, {})
    const unheld = await fire(await makeHook("ふつう"), {})
    for (const id of [before, whilePaused]) expect([id, await shownOf(id)]).toEqual([id, heldTemplate])
    const plain = await shownOf(unheld)
    expect(plain).toMatchObject({ status: "pending", held: null, word: QUEUED, unsent: "template", text: `${UNBUILT}次の処理で失敗にする` })
    expect(plain.due).not.toContain(HELD_FAIL)

    const { paused_until } = app.db.query("SELECT paused_until FROM hooks WHERE id = ?").get(limited) as { paused_until: number }
    now = paused_until + 1
    for (const id of [before, whilePaused]) expect([id, await shownOf(id)]).toEqual([id, heldTemplate])
    await send(200)
    expect((await shownOf(first)).status).toBe("sent")
    for (const id of [before, whilePaused]) expect([id, await shownOf(id)]).toEqual([id, heldTemplate])
    await send()
    for (const id of [before, whilePaused])
      expect([id, await shownOf(id)]).toEqual([id, { status: "failed", held: null, word: "失敗", unsent: "template", text: "送らなかった。要求を組み立てられなかった（template）", due: expect.stringMatching(/^送る予定\d/) }])
  })
})
