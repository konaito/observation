import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { AI_LIMITS, withLimits, type AiSetting } from "../../src/judges/settings"
import { hookDeps } from "../../src/server/hook-env"
import { judgeSettings, type JudgeEnv } from "../../src/server/judge-env"
import { startFakeAi, type FakeAi } from "../../scripts/fake-ai"

const KEY = 'fake-key/"q"\\b+&=%x'
const SETTING: AiSetting = { provider: "anthropic", model: "claude-haiku-5-5", price: { inputPerMTok: 0.1, outputPerMTok: 0.5 } }
const vars = (setting: AiSetting) => JSON.stringify(withLimits(setting))
const DB = {} as D1Database
const input = { question: "[fake:yes]", data: { "event.payload.body": "hello" }, untrusted: ["event.payload.body"] }
const neverFetch = async (): Promise<Response> => {
  throw new Error("呼ばない")
}

let fake: FakeAi
beforeAll(() => {
  fake = startFakeAi({ key: KEY })
})
afterAll(() => fake.stop())

describe("設定の ai と鍵がそろったときだけ作る", () => {
  test("どちらかが無ければ null", () => {
    for (const env of [{}, { AI_SETTINGS: vars(SETTING) }, { AI_API_KEY: KEY }, { AI_SETTINGS: vars(SETTING), AI_API_KEY: "" }, { AI_SETTINGS: "", AI_API_KEY: KEY }] as JudgeEnv[]) {
      expect(judgeSettings(env, neverFetch)).toBeNull()
    }
  })
  test("手で壊した AI_SETTINGS は、投げずに null", () => {
    for (const AI_SETTINGS of ["x", "null", "[]", '"a"', "{}", '{"provider":"anthropic","model":"m"}']) expect(judgeSettings({ AI_SETTINGS, AI_API_KEY: KEY }, neverFetch)).toBeNull()
  })
  test("そろえば、単価と上限は設定から渡す", () => {
    const settings = judgeSettings({ AI_SETTINGS: vars({ ...SETTING, limits: { callsPerDay: 10, callsPerHookPerDay: 5 } }), AI_API_KEY: KEY }, neverFetch)!
    expect(settings.judge.model).toBe("claude-haiku-5-5")
    expect(settings.price).toEqual(SETTING.price)
    expect(settings.limits).toEqual({ ...AI_LIMITS, callsPerDay: 10, callsPerHookPerDay: 5 })
  })
  test("空白や改行の混じった鍵は、呼ばずに broken auth", async () => {
    for (const AI_API_KEY of [`${KEY}\n`, ` ${KEY}`, "a b", "鍵"]) {
      const answer = await judgeSettings({ AI_SETTINGS: vars(SETTING), AI_API_KEY }, neverFetch)!.judge.judge(input, new AbortController().signal)
      expect(answer).toEqual({ kind: "broken", reason: "auth", detail: "AI_API_KEY を、空白の無い ASCII の文字で入れる" })
    }
  })
})

describe("http:// の baseUrl", () => {
  test("DEV_NO_AUTH で動いていなければ、呼ばずに broken config", async () => {
    const before = fake.requests.length
    for (const DEV_NO_AUTH of [undefined, "", "0", "true"]) {
      const settings = judgeSettings({ AI_SETTINGS: vars({ ...SETTING, baseUrl: fake.url }), AI_API_KEY: KEY, DEV_NO_AUTH }, (url, init) => fetch(url, init))!
      expect(await settings.judge.judge(input, new AbortController().signal)).toMatchObject({ kind: "broken", reason: "config" })
    }
    expect(fake.requests.length).toBe(before)
  })
  test("DEV_NO_AUTH が 1 なら、偽の AI に送る", async () => {
    const settings = judgeSettings({ AI_SETTINGS: vars({ ...SETTING, baseUrl: fake.url }), AI_API_KEY: KEY, DEV_NO_AUTH: "1" }, (url, init) => fetch(url, init))!
    expect(await settings.judge.judge(input, new AbortController().signal)).toMatchObject({ kind: "answer", match: true })
  })
  test("https:// の baseUrl はそのまま使う", async () => {
    const urls: string[] = []
    const settings = judgeSettings({ AI_SETTINGS: vars({ ...SETTING, baseUrl: "https://ai.example.com" }), AI_API_KEY: KEY }, async (url, init) => {
      urls.push(url)
      return fetch(`${fake.url}/v1/messages`, init)
    })!
    expect(await settings.judge.judge(input, new AbortController().signal)).toMatchObject({ kind: "answer", match: true })
    expect(urls).toEqual(["https://ai.example.com/v1/messages"])
  })
})

describe("指紋", () => {
  const env: JudgeEnv = { AI_SETTINGS: vars(SETTING), AI_API_KEY: KEY }
  const of = (e: JudgeEnv) => judgeSettings(e, neverFetch)!.fingerprint()
  test("同じ設定と鍵なら同じで、鍵を含まない", async () => {
    const value = await of(env)
    expect(value).toMatch(/^[0-9a-f]{16}$/)
    expect(await of({ ...env })).toBe(value)
  })
  test("設定の ai、鍵、DEV_NO_AUTH のどれが変わっても変わる", async () => {
    const base = await of(env)
    const changed = [
      { ...env, AI_SETTINGS: vars({ ...SETTING, model: "claude-haiku-5-6" }) },
      { ...env, AI_SETTINGS: vars({ ...SETTING, limits: { callsPerDay: 10 } }) },
      { ...env, AI_API_KEY: `${KEY}2` },
      { ...env, DEV_NO_AUTH: "1" },
    ]
    for (const e of changed) expect(await of(e)).not.toBe(base)
  })
})

describe("hookDeps", () => {
  test("設定が無ければ judge は null で、ほかは今までどおり", () => {
    const deps = hookDeps({ DB }, {})
    expect(deps.judge).toBeNull()
    expect(Object.keys(deps.targets)).toEqual([])
  })
  test("設定と鍵があれば judge を渡す", async () => {
    const deps = hookDeps({ DB, AI_SETTINGS: vars({ ...SETTING, baseUrl: fake.url }), AI_API_KEY: KEY, DEV_NO_AUTH: "1" }, {})
    expect(deps.judge?.judge.model).toBe("claude-haiku-5-5")
    expect(await deps.judge!.judge.judge(input, new AbortController().signal)).toMatchObject({ kind: "answer", match: true })
  })
  test("log の行にある AI の鍵を、宛先の有無によらず伏せる", () => {
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      const line = `raw ${KEY} json ${JSON.stringify(KEY)} url ${encodeURIComponent(KEY)}`
      for (const HOOK_TARGETS of [undefined, '{"notify":{"origin":"https://notify.example.com"}}']) {
        hookDeps({ DB, HOOK_TARGETS, HOOK_SECRETS: '{"notify":{"token":"tok3n-value"}}', AI_API_KEY: KEY }, {}).log(`${line} tok3n-value`)
      }
      const [noTargets, withTargets] = error.mock.calls.map(([logged]) => String(logged))
      expect(noTargets).toBe('raw *** json "***" url *** tok3n-value')
      expect(withTargets).toBe('raw *** json "***" url *** ***')
    } finally {
      error.mockRestore()
    }
  })
})
