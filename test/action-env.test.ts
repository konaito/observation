import type { Database } from "bun:sqlite"
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { actionEnvName, actionVars, legacyNameUsed, LEGACY_ENV_NAMES } from "../src/server/action-env"
import { configOf, labelOf, yonabeBranchOf } from "../src/server/yonabe"
import { migratedDatabase, sqliteD1 } from "./helpers/sqlite"

let sqlite: Database = migratedDatabase()
const real = await import("void/db")
const current = new Proxy({} as ReturnType<typeof drizzle>, {
  get(_, key) {
    const d = drizzle(sqlite)
    const value = Reflect.get(d, key)
    return typeof value === "function" ? value.bind(d) : value
  },
})
mock.module("void/db", () => ({ ...real, db: current }))
const { linkYonabePr, startYonabe, yonabeRowsFor } = await import("../src/server/yonabe-db")

const REPO = "example/sandbox"
const NOW = Date.parse("2026-12-27T03:00:00Z")
const NEW = {
  ACTION_URL: "https://action.example.com",
  ACTION_SENDERS: "example",
  ACTION_ACCESS_CLIENT_ID: "new-id.access",
  ACTION_ACCESS_CLIENT_SECRET: "new-secret",
  ACTION_API_TOKEN: "yon_new",
}
const OLD = {
  YONABE_URL: "https://yonabe.example.com",
  YONABE_SENDERS: "example",
  YONABE_ACCESS_CLIENT_ID: "old-id.access",
  YONABE_ACCESS_CLIENT_SECRET: "old-secret",
  YONABE_API_TOKEN: "yon_old",
}

type FetchCall = { url: string; headers: Record<string, string> }
let calls: FetchCall[] = []
let branch = "action/issue-7-abc123"
const realFetch = globalThis.fetch

beforeEach(() => {
  sqlite = migratedDatabase()
  calls = []
  branch = "action/issue-7-abc123"
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), headers: init?.headers as Record<string, string> })
    return Response.json({ run: { id: "r_fake0001", state: "queued", branch, threadUrl: null, prNumber: null, prUrl: null, error: null } }, { status: 202 })
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
})

const labeled = (label: string) => ({
  action: "labeled",
  label: { name: label },
  repository: { full_name: REPO, owner: { login: "example" } },
  sender: { login: "example" },
  issue: { number: 7, title: "t", state: "open" },
})
const pullRequest = (ref: string) => ({ pull_request: { number: 501, html_url: `https://github.com/${REPO}/pull/501`, head: { ref } } })
const rows = () => sqlite.query("SELECT delivery_id, outcome, branch, pr_number FROM yonabe_requests ORDER BY delivery_id").all() as { delivery_id: string; outcome: string; branch: string | null; pr_number: number | null }[]

async function request(delivery: string, env: object, label = "yonabe") {
  const work = await startYonabe(env, "issues", labeled(label), delivery, REPO, NOW)
  await work?.()
}

describe("変数と secret の名前", () => {
  test("新しい名前を読み、空か無いときだけ前の名前を読む。名前ごとに決める", () => {
    expect(actionVars(NEW)).toEqual({ url: NEW.ACTION_URL, senders: "example", label: "", hook: "", clientId: "new-id.access", clientSecret: "new-secret", token: "yon_new", model: "" })
    expect(actionVars(OLD)).toEqual({ url: OLD.YONABE_URL, senders: "example", label: "", hook: "", clientId: "old-id.access", clientSecret: "old-secret", token: "yon_old", model: "" })
    expect(actionVars({ ...OLD, ...NEW })).toEqual(actionVars(NEW))
    expect(actionVars({ ...OLD, ACTION_URL: "", ACTION_API_TOKEN: "yon_new", ACTION_LABEL: undefined, YONABE_LABEL: "acme-bot", YONABE_HOOK: "h_0123456789ab", YONABE_MODEL: "m" })).toMatchObject({ url: OLD.YONABE_URL, token: "yon_new", clientId: "old-id.access", label: "acme-bot", hook: "h_0123456789ab", model: "m" })
    expect(actionVars({ ACTION_URL: 1, YONABE_URL: null })).toMatchObject({ url: "" })
  })
  test("前の名前から読んだときだけ、その名前を返す", () => {
    expect([legacyNameUsed(OLD, "token"), legacyNameUsed(NEW, "token"), legacyNameUsed({ ...OLD, ...NEW }, "token"), legacyNameUsed({}, "token")]).toEqual(["YONABE_API_TOKEN", null, null, null])
    expect([actionEnvName("clientId"), actionEnvName("model")]).toEqual(["ACTION_ACCESS_CLIENT_ID", "ACTION_MODEL"])
    expect(LEGACY_ENV_NAMES).toEqual(["YONABE_URL", "YONABE_SENDERS", "YONABE_LABEL", "YONABE_HOOK", "YONABE_ACCESS_CLIENT_ID", "YONABE_ACCESS_CLIENT_SECRET", "YONABE_API_TOKEN", "YONABE_MODEL"])
  })
  test("ラベル名と頼む先は、新しい名前が勝つ", () => {
    expect([labelOf({ ACTION_LABEL: "acme-bot", YONABE_LABEL: "old-bot" }), labelOf({ YONABE_LABEL: "old-bot" }), labelOf({ ACTION_LABEL: "" }), labelOf({})]).toEqual(["acme-bot", "old-bot", "yonabe", "yonabe"])
    expect(configOf({ ...OLD, ...NEW, ACTION_MODEL: " m " })).toEqual({ baseUrl: NEW.ACTION_URL, clientId: "new-id.access", clientSecret: "new-secret", token: "yon_new", model: "m" })
    expect(configOf({ ...NEW, ACTION_API_TOKEN: "", YONABE_API_TOKEN: "yon_old" })?.token).toBe("yon_old")
    expect(configOf({ ...NEW, ACTION_API_TOKEN: "" })).toBeNull()
  })
})

describe("受け口は、どちらの名前の導入先でも同じように頼む", () => {
  test.each([
    ["新しい名前だけ", NEW, "https://action.example.com/api/runs", "Bearer yon_new", "new-id.access"],
    ["前の名前だけ", OLD, "https://yonabe.example.com/api/runs", "Bearer yon_old", "old-id.access"],
    ["変数は新しい名前、secret は前の名前", { ACTION_URL: NEW.ACTION_URL, ACTION_SENDERS: "example", YONABE_ACCESS_CLIENT_ID: "old-id.access", YONABE_ACCESS_CLIENT_SECRET: "old-secret", YONABE_API_TOKEN: "yon_old" }, "https://action.example.com/api/runs", "Bearer yon_old", "old-id.access"],
  ])("%s", async (_name, env, url, authorization, clientId) => {
    await request("d-1", env)
    expect(calls.map((c) => [c.url, c.headers.authorization, c.headers["cf-access-client-id"]])).toEqual([[url, authorization, clientId]])
    expect(rows()).toEqual([{ delivery_id: "d-1", outcome: "accepted", branch: "action/issue-7-abc123", pr_number: null }])
  })
  test("ACTION_HOOK があれば呼ばずに pending で残し、ACTION_LABEL の名前のラベルだけを拾う", async () => {
    const env = { ...NEW, ACTION_HOOK: "h_0123456789ab", ACTION_LABEL: "acme-bot", YONABE_LABEL: "yonabe" }
    await request("d-custom", env, "acme-bot")
    await request("d-former", env, "yonabe")
    expect(calls).toEqual([])
    expect(rows().map((r) => [r.delivery_id, r.outcome])).toEqual([["d-custom", "pending"]])
    const { binding } = sqliteD1(sqlite)
    expect((await yonabeRowsFor({ ...env, DB: binding }, REPO, 7)).map((r) => [r.deliveryId, r.hook?.state])).toEqual([["d-custom", "no-event"]])
  })
  test("ACTION_SENDERS にいない人のラベルは頼まない", async () => {
    await request("d-1", { ...NEW, ACTION_SENDERS: "someone", YONABE_SENDERS: "example" })
    expect([calls.length, rows().map((r) => r.outcome)]).toEqual([0, ["skipped"]])
  })
})

describe("run のブランチの接頭辞", () => {
  test("action/ と yonabe/ で始まる head だけを run のブランチとして読む", () => {
    const of = (ref: unknown) => yonabeBranchOf("pull_request", { pull_request: { number: 9, html_url: "u", head: { ref } } })
    expect(of("action/issue-7-abc123")).toEqual({ branch: "action/issue-7-abc123", number: 9, url: "u" })
    expect(of("yonabe/issue-7-abc123")).toEqual({ branch: "yonabe/issue-7-abc123", number: 9, url: "u" })
    for (const ref of ["actions/issue-7", "feature/action/issue-7", "action", "Action/issue-7", "yonabe-x/issue-7", "", 7, null]) expect([ref, of(ref)]).toEqual([ref, null])
    expect(yonabeBranchOf("issues", { pull_request: { number: 9, head: { ref: "action/x" } } })).toBeNull()
  })
  test.each(["action/issue-7-abc123", "yonabe/issue-7-abc123"])("%s の PR が届くと、その run の行に PR を結ぶ", async (ref) => {
    branch = ref
    await request("d-1", NEW)
    await linkYonabePr("pull_request", pullRequest("feature/other"), REPO, NOW)
    expect(rows()[0]).toMatchObject({ branch: ref, pr_number: null })
    await linkYonabePr("pull_request", pullRequest(ref), REPO, NOW)
    expect(rows()).toEqual([{ delivery_id: "d-1", outcome: "accepted", branch: ref, pr_number: 501 }])
  })
})
