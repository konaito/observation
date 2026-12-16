import { describe, expect, test } from "bun:test"
import { PollError, type PollContext } from "../../../src/core/poll"
import { readTokens } from "../../../src/sources/credentials"
import { CLAIM_MS, FRESH_MS, freeeToken } from "../../../src/sources/freee/oauth"
import { migratedExecutor } from "../../helpers/sqlite"
import { FakeFreee, SECRET, tokenError } from "./fake-freee"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const T0 = Date.parse("2026-12-17T00:00:00Z")
const NAME = "freee:default"

type Context = Pick<PollContext, "exec" | "fetch">
type Operation = "batch" | "fetch"
/** 外への1回の呼び出しの前後に割り込む */
type Around = (operation: Operation, run: () => Promise<unknown>) => Promise<unknown>

function setup() {
  const { db, exec } = migratedExecutor()
  const freee = new FakeFreee()
  const context = (around: Around = (_, run) => run()): Context => ({
    exec: { batch: (statements) => around("batch", () => exec.batch(statements)) as ReturnType<typeof exec.batch> },
    fetch: (input, init) => around("fetch", () => freee.fetch(input, init)) as Promise<Response>,
  })
  return {
    db,
    freee,
    context,
    take: (now: number, ctx = context(), credential = SECRET) => freeeToken(ctx, NAME, credential, now),
    stored: (credential = SECRET) => readTokens(exec, NAME, credential),
    /** トークンが返るまで、1分おきに流す */
    async settle(now: number, credential = SECRET) {
      for (let i = 0; i < 5; i++) {
        const token = await freeeToken(context(), NAME, credential, now + i * MINUTE)
        if (token) return token.accessToken
      }
      throw new Error("5回で取れない")
    },
  }
}
const failureOf = (result: Promise<unknown>) => result.then((value) => Promise.reject(new Error(`失敗しなかった: ${value}`)), (e: PollError) => e)
const secretsIn = (text: string) => [SECRET.clientId, SECRET.clientSecret, "refresh-", "access-"].filter((secret) => text.includes(secret))

describe("期限", () => {
  test("初めは secret の更新トークンで取り、D1 に書いた値を次の tick から使う。期限の5分前までは取り直さない", async () => {
    const t = setup()
    expect(await t.take(T0)).toBeNull()
    expect(await t.stored()).toEqual({ version: 2, tokens: { refreshToken: "refresh-1", accessToken: "access-1", accessExpiresAt: T0 + 6 * HOUR } })
    for (const at of [T0 + MINUTE, T0 + HOUR, T0 + 6 * HOUR - FRESH_MS]) expect((await t.take(at))?.accessToken).toBe("access-1")
    expect(t.freee.refreshes).toEqual(["refresh-0"])
    expect(await t.take(T0 + 6 * HOUR - FRESH_MS + 1)).toBeNull()
    expect((await t.take(T0 + 6 * HOUR))?.accessToken).toBe("access-2")
    expect(t.freee.refreshes).toEqual(["refresh-0", "refresh-1"])
  })

  test("D1 の問い合わせは、更新する poll で3回、しない poll で1回", async () => {
    const t = setup()
    const count = async (now: number) => {
      const seen: Operation[] = []
      await t.take(now, t.context((operation, run) => (seen.push(operation), run())))
      return seen
    }
    expect(await count(T0)).toEqual(["batch", "batch", "fetch", "batch"])
    expect(await count(T0 + MINUTE)).toEqual(["batch"])
  })

  test("secret を入れ直すと、期限の残ったトークンがあっても、入れ直した値で取り直す", async () => {
    const t = setup()
    await t.settle(T0)
    const next = { ...SECRET, refreshToken: t.freee.authorize() }
    expect(await t.settle(T0 + HOUR, next)).toBe("access-3")
    expect(t.freee.refreshes).toEqual(["refresh-0", "refresh-2"])
    expect((await t.stored()).tokens).toBeNull()
  })

  test("期限の前に断られたトークンは、1時間たっていれば捨てて、次の poll で取り直す。取ったばかりなら捨てない", async () => {
    const t = setup()
    await t.settle(T0)
    await (await t.take(T0 + 30 * MINUTE))!.reject()
    expect((await t.take(T0 + 31 * MINUTE))?.accessToken).toBe("access-1")
    await (await t.take(T0 + 2 * HOUR))!.reject()
    expect(await t.take(T0 + 2 * HOUR + 1)).toBeNull()
    expect((await t.take(T0 + 2 * HOUR + MINUTE))?.accessToken).toBe("access-2")
  })
})

describe("途中で止まったとき", () => {
  // 止まった後は、どの呼び出しも始まらない
  const crashAt = (index: number, when: "before" | "after"): Around => {
    let calls = 0
    let isDead = false
    return async (_, run) => {
      const isHere = calls++ === index
      if (isDead || (isHere && when === "before")) {
        isDead = true
        throw new Error("止まった")
      }
      const result = await run()
      if (isHere) {
        isDead = true
        throw new Error("止まった")
      }
      return result
    }
  }
  const OPERATIONS = ["読む", "印を書く", "使う", "新しい値を書く"]
  const moments = OPERATIONS.flatMap((name, i) => (["before", "after"] as const).map((when) => ({ name, i, when, label: `${name}の${when === "before" ? "前" : "後"}` })))
  // freee が入れ替えた後で、新しい値が D1 に入っていない
  const isLost = (label: string) => ["使うの後", "新しい値を書くの前"].includes(label)

  for (const start of ["初めて", "2回目から"]) {
    test.each(moments)(`${start}の更新で、$label に止まっても、流し直すと戻る。失われるのは、freee が入れ替えてから D1 に書くまでだけ`, async ({ i, when, label }) => {
      const t = setup()
      const at = start === "初めて" ? T0 : T0 + 6 * HOUR
      if (start !== "初めて") await t.settle(T0)
      await failureOf(t.take(at, t.context(crashAt(i, when))))

      const again = at + 30 * MINUTE
      if (!isLost(label)) {
        expect(await t.settle(again)).toBe(t.freee.accessToken!)
        expect((await t.stored()).tokens?.refreshToken).toBe(t.freee.refreshToken)
        expect(new Set(t.freee.refreshes).size).toBe(t.freee.refreshes.length)
        return
      }
      const error = await failureOf(t.take(again))
      expect([error.constructor, error.kind]).toEqual([PollError, "auth"])
      expect(error.message).toContain("認可し直し、SOURCE_FREEE を入れ直す")
      expect(error.message.length).toBeLessThanOrEqual(200)
      expect(await t.settle(again + HOUR, { ...SECRET, refreshToken: t.freee.authorize() })).toBe(t.freee.accessToken!)
    })
  }

  test("印だけが残っている間は使わずに待ち、持ち時間を過ぎたら、残っている更新トークンでもう1度試す", async () => {
    const t = setup()
    await failureOf(t.take(T0, t.context(crashAt(1, "after"))))
    for (const at of [T0, T0 + MINUTE, T0 + CLAIM_MS - 1]) expect(await t.take(at)).toBeNull()
    expect(t.freee.refreshes).toEqual([])
    expect(await t.take(T0 + CLAIM_MS)).toBeNull()
    expect(t.freee.refreshes).toEqual(["refresh-0"])
    expect((await t.take(T0 + CLAIM_MS + MINUTE))?.accessToken).toBe("access-1")
  })

  test("D1 に書けない間は、更新トークンを1度も使わない", async () => {
    const t = setup()
    const readOnly: Around = (() => {
      let batches = 0
      return async (operation, run) => {
        if (operation === "batch" && ++batches > 1) throw new Error("D1_ERROR: database is read-only")
        return run()
      }
    })()
    await failureOf(t.take(T0, t.context(readOnly)))
    expect(t.freee.refreshes).toEqual([])
    expect(await t.settle(T0 + HOUR)).toBe("access-1")
  })

  test("新しい値を書けなければ、もう1回書く。1回目が通っていたのに失敗と届いても、壊さない", async () => {
    for (const when of ["before", "after"]) {
      const t = setup()
      let batches = 0
      const context = t.context(async (operation, run) => {
        const isFirstKeep = operation === "batch" && ++batches === 3
        if (isFirstKeep && when === "before") throw new Error("D1_ERROR: Network connection lost.")
        const result = await run()
        if (isFirstKeep) throw new Error("D1_ERROR: Network connection lost.")
        return result
      })
      expect(await t.take(T0, context)).toBeNull()
      expect(batches).toBe(4)
      expect((await t.take(T0 + MINUTE))?.accessToken).toBe("access-1")
      expect((await t.stored()).tokens?.refreshToken).toBe(t.freee.refreshToken)
    }
  })

  test("2回とも書けなければ、何をすればよいかを残す。トークンは文に入らない", async () => {
    const t = setup()
    let batches = 0
    const error = await failureOf(t.take(T0, t.context(async (operation, run) => {
      if (operation === "batch" && ++batches > 2) throw new Error(`D1_ERROR: ${t.freee.refreshToken}`)
      return run()
    })))
    expect(error.constructor).toBe(Error)
    expect(error.message).toContain("認可し直し、SOURCE_FREEE を入れ直す")
    expect(secretsIn(error.message)).toEqual([])
    expect(batches).toBe(4)
  })
})

describe("2つの tick が重なるとき", () => {
  /** 外への呼び出しを1つずつ順に通す。order の番号が尽きたら先頭を通し、ほかに選べた道の数を返す */
  async function interleave(order: number[], contexts: ((around: Around) => Promise<unknown>)[]): Promise<{ choices: number[]; results: PromiseSettledResult<unknown>[] }> {
    const parked = new Map<number, () => void>()
    const done = new Set<number>()
    let wake = () => {}
    const changed = () => wake()
    const results = contexts.map((start, actor) =>
      start(async (_, run) => {
        await new Promise<void>((resolve) => {
          parked.set(actor, resolve)
          changed()
        })
        return run()
      }).finally(() => {
        done.add(actor)
        changed()
      }),
    )
    const settled = Promise.allSettled(results)
    const choices: number[] = []
    while (done.size < contexts.length) {
      while (parked.size + done.size < contexts.length) await new Promise<void>((resolve) => (wake = resolve))
      const actors = [...parked.keys()].sort()
      if (actors.length === 0) break
      const actor = actors[order[choices.length] ?? 0]
      choices.push(actors.length)
      const release = parked.get(actor)!
      parked.delete(actor)
      release()
    }
    return { choices, results: await settled }
  }

  /** 順番を全部試す */
  async function everyOrder(check: (order: number[]) => Promise<number[]>): Promise<number> {
    let tried = 0
    const visit = async (prefix: number[]): Promise<void> => {
      const choices = await check(prefix)
      tried++
      for (let i = prefix.length; i < choices.length; i++)
        for (let pick = 1; pick < choices[i]; pick++) await visit([...prefix, ...Array<number>(i - prefix.length).fill(0), pick])
    }
    await visit([])
    return tried
  }

  for (const [name, gap] of [["同じ時刻", 0], ["前の tick の持ち時間が切れた1分後", MINUTE]] as const)
    for (const start of ["初めて", "2回目から"])
      test(`${start}の更新が${name}に重なっても、どの順番でも、トークンを2度使わず、生きた値が D1 に残り、どちらも止まらない`, async () => {
        const seen = new Set<string>()
        const tried = await everyOrder(async (order) => {
          const t = setup()
          const at = start === "初めて" ? T0 : T0 + 6 * HOUR
          if (start !== "初めて") await t.settle(T0)
          const before = t.freee.refreshes.length
          const { choices, results } = await interleave(order, [0, gap].map((late) => (around) => t.take(at + late, t.context(around))))
          expect(results.filter((r) => r.status === "rejected")).toEqual([])
          expect(t.freee.refreshes).toHaveLength(before + 1)
          expect((await t.stored()).tokens).toMatchObject({ refreshToken: t.freee.refreshToken, accessToken: t.freee.accessToken! })
          expect((await t.take(at + 2 * MINUTE))?.accessToken).toBe(t.freee.accessToken!)
          seen.add(results.map((r) => (r.status === "fulfilled" && r.value !== null ? "読めた" : "待つ")).join())
          return choices
        })
        expect(tried).toBeGreaterThanOrEqual(10)
        // 片方が更新を終えてから読んだ順では、もう片方はそのまま使える
        expect([...seen].sort()).toEqual(["待つ,待つ", "待つ,読めた", "読めた,待つ"])
      })

  test("持ち時間を大きく過ぎた tick が、ほかの tick の後に invalid_grant を受けても、D1 に新しい値があれば止まらない", async () => {
    const t = setup()
    let isFirst = true
    const slow = t.context(async (operation, run) => {
      // 印を付けた後に長く止まり、その間にほかの tick が更新を終える
      if (operation === "fetch" && isFirst) {
        isFirst = false
        expect(await t.settle(T0 + CLAIM_MS + MINUTE)).toBe("access-1")
      }
      return run()
    })
    expect(await t.take(T0, slow)).toBeNull()
    expect(t.freee.refreshes).toEqual(["refresh-0", "refresh-0"])
    expect((await t.take(T0 + CLAIM_MS + 3 * MINUTE))?.accessToken).toBe("access-1")
  })
})

describe("断られたとき", () => {
  const failing = async (answer: () => Response | null) => {
    const t = setup()
    t.freee.answerToken = answer
    return { t, error: await failureOf(t.take(T0)) }
  }

  test("invalid_grant と、アプリの値の誤りは auth で止める", async () => {
    for (const [code, hint] of [["invalid_grant", "認可し直し、SOURCE_FREEE を入れ直す"], ["invalid_client", "clientId と clientSecret"], ["unauthorized_client", "clientId と clientSecret"]])
      for (const status of [400, 401]) {
        const { error } = await failing(() => tokenError(status, code))
        expect([error.constructor, error.kind]).toEqual([PollError, "auth"])
        expect(error.message).toContain(code)
        expect(error.message).toContain(hint)
      }
  })

  test("429 は limited にし、時刻があれば渡す。更新トークンは使われていないので、後で同じ値から取れる", async () => {
    const { t, error } = await failing(() => new Response("{}", { status: 429, headers: { "retry-after": "900" } }))
    expect([error.kind, error.retryAt]).toEqual(["limited", T0 + 900_000])
    expect((await failing(() => new Response("", { status: 429 }))).error).toMatchObject({ kind: "limited", retryAt: null })
    t.freee.answerToken = null
    expect(await t.settle(T0 + 15 * MINUTE)).toBe("access-1")
  })

  test("ほかの失敗は止めない。次も同じ更新トークンで試す", async () => {
    const answers: (() => Response)[] = [
      () => new Response("<html>", { status: 503 }),
      () => tokenError(400, "invalid_request"),
      () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com/" } }),
      () => new Response("{"),
      () => Response.json({ access_token: "access-x", expires_in: 21600 }),
    ]
    for (const answer of answers) {
      const { t, error } = await failing(answer)
      expect(error.constructor).toBe(Error)
      expect(secretsIn(error.message)).toEqual([])
      t.freee.answerToken = null
      expect(await t.settle(T0 + 30 * MINUTE)).toBe("access-1")
    }
  })

  test("更新トークンだけが届いたら、それを書いてから失敗にする。期限の短すぎるアクセストークンで、毎分取り直さない", async () => {
    for (const body of [{ refresh_token: "refresh-1" }, { refresh_token: "refresh-1", access_token: "a\nb" }, { refresh_token: "refresh-1", access_token: "access-1", expires_in: 60 }]) {
      const { t, error } = await failing(() => Response.json(body))
      expect(error.constructor).toBe(Error)
      expect((await t.stored()).tokens?.refreshToken).toBe("refresh-1")
    }
  })

  test("つながらないときの文に、要求の中身が入らない", async () => {
    const t = setup()
    const error = await failureOf(t.take(T0, t.context(async (operation, run) => {
      if (operation === "fetch") throw new DOMException(`timeout ${SECRET.refreshToken} ${SECRET.clientSecret}`, "TimeoutError")
      return run()
    })))
    expect(error.message).toBe("freee のトークンのエンドポイントの応答を受け取れない（TimeoutError）")
  })

  test("トークンの要求だけ、Core の10秒より長く待つ", async () => {
    const t = setup()
    let given: RequestInit | undefined
    await t.take(T0, { ...t.context(), fetch: (input, init) => ((given = init), t.freee.fetch(input, init)) })
    expect(given?.signal).toBeInstanceOf(AbortSignal)
    expect(given?.redirect).toBeUndefined()
  })
})
