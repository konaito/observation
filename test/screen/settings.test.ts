import type { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import * as settingsRoute from "../../routes/(screen)/settings"
import { voidConfig, type Settings } from "../../lib/settings"
import { createHook, updateHook } from "../../src/core/hooks/store"
import { costCeiling } from "../../src/core/judge"
import type { HookDefinition } from "../../src/core/hooks/types"
import { secretPresence } from "../../src/server/screen/secrets"
import { LEGACY_ENV_NAMES } from "../../src/server/action-env"
import { ENABLED_HOOKS } from "../../src/server/screen/settings"
import { migratedDatabase, sqliteExecutor } from "../helpers/sqlite"
import { elementsIn, screenApp, shapeOf, type Element } from "./helpers"

const CLIENTS = ["1", "2", "3", "4", "5"].map((digit) => `${"ab".repeat(15)}0${digit}.access`)

const SETTINGS: Settings = {
  name: "observation",
  allowedAccounts: ["example"],
  access: {
    teamDomain: "https://example.cloudflareaccess.com",
    aud: "0".repeat(64),
    apiClientIds: [CLIENTS[0], CLIENTS[1]],
    hookClientIds: [CLIENTS[2]],
    eventClients: [{ clientId: CLIENTS[3], source: "ci" }],
    mcp: { aud: "1".repeat(64), proposers: ["owner@example.com", CLIENTS[4]] },
  },
  action: { url: "https://action.example.com", senders: ["example"] },
  targets: { notify: { origin: "https://notify.example.com" }, guarded: { origin: "https://guarded.example.com", approval: true } },
  watches: [{ id: "status", target: "notify", path: "/watched-path.json", headers: { authorization: "Bearer {{secret.watchKey}}" } }],
  sources: [
    { id: "gmail", kind: "gmail", credential: "default", labels: ["INBOX"] },
    { id: "gcal", kind: "gcal", credential: "second", calendars: ["owner@example.com"] },
    { id: "slack", kind: "slack", credential: "default", workspace: "example", channels: ["C0123456789"] },
    { id: "freee", kind: "freee", credential: "default", companyId: 1234567 },
  ],
  ai: { provider: "anthropic", model: "claude-haiku-5-5", price: { inputPerMTok: 0.1, outputPerMTok: 0.5 } },
}

const varsOf = (settings: Settings) => (voidConfig(settings) as { worker: { vars: Record<string, string> } }).worker.vars

/** seed と length を変えると、名前と形が同じで、値だけが違う秘密の値になる */
function secretsOf(seed: string, length = 24): Record<string, string> {
  let made = 0
  const value = () => new Bun.CryptoHasher("sha512").update(`${seed}${(made += 1)}`).digest("base64").slice(0, length)
  return {
    GITHUB_WEBHOOK_SECRET: value(),
    ACTION_ACCESS_CLIENT_ID: value(),
    ACTION_ACCESS_CLIENT_SECRET: value(),
    ACTION_API_TOKEN: value(),
    ACTION_MODEL: value(),
    HOOK_SECRETS: JSON.stringify({ notify: { token: value(), watchKey: value() }, guarded: { token: value() } }),
    SOURCE_GOOGLE: JSON.stringify({ default: { clientId: value(), clientSecret: value(), refreshToken: value() }, second: { clientId: value(), clientSecret: value(), refreshToken: value() } }),
    SOURCE_SLACK: JSON.stringify({ default: { signingSecret: value() } }),
    SOURCE_FREEE: JSON.stringify({ default: { clientId: value(), clientSecret: value(), refreshToken: value() } }),
    AI_API_KEY: value(),
  }
}

const valuesIn = (secrets: Record<string, string>) => Object.values(secrets).flatMap((text) => (text.startsWith("{") ? Object.values(JSON.parse(text) as Record<string, Record<string, string>>).flatMap((entry) => Object.values(entry)) : [text]))

const WINDOW = 5
/** 値の続いた5文字のうち、HTML にあるもの。HTML はエスケープを戻した形も見る */
function leaksOf(html: string, values: string[]): string[] {
  const decoded = html.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&")
  return values.flatMap((value) => Array.from({ length: value.length - WINDOW + 1 }, (_, i) => value.slice(i, i + WINDOW)).filter((part) => html.includes(part) || decoded.includes(part)))
}

const definition = (over: Partial<HookDefinition["action"]> & { name?: string } = {}): HookDefinition => {
  const { name = "example", ...action } = over
  return { name, trigger: { event: "test.thing.updated" }, conditions: [], action: { type: "http", target: "notify", method: "POST", path: "/hook-path", headers: { authorization: "Scheme {{secret.token}}" }, body: { text: "hook-body" }, ...action } }
}

async function addHook(db: Database, value: HookDefinition, enabled = true): Promise<string> {
  const made = await createHook(sqliteExecutor(db), { definition: value, enabled, createdBy: null }, Date.now())
  if (!made.ok) throw new Error(made.error)
  return made.hook.id
}

async function open(env: Record<string, unknown>, db = migratedDatabase()) {
  const app = screenApp({ "/settings": settingsRoute as never }, { env, db })
  const response = await app.get("/settings")
  return { status: response.status, html: await response.text(), counts: app.counts() }
}

const rowsWith = (html: string, name: string) => elementsIn(html).filter(({ attributes }) => attributes[name] !== undefined)
const missingIn = (html: string) => rowsWith(html, "data-kind").map(({ attributes }) => [attributes["data-kind"], attributes["data-name"], attributes["data-state"]].join(" "))
const rowOf = (html: string, name: string, value: string): Element["attributes"] | undefined => rowsWith(html, name).find(({ attributes }) => attributes[name] === value)?.attributes
/** 足りないものの1行の HTML */
const missingRow = (html: string, name: string) => html.split("<tr ").find((row) => row.includes("data-kind=") && row.includes(`data-name="${name}"`))!.split("</tr>")[0]

const FULL = { ...varsOf(SETTINGS), ...secretsOf("a") }

describe("秘密の値を出さない", () => {
  const hooks = async () => {
    const db = migratedDatabase()
    await addHook(db, definition())
    await addHook(db, definition({ name: "missing", headers: { authorization: "Scheme {{secret.gone}}" } }))
    return db
  }
  test("値を入れた環境の HTML に、どの値の一部も出ない。サービストークンの client id も出ない", async () => {
    const { status, html } = await open(FULL, await hooks())
    expect(status).toBe(200)
    expect(leaksOf(html, [...valuesIn(secretsOf("a")), ...CLIENTS.map((id) => id.slice(0, 32))])).toEqual([])
  })
  test("形の違う値と、JSON でなく生の値を貼った secret でも、値の一部も出ない", async () => {
    const pasted = Object.fromEntries(Object.keys(secretsOf("b")).map((name, i) => [name, valuesIn(secretsOf("b"))[i]]))
    const { status, html } = await open({ ...varsOf(SETTINGS), ...pasted }, await hooks())
    expect(status).toBe(200)
    expect(leaksOf(html, Object.values(pasted))).toEqual([])
    const nested = { HOOK_SECRETS: JSON.stringify({ notify: { token: `${"値".repeat(6)}xyzzy-1` } }), SOURCE_GOOGLE: JSON.stringify({ default: { clientId: "qz7 vk9 wj3" } }) }
    expect(leaksOf((await open({ ...FULL, ...nested }, await hooks())).html, [`${"値".repeat(6)}xyzzy-1`, "qz7 vk9 wj3"])).toEqual([])
  })
  test("値と長さを変えても、出るものは変わらない", async () => {
    const db = await hooks()
    const of = async (secrets: Record<string, string>) => (await open({ ...varsOf(SETTINGS), ...secrets }, db)).html.replace(/nonce="[^"]*"/, "")
    const short = secretsOf("c", 7)
    const long = secretsOf("d", 61)
    expect(secretPresence({ ...varsOf(SETTINGS), ...short })).toEqual(secretPresence({ ...varsOf(SETTINGS), ...long }))
    expect(await of(short)).toBe(await of(long))
  })
  test("この調べは、値の頭の5文字と、エスケープした値を見つける", () => {
    expect(leaksOf("<td>abcde…</td>", ["abcdefgh"])).toEqual(["abcde"])
    expect(leaksOf("<td>a&lt;b&amp;c</td>", ["a<b&c"])).toEqual(["a<b&c"])
    expect(new Set(valuesIn(secretsOf("a"))).size).toBe(19)
    expect(valuesIn(secretsOf("a")).filter((value) => valuesIn(secretsOf("d")).includes(value))).toEqual([])
  })
  test("Hook と watch の定義の中身（path、header の文、本文）は出さない", async () => {
    const { html } = await open(FULL, await hooks())
    for (const text of ["hook-path", "hook-body", "Scheme", "watched-path", "Bearer"]) expect([text, html.includes(text)]).toEqual([text, false])
  })
  test("env.ts の secret を1つも落とさず、知らない名前を足していない", () => {
    const names = [...readFileSync(join(import.meta.dir, "../../env.ts"), "utf8").matchAll(/^ {2}([A-Z][A-Z0-9_]*): string\(\)/gm)].map(([, name]) => name)
    expect(names.length).toBeGreaterThan(5)
    expect([...secretPresence({}).map(({ name }) => name), ...LEGACY_ENV_NAMES.filter((name) => names.includes(name))].sort()).toEqual(names.sort())
    expect(LEGACY_ENV_NAMES.filter((name) => names.includes(name))).toHaveLength(4)
  })
})

describe("足りないもの", () => {
  test("全部そろえば、足りないものは無い", async () => {
    const db = migratedDatabase()
    await addHook(db, definition())
    const { html } = await open(FULL, db)
    expect(missingIn(html)).toEqual([])
    expect(rowOf(html, "data-testid", "missing")?.["data-count"]).toBe("0")
  })
  test("設定も秘密の値も無くても開き、Access と webhook の署名の値だけを足りないと言う", async () => {
    const { status, html } = await open({})
    expect(status).toBe(200)
    expect(missingIn(html)).toEqual(["secret GITHUB_WEBHOOK_SECRET absent", "access teamDomain absent", "access aud absent"])
    expect(rowOf(html, "data-testid", "no-sources")).toBeDefined()
    expect(rowOf(html, "data-testid", "no-targets")).toBeDefined()
    expect(new Set(rowsWith(html, "data-secret").map(({ attributes }) => attributes["data-state"]))).toEqual(new Set(["absent"]))
  })
  test("有効な Hook が使う、HOOK_SECRETS に無い名前が出る。どの Hook が使うかと、その画面へのリンクが付く", async () => {
    const db = migratedDatabase()
    const id = await addHook(db, definition({ name: "送る", headers: { a: "{{secret.token}} {{secret.gone}}", b: "{{secret.gone}}" } }))
    const { html } = await open(FULL, db)
    expect(missingIn(html)).toEqual(["hook-secret notify.gone absent"])
    expect(missingRow(html, "notify.gone")).toContain(`href="/hooks/${id}"`)
    expect(missingRow(html, "notify.gone")).toContain("bunx void secret put HOOK_SECRETS")
    expect(rowsWith(html, "data-testid").filter(({ attributes }) => attributes["data-testid"] === "hook-secret" && attributes["data-name"] === "gone").map(({ attributes }) => attributes["data-state"])).toEqual(["absent"])
  })
  test("path だけで使う名前も出る。path と headers の両方で使う名前は1行にまとめる", async () => {
    const db = migratedDatabase()
    const id = await addHook(db, definition({ path: "/hooks/{{secret.room}}/{{secret.gone}}", headers: { a: "{{secret.gone}}" } }))
    await addHook(db, definition({ path: "/{{secret.token}}", headers: undefined }))
    const { html } = await open(FULL, db)
    expect(missingIn(html)).toEqual(["hook-secret notify.room absent", "hook-secret notify.gone absent"])
    expect(missingRow(html, "notify.room")).toContain(`href="/hooks/${id}"`)
  })
  test("同じ名前が別の宛先にだけあるときと、継承した名前も、無いと言う", async () => {
    const db = migratedDatabase()
    await addHook(db, definition({ target: "guarded", headers: { a: "{{secret.watchKey}}", b: "{{secret.constructor}}" } }))
    expect(missingIn((await open(FULL, db)).html)).toEqual(["hook-secret guarded.watchKey absent", "hook-secret guarded.constructor absent"])
  })
  test("止まっている Hook と、前の版だけが使う名前は出さない", async () => {
    const db = migratedDatabase()
    await addHook(db, definition({ headers: { a: "{{secret.stopped}}" } }), false)
    const id = await addHook(db, definition({ headers: { a: "{{secret.before}}" } }))
    const saved = await updateHook(sqliteExecutor(db), id, { version: 1, definition: definition() } as never, Date.now())
    expect(saved.ok).toBe(true)
    expect(missingIn((await open(FULL, db)).html)).toEqual([])
  })
  test("watches の header が使う名前も出る。Hook の行と見分けられる", async () => {
    const env = { ...FULL, HOOK_SECRETS: JSON.stringify({ notify: { token: "x" } }) }
    const { html } = await open(env)
    expect(missingIn(html)).toEqual(["hook-secret notify.watchKey absent"])
    expect(missingRow(html, "notify.watchKey")).toContain('data-watch="status"')
    expect(missingRow(html, "notify.watchKey")).not.toContain("data-hook")
  })
  test("有効な Hook の宛先が設定に無いと出る。止まっている Hook の宛先は出さない", async () => {
    const db = migratedDatabase()
    const id = await addHook(db, definition({ name: "迷子", target: "removed", headers: {} }))
    await addHook(db, definition({ target: "unused", headers: {} }), false)
    const { html } = await open(FULL, db)
    expect(missingIn(html)).toEqual(["target removed absent"])
    expect(missingRow(html, "removed")).toContain(`href="/hooks/${id}"`)
    expect(missingRow(html, "removed")).toContain("迷子")
    expect(rowOf(html, "data-target", "removed")?.["data-state"]).toBe("absent")
  })
  test("宛先が1つも無い設定でも、Hook の秘密の値がある、無いを言い当てる", async () => {
    const db = migratedDatabase()
    await addHook(db, definition({ headers: { a: "{{secret.token}} {{secret.gone}}" } }))
    const { html } = await open({ ...FULL, HOOK_TARGETS: "", WATCHES: "" }, db)
    expect(missingIn(html)).toEqual(["target notify absent", "hook-secret notify.gone absent"])
  })
  test("HOOK_SECRETS の形が違えば、名前ごとでなく1行で出る。宛先が無ければ使わないので出さない", async () => {
    const db = migratedDatabase()
    await addHook(db, definition())
    for (const wrong of ["xyzzy", "[]", '{"notify":"xyzzy"}', '{"notify":{"token":""}}', '{"notify":{"token":1}}']) {
      const { status, html } = await open({ ...FULL, HOOK_SECRETS: wrong }, db)
      expect([wrong, status, missingIn(html)]).toEqual([wrong, 200, ["secret HOOK_SECRETS malformed"]])
      expect((await open({ ...FULL, HOOK_SECRETS: wrong, HOOK_TARGETS: "", WATCHES: "" })).html).not.toContain('data-name="HOOK_SECRETS"')
    }
  })
  test("Source の secret は、使う Source があるときだけ足りないと言う。1つの credential の欠けも見つける", async () => {
    const without = { ...FULL, SOURCE_GOOGLE: undefined, SOURCE_SLACK: undefined, SOURCE_FREEE: "" }
    expect(missingIn((await open(without)).html)).toEqual(["secret SOURCE_GOOGLE absent", "secret SOURCE_SLACK absent", "secret SOURCE_FREEE absent"])
    expect(missingIn((await open({ ...without, SOURCES: "[]" })).html)).toEqual([])
    const google = JSON.parse(FULL.SOURCE_GOOGLE)
    const half = await open({ ...FULL, SOURCE_GOOGLE: JSON.stringify({ default: google.default }) })
    expect(missingIn(half.html)).toEqual(["secret SOURCE_GOOGLE malformed"])
    expect(missingRow(half.html, "SOURCE_GOOGLE")).toContain("second")
    for (const wrong of ["xyzzy", "[]", '{"default":{}}']) {
      const { status, html } = await open({ ...FULL, SOURCE_SLACK: wrong })
      expect([wrong, status, missingIn(html)]).toEqual([wrong, 200, ["secret SOURCE_SLACK malformed"]])
    }
  })
  test("Yonabe の値の使い道は、設定したラベル名で出す。ACTION_LABEL が空か無ければ yonabe", () => {
    const usesOf = (env: Record<string, unknown>) => secretPresence(env).filter(({ name }) => ["ACTION_API_TOKEN", "ACTION_MODEL"].includes(name)).flatMap(({ uses }) => uses)
    const standard = ["yonabeラベルと、issueの画面でrunとPRを読む", "yonabeラベルのモデル。無ければYonabeの既定"]
    expect([usesOf(FULL), usesOf({ ...FULL, ACTION_LABEL: "" })]).toEqual([standard, standard])
    expect(usesOf({ ...FULL, ACTION_LABEL: "acme-bot" })).toEqual(["acme-botラベルと、issueの画面でrunとPRを読む", "acme-botラベルのモデル。無ければYonabeの既定"])
  })
  test("Yonabe の値は、URL があれば、ラベルを Hook に任せていても要る。/item が run と PR を読む。モデルは無くてもよい。AI の鍵は、設定の ai があるときだけ要る", async () => {
    const without = { ...FULL, ACTION_ACCESS_CLIENT_ID: undefined, ACTION_ACCESS_CLIENT_SECRET: undefined, ACTION_API_TOKEN: undefined, ACTION_MODEL: undefined, AI_API_KEY: undefined }
    const yonabe = ["ACTION_ACCESS_CLIENT_ID", "ACTION_ACCESS_CLIENT_SECRET", "ACTION_API_TOKEN"].map((name) => `secret ${name} absent`)
    expect(missingIn((await open(without)).html)).toEqual(["secret AI_API_KEY absent", ...yonabe])
    expect(missingIn((await open({ ...without, AI_SETTINGS: "" })).html)).toEqual(yonabe)
    const handedOver = { AI_SETTINGS: "", ACTION_HOOK: "h_0123456789ab" }
    expect(missingIn((await open({ ...without, ...handedOver })).html)).toEqual(yonabe)
    const useOf = async (env: Record<string, unknown>, name: string) => rowOf((await open(env)).html, "data-secret", name)?.["data-use"]
    expect([await useOf({ ...FULL, ...handedOver }, "ACTION_API_TOKEN"), await useOf({ ...FULL, ...handedOver }, "ACTION_MODEL"), await useOf(FULL, "ACTION_MODEL")]).toEqual(["needed", "unused", "optional"])
    expect(missingIn((await open({ ...without, AI_SETTINGS: "", ACTION_URL: "" })).html)).toEqual([])
  })
})

describe("前の名前（YONABE_…）で入っている値", () => {
  const SECRET_NAMES = ["ACTION_ACCESS_CLIENT_ID", "ACTION_ACCESS_CLIENT_SECRET", "ACTION_API_TOKEN", "ACTION_MODEL"]
  const former = (env: Record<string, unknown>) => Object.fromEntries(Object.entries(env).map(([name, value]) => [name.replace(/^ACTION_/, "YONABE_"), value]))
  const legacyOf = async (env: Record<string, unknown>) => {
    const { html } = await open(env)
    return SECRET_NAMES.map((name) => [rowOf(html, "data-secret", name)?.["data-state"], rowOf(html, "data-secret", name)?.["data-legacy"]])
  }
  test("変数も secret も前の名前だけの導入先は、足りないものが無い。行は新しい名前で出て、入っている前の名前と入れ直し方を言う", async () => {
    const env = former(FULL)
    expect(Object.keys(env).filter((name) => name.startsWith("ACTION_"))).toEqual([])
    const { html } = await open(env)
    expect(missingIn(html)).toEqual([])
    expect(await legacyOf(env)).toEqual([["present", "YONABE_ACCESS_CLIENT_ID"], ["present", "YONABE_ACCESS_CLIENT_SECRET"], ["present", "YONABE_API_TOKEN"], ["present", "YONABE_MODEL"]])
    expect(html).toContain("前の名前のYONABE_API_TOKENで入っている。<code>bunx void secret put ACTION_API_TOKEN</code>で入れ直す")
    expect(leaksOf(html, valuesIn(secretsOf("a")))).toEqual([])
  })
  test("新しい名前で入れた値には、前の名前を出さない。両方あるときも出さない", async () => {
    expect(await legacyOf(FULL)).toEqual(SECRET_NAMES.map(() => ["present", undefined]))
    expect(await legacyOf({ ...former(FULL), ...FULL })).toEqual(SECRET_NAMES.map(() => ["present", undefined]))
    expect((await open(FULL)).html).not.toContain("前の名前の")
  })
  test("設定の節だけを action に書き換え、secret は前の名前のままでも、足りないものは無い。1つだけ入れ直した途中でも同じ", async () => {
    const oldSecrets = Object.fromEntries(Object.entries(former(FULL)).filter(([name]) => SECRET_NAMES.some((s) => name === s.replace("ACTION_", "YONABE_"))))
    const newVars = Object.fromEntries(Object.entries(FULL).filter(([name]) => !SECRET_NAMES.includes(name)))
    expect(missingIn((await open({ ...newVars, ...oldSecrets })).html)).toEqual([])
    expect(await legacyOf({ ...newVars, ...oldSecrets, ACTION_API_TOKEN: FULL.ACTION_API_TOKEN })).toEqual([["present", "YONABE_ACCESS_CLIENT_ID"], ["present", "YONABE_ACCESS_CLIENT_SECRET"], ["present", undefined], ["present", "YONABE_MODEL"]])
  })
  test("どちらの名前にも無ければ、新しい名前で足りないと言う", async () => {
    const without = Object.fromEntries(Object.entries(FULL).filter(([name]) => !SECRET_NAMES.includes(name)))
    expect(missingIn((await open({ ...without, AI_API_KEY: FULL.AI_API_KEY })).html)).toEqual(["ACTION_ACCESS_CLIENT_ID", "ACTION_ACCESS_CLIENT_SECRET", "ACTION_API_TOKEN"].map((name) => `secret ${name} absent`))
  })
})

describe("AI の判定", () => {
  const LIMITS = { usdPerCall: 0.01, usdPerDay: 0.5, callsPerDay: 5, callsPerHookPerDay: 3, testCallsPerDay: 2 }
  const env = { ...FULL, AI_SETTINGS: JSON.stringify({ ...SETTINGS.ai, limits: LIMITS }) }
  function calls(db: Database, count: number, { nusd = 1_000, test = false, ago = 1_000 }: { nusd?: number; test?: boolean; ago?: number } = {}) {
    for (let i = 0; i < count; i++)
      db.prepare("INSERT INTO ai_calls (id, hook_id, judgment_id, at, model, cost_nusd, state) VALUES (?, 'h_000000000000', ?, ?, 'example', ?, 'done')").run(crypto.randomUUID(), test ? null : crypto.randomUUID(), Date.now() - ago, nusd)
  }
  const judgeJob = (db: Database, over: Record<string, number | string>) => {
    const row = { name: "judge", updated_at: Date.now(), ...over }
    db.prepare(`INSERT INTO jobs (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row))
  }
  const stateOf = async (db: Database, over: Record<string, unknown> = {}) => rowOf((await open({ ...env, ...over }, db)).html, "data-testid", "ai")?.["data-state"]

  test("モデルと、直近24時間の回数、試した回数、額、上限が出る。24時間より前は数えない", async () => {
    const db = migratedDatabase()
    calls(db, 2, { nusd: 87_400 })
    calls(db, 1, { nusd: 500_000, test: true })
    calls(db, 4, { ago: 25 * 60 * 60_000 })
    const { html } = await open(env, db)
    expect(html).toContain("claude-haiku-5-5")
    expect(rowOf(html, "data-ai", "calls")).toMatchObject({ "data-count": "3", "data-limit": "5" })
    expect(rowOf(html, "data-ai", "test-calls")).toMatchObject({ "data-count": "1", "data-limit": "2" })
    expect(rowOf(html, "data-ai", "cost")).toMatchObject({ "data-nusd": "674800", "data-limit": "0.5" })
    expect(html).toContain("0.000675ドル")
    expect(missingIn(html)).toEqual([])
  })
  test("状態を、動いている、鍵が無い、止まった、待っている、上限に達した、で分ける", async () => {
    expect(await stateOf(migratedDatabase())).toBe("ready")
    expect(await stateOf(migratedDatabase(), { AI_API_KEY: undefined })).toBe("no-key")
    expect(await stateOf(migratedDatabase(), { AI_SETTINGS: "" })).toBe("unconfigured")
    const stopped = migratedDatabase()
    judgeJob(stopped, { stopped_reason: "auth", stopped_at: Date.UTC(2026, 0, 2) })
    expect(await stateOf(stopped)).toBe("stopped")
    const paused = migratedDatabase()
    judgeJob(paused, { next_at: Date.now() + 60_000 })
    expect(await stateOf(paused)).toBe("paused")
    const four = migratedDatabase()
    calls(four, 4)
    expect(await stateOf(four)).toBe("ready")
    calls(four, 1)
    expect(await stateOf(four)).toBe("limited")
  })
  test("額の上限は、次の1回の最悪の額を足して超えるときに、達したと言う", async () => {
    const worst = costCeiling(SETTINGS.ai!.price)
    for (const [over, state] of [
      [0, "ready"],
      [1, "limited"],
    ] as const) {
      const db = migratedDatabase()
      calls(db, 1, { nusd: 500_000_000 - worst + over })
      expect([over, await stateOf(db)]).toEqual([over, state])
    }
  })
  test("鍵か設定の誤りで止まると、足りないものに出る。上限と混雑は出さない", async () => {
    const db = migratedDatabase()
    judgeJob(db, { stopped_reason: "auth", stopped_at: Date.UTC(2026, 0, 2) })
    const { html } = await open(env, db)
    expect(missingIn(html)).toEqual(["ai-stopped ai stopped"])
    expect(missingRow(html, "ai")).toContain("2026-01-02T00:00:00.000Z")
    const busy = migratedDatabase()
    calls(busy, 5)
    judgeJob(busy, { next_at: Date.now() + 60_000 })
    expect(missingIn((await open(env, busy)).html)).toEqual([])
  })
  test("鍵の末尾に改行があれば、形が違うと言う。値は出さない", async () => {
    const { html } = await open({ ...env, AI_API_KEY: "qz7vk9wj3x\n" })
    expect(missingIn(html)).toEqual(["secret AI_API_KEY malformed"])
    expect(leaksOf(html, ["qz7vk9wj3x"])).toEqual([])
    expect(rowOf(html, "data-testid", "ai")?.["data-state"]).toBe("no-key")
  })
  test("設定に ai が無いのに、有効な Hook が AI の判定を使えば、その Hook と一緒に出る。判定の無い Hook と、止まっている Hook は出さない", async () => {
    const db = migratedDatabase()
    const judged = { ...definition({ name: "判定する" }), conditions: [{ path: "judgment.match", op: "eq" as const, value: true, judge: { question: "急ぐか", fields: ["event.after.title"] } }] }
    const id = await addHook(db, judged)
    await addHook(db, { ...judged, name: "止めた" }, false)
    await addHook(db, { ...definition({ name: "判定しない" }), conditions: [{ path: "event.after.title", op: "eq", value: "judge" }] })
    const { html } = await open({ ...env, AI_SETTINGS: "" }, db)
    expect(missingIn(html)).toEqual(["ai-settings ai absent"])
    expect(missingRow(html, "ai").match(/data-hook="[^"]*"/g)).toEqual([`data-hook="${id}"`])
    expect(missingIn((await open(env, db)).html)).toEqual([])
  })
})

describe("Source、宛先、Access の節", () => {
  function job(db: Database, name: string, over: Record<string, number | string | null>) {
    const row = { name, next_at: null, failures: 0, last_error: null, updated_at: Date.now(), stopped_reason: null, stopped_at: null, ...over }
    db.prepare(`INSERT INTO jobs (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row))
  }
  test("止まった Source は足りないものに理由と時刻が出る。失敗が続くだけのものは節にだけ出る", async () => {
    const db = migratedDatabase()
    job(db, "poll:gmail", { stopped_reason: "auth", stopped_at: Date.UTC(2026, 0, 2), last_error: "invalid_grant を返した" })
    job(db, "poll:freee", { failures: 3, last_error: "500 を返した" })
    job(db, "poll:gcal", {})
    const { html } = await open(FULL, db)
    expect(missingIn(html)).toEqual(["source gmail stopped"])
    expect(missingRow(html, "gmail")).toContain("invalid_grant を返した")
    expect(missingRow(html, "gmail")).toContain("2026-01-02T00:00:00.000Z")
    expect(Object.fromEntries(rowsWith(html, "data-source").map(({ attributes }) => [attributes["data-source"], attributes["data-state"]]))).toEqual({
      gmail: "stopped",
      gcal: "active",
      slack: "active",
      freee: "failing",
      github: "active",
      "watch:status": "active",
      ci: "active",
      manual: "active",
    })
  })
  test("宛先の承認の要否と、使う Hook と、Access の数が出る", async () => {
    const db = migratedDatabase()
    const id = await addHook(db, definition({ target: "guarded" }))
    const { html } = await open(FULL, db)
    expect(rowsWith(html, "data-target").map(({ attributes }) => attributes["data-target"])).toEqual(["notify", "guarded"])
    expect(rowsWith(html, "data-hook").map(({ attributes }) => attributes["data-hook"])).toEqual([id])
    expect(["apiClientIds", "hookClientIds", "eventClients"].map((key) => rowOf(html, "data-access", key)?.["data-count"])).toEqual(["2", "1", "1"])
    expect(["teamDomain", "aud", "mcp"].map((key) => rowOf(html, "data-access", key)?.["data-state"])).toEqual(["present", "present", "present"])
  })
  test("/mcp のアプリが無いことは Access の節で分かり、足りないものには入れない", async () => {
    const { html } = await open({ ...FULL, CF_ACCESS_MCP_AUD: "" })
    expect(rowOf(html, "data-access", "mcp")?.["data-state"]).toBe("absent")
    expect(missingIn(html)).toEqual([])
  })
  test("Hook の名前と失敗の記録が HTML として働かない", async () => {
    const shape = async (text: string) => {
      const db = migratedDatabase()
      await addHook(db, definition({ name: text, headers: { a: "{{secret.gone}}" } }))
      job(db, "poll:gmail", { stopped_reason: "auth", stopped_at: 1, last_error: text })
      return shapeOf((await open(FULL, db)).html)
    }
    expect(await shape('<script>x</script><img src="javascript:x">')).toEqual(await shape("ふつうの文"))
  })
  test("読む量は、11.1の上限に収まる。Hook が増えても変わらない", async () => {
    const db = migratedDatabase()
    for (let i = 0; i < 50; i++) await addHook(db, definition({ name: `hook ${i}`, headers: { a: `{{secret.gone${i}}}` } }))
    const { html, counts } = await open(FULL, db)
    expect(missingIn(html)).toHaveLength(50)
    const received = new Set(rowsWith(html, "data-source").map(({ attributes }) => attributes["data-source"])).size
    expect(counts.batches).toBe(2)
    expect(counts.statements).toBe(6 + received)
    expect((await open({ ...FULL, AI_SETTINGS: "" }, db)).counts.statements).toBe(4 + received)
  })
  test("有効な Hook を読む文は、版の表を全部読まない", () => {
    const plan = migratedDatabase().prepare(`EXPLAIN QUERY PLAN ${ENABLED_HOOKS.sql}`).all() as { detail: string }[]
    expect(plan.map(({ detail }) => detail).filter((detail) => detail.startsWith("SCAN") && !detail.includes("VIRTUAL TABLE"))).toEqual(["SCAN h"])
  })
})

describe("既定の通知先（notify）の Hook", () => {
  const WITH_NOTIFY: Settings = { ...SETTINGS, targets: { ...SETTINGS.targets, discord: { origin: "https://discord.com" } }, notify: { kind: "discord", target: "discord" } }
  const withAction = (name: string): HookDefinition => ({ name, trigger: { event: "test.thing.updated" }, conditions: [], action: { type: "notify" } })
  test("既定の通知先の宛先に、webhookId と webhookToken が無いと出る。入れれば足りないものは無い", async () => {
    const db = migratedDatabase()
    const id = await addHook(db, withAction("知らせる"))
    const lacking = await open({ ...varsOf(WITH_NOTIFY), ...secretsOf("a") }, db)
    expect([lacking.status, missingIn(lacking.html)]).toEqual([200, ["hook-secret discord.webhookId absent", "hook-secret discord.webhookToken absent"]])
    expect(missingRow(lacking.html, "discord.webhookId")).toContain(`href="/hooks/${id}"`)
    const secrets = secretsOf("a")
    const filled = { ...secrets, HOOK_SECRETS: JSON.stringify({ ...JSON.parse(secrets.HOOK_SECRETS), discord: { webhookId: "1", webhookToken: "t" } }) }
    expect(missingIn((await open({ ...varsOf(WITH_NOTIFY), ...filled }, db)).html)).toEqual([])
  })
  test("設定に notify が無くても開き、notify の Hook の行を宛先に数えない", async () => {
    const db = migratedDatabase()
    db.prepare("INSERT INTO hooks (id, version, enabled, after_event_id, active_since, created_at, updated_at) VALUES ('h_n', 1, 1, 0, 0, 0, 0)").run()
    db.prepare("INSERT INTO hook_versions (hook_id, version, definition, created_at) VALUES ('h_n', 1, ?, 0)").run(JSON.stringify(withAction("前に作った")))
    const { status, html } = await open(FULL, db)
    expect([status, missingIn(html)]).toEqual([200, []])
  })
})
