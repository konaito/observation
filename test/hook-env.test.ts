import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test"
import { hookDeps, type HookEnv } from "../src/server/hook-env"

const DB = {} as D1Database
const TARGETS = '{"notify":{"origin":"https://notify.example.com"}}'
const deps = (env: Omit<HookEnv, "DB">) => hookDeps({ DB, ...env }, {})
const thrown = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    return error as Error
  }
  throw new Error("投げなかった")
}

test("設定の無い導入先では、宛先も秘密の値も空になる", () => {
  for (const env of [{}, { HOOK_TARGETS: "", HOOK_SECRETS: "" }]) {
    const { targets, secrets } = deps(env)
    expect([Object.keys(targets), Object.keys(secrets)]).toEqual([[], []])
  }
})
test("vars と secret から、宛先と秘密の値を読む", () => {
  const readers = {}
  const d = hookDeps({ DB, HOOK_TARGETS: TARGETS, HOOK_SECRETS: '{"notify":{"token":"a b"},"gone":{"token":"c"}}' }, readers)
  expect(d.targets.notify).toEqual({ origin: "https://notify.example.com" })
  expect(d.secrets.notify.token).toBe("a b")
  expect(d.readers).toBe(readers)
  expect(Math.abs(d.now() - Date.now())).toBeLessThan(1000)
})
test("宛先の approval を読み、true か false でなければ止める。黙って無くすと、承認の要る宛先へ承認なしで送る", () => {
  const read = (approval: unknown) => deps({ HOOK_TARGETS: JSON.stringify({ notify: { origin: "https://notify.example.com", approval } }) }).targets.notify
  for (const approval of [true, false]) expect(read(approval)).toEqual({ origin: "https://notify.example.com", approval })
  expect(Object.keys(read(undefined))).toEqual(["origin"])
  for (const approval of ["true", 1, null, {}]) expect(() => read(approval)).toThrow("HOOK_TARGETS の notify の approval")
})
test("継承した名前は、宛先にも秘密の値にもならない", () => {
  const d = deps({ HOOK_TARGETS: TARGETS, HOOK_SECRETS: '{"notify":{"token":"x"}}' })
  for (const name of ["constructor", "toString", "__proto__"]) expect([d.targets[name], d.secrets[name], d.secrets.notify[name]]).toEqual([undefined, undefined, undefined] as never)
})
test("https のほかの宛先は、手元で確認を飛ばしたときだけ使える", () => {
  const local = '{"fake":{"origin":"http://127.0.0.1:5341"}}'
  expect(deps({ HOOK_TARGETS: local, DEV_NO_AUTH: "1" }).targets.fake.origin).toBe("http://127.0.0.1:5341")
  for (const DEV_NO_AUTH of [undefined, "", "0", "true"]) expect(() => deps({ HOOK_TARGETS: local, DEV_NO_AUTH })).toThrow("HOOK_TARGETS の fake")
  for (const origin of ["ftp://127.0.0.1", "javascript:alert(1)", "data:,x", "http://127.0.0.1:5341/", "x", ""]) expect(() => deps({ HOOK_TARGETS: JSON.stringify({ fake: { origin } }), DEV_NO_AUTH: "1" })).toThrow("HOOK_TARGETS の fake")
  for (const text of ["x", "[]", "null", '"a"', '{"a":1}', '{"a":{}}']) expect(() => deps({ HOOK_TARGETS: text })).toThrow("HOOK_TARGETS")
})

describe("秘密の値を出さない", () => {
  const secret = "s3cr3t-value"
  test("HOOK_SECRETS が読めないときの例外に、値の一部も入れない", () => {
    const broken = [
      secret,
      `{"notify":{"token":"${secret}"`,
      `{"notify":{"token":"${secret}"}} x`,
      `{"notify":{token:"${secret}"}}`,
      `{"notify":"${secret}"}`,
      `["${secret}"]`,
      `"${secret}"`,
      `{"notify":{"token":["${secret}"]}}`,
      `{"notify":{"token":"${secret}\\n"}}`,
      `{"notify":{"token":"${secret}あ"}}`,
      `{"${secret}":1}`,
      '{"notify":{"token":""}}',
    ]
    for (const HOOK_SECRETS of broken) {
      const error = thrown(() => deps({ HOOK_TARGETS: TARGETS, HOOK_SECRETS }))
      expect(error.message).toStartWith("HOOK_SECRETS は ")
      for (const part of [secret, secret.slice(0, 5), secret.slice(-5)]) expect(`${error.message}\n${error.stack}`).not.toContain(part)
      expect(error.cause).toBeUndefined()
    }
  })
  test("宛先が無ければ HOOK_SECRETS を読まない。targets を空にして止められる", () => {
    expect(Object.keys(deps({ HOOK_TARGETS: "", HOOK_SECRETS: "x" }).secrets)).toEqual([])
  })

  const error = spyOn(console, "error").mockImplementation(() => {})
  afterEach(() => error.mockClear())
  afterAll(() => error.mockRestore())
  test("ログの行にある秘密の値を伏せる", () => {
    const { log } = deps({ HOOK_TARGETS: TARGETS, HOOK_SECRETS: JSON.stringify({ notify: { id: "s3cr3t", token: secret }, other: { key: "$&.*" } }) })
    log(`tick send: bad header Bearer ${secret}, ${secret}, s3cr3t, $&.*`)
    log("hook h_1 stopped")
    expect(error.mock.calls).toEqual([["tick send: bad header Bearer ***, ***, ***, ***"], ["hook h_1 stopped"]])
  })
})

test("fetch は、渡した要求をそのまま送る", async () => {
  const sent = spyOn(globalThis, "fetch").mockImplementation((async () => new Response("ok")) as never)
  const init = { method: "POST", redirect: "manual" } as const
  const { fetch } = deps({})
  expect(await (await fetch("https://notify.example.com/a", init)).text()).toBe("ok")
  expect(sent.mock.calls).toEqual([["https://notify.example.com/a", init]])
  sent.mockRestore()
})

test("source ごとの境界の決まりを、設定の vars から作る", () => {
  const source = { id: "mail", kind: "gmail", credential: "default", labels: ["INBOX"], everyMinutes: 5, retentionDays: 90, expose: ["resource.title"] }
  const { boundaries } = deps({ SOURCES: JSON.stringify([source]), ACCESS_EVENT_CLIENTS: "a.access=ci" })
  expect(boundaries.mail.expose).toEqual(["resource.title"])
  expect(Object.keys(boundaries)).toEqual(expect.arrayContaining(["github", "watch", "schedule", "hook", "source", "manual", "ci", "mail"]))
})

test("AI に送る値の境界には、AI に渡さない source の決まりを入れない", () => {
  const source = { credential: "default", labels: ["INBOX"], everyMinutes: 5, retentionDays: 90, expose: [] }
  const { boundaries, aiBoundaries = {}, judge } = deps({ SOURCES: JSON.stringify([{ ...source, id: "mail", kind: "gmail" }, { ...source, id: "mail-ai", kind: "gmail", aiAccess: true }]), ACCESS_EVENT_CLIENTS: "a.access=ci" })
  expect(Object.keys(boundaries).filter((id) => !Object.hasOwn(aiBoundaries, id))).toEqual(["mail"])
  expect(judge ?? null).toBeNull()
})
test("既定の通知先を読む。宛先が targets に無ければ無いものとし、形が違えば止める", () => {
  const notify = (text: string, targets = '{"discord":{"origin":"https://discord.com"}}') => deps({ HOOK_TARGETS: targets, HOOK_NOTIFY: text }).notify
  expect(notify('{"kind":"discord","target":"discord","site":"https://observation.example.com"}')).toEqual({ kind: "discord", target: "discord", site: "https://observation.example.com" })
  expect(notify('{"kind":"discord","target":"discord"}')).toEqual({ kind: "discord", target: "discord" })
  expect([notify(""), notify('{"kind":"discord","target":"discord"}', ""), notify('{"kind":"discord","target":"gone"}')]).toEqual([null, null, null])
  for (const text of ['{"kind":"slack","target":"discord"}', '{"target":"discord"}', '{"kind":"discord","target":1}', '{"kind":"discord","target":"discord","site":1}', "[]", "x"]) expect(() => notify(text)).toThrow("HOOK_NOTIFY")
})
