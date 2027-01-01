import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { LOCAL_SETTINGS, parseSettings, voidConfig } from "../lib/settings"
import { costCeiling } from "../src/core/judge"
import { AI_LIMITS, aiIn } from "../src/judges/settings"

const example = () => JSON.parse(readFileSync(new URL("../observation.config.example.json", import.meta.url), "utf8"))
const access = { teamDomain: "https://example.cloudflareaccess.com", aud: "0".repeat(64) }
const base = { name: "a", allowedAccounts: ["example"] }

test("例の設定ファイルは検査を通り、全部の値が Worker の vars に届く", () => {
  const c = voidConfig(parseSettings(example()))
  expect(c.worker?.vars).toEqual({
    CF_ACCESS_TEAM_DOMAIN: "https://example.cloudflareaccess.com",
    CF_ACCESS_AUD: "0".repeat(64),
    ACCESS_API_CLIENT_IDS: "",
    ACCESS_HOOK_CLIENT_IDS: "",
    ACCESS_EVENT_CLIENTS: `${"0".repeat(32)}.access=ci`,
    ALLOWED_ACCOUNTS: "example",
    GITHUB_PAYLOAD_RETENTION_DAYS: "90",
    ACTION_URL: "https://action.example.com",
    ACTION_SENDERS: "example",
    ACTION_LABEL: "action",
    ACTION_HOOK: "",
    REPO_ALIASES: "example/old-name=example/new-name",
    DEFAULT_ISSUE_REPO: "example/new-name",
    BARE_REF_REPOS: "example/new-name",
    IGNORED_REF_PREFIXES: "oldtracker",
    HOOK_TARGETS: '{"notify":{"origin":"https://notify.example.com"},"discord":{"origin":"https://discord.com"}}',
    HOOK_NOTIFY: '{"kind":"discord","target":"discord","site":"https://observation.example.com"}',
    WATCHES: '[{"id":"status","target":"notify","path":"/status.json","everyMinutes":15,"select":"incidents"}]',
    SOURCES: JSON.stringify([
      { everyMinutes: 5, retentionDays: 90, expose: [], id: "gmail", kind: "gmail", credential: "default", labels: ["INBOX"] },
      { everyMinutes: 5, retentionDays: 90, expose: [], id: "gcal", kind: "gcal", credential: "default", calendars: ["owner@example.com"], minutesSource: "meeting" },
      { everyMinutes: 10, retentionDays: 90, expose: ["event.payload.text"], id: "meeting", kind: "meeting", credential: "default", senders: ["notes@example.com"] },
      { retentionDays: 90, expose: [], credential: "default", includeBots: false, id: "slack", kind: "slack", workspace: "example", channels: ["C0123456789"], aiAccess: false },
      { everyMinutes: 15, retentionDays: 90, expose: [], lookbackDays: 180, id: "freee", kind: "freee", credential: "default", companyId: 1234567 },
    ]),
    AI_SETTINGS: JSON.stringify({
      provider: "anthropic",
      model: "claude-haiku-5-5",
      price: { inputPerMTok: 0.1, outputPerMTok: 0.5 },
      limits: { usdPerCall: 0.01, usdPerDay: 0.5, callsPerDay: 300, callsPerHookPerDay: 50, testCallsPerDay: 20 },
    }),
    CF_ACCESS_MCP_AUD: "1".repeat(64),
    ACCESS_MCP_PROPOSERS: "owner@example.com",
  })
})
test("Hook のキーを書かない設定からは、足す前と同じ vars ができ、足した名前は空になる", () => {
  const { targets, notify, watches, sources, ai, githubPayloadRetentionDays, ...rest } = example()
  const { hookClientIds, eventClients, mcp, ...beforeAccess } = rest.access
  const { label, ...beforeAction } = rest.action
  const { ACCESS_HOOK_CLIENT_IDS, ACCESS_EVENT_CLIENTS, HOOK_TARGETS, HOOK_NOTIFY, WATCHES, SOURCES, ACTION_LABEL, ACTION_HOOK, AI_SETTINGS, CF_ACCESS_MCP_AUD, ACCESS_MCP_PROPOSERS, GITHUB_PAYLOAD_RETENTION_DAYS, ...before } = voidConfig(parseSettings({ ...rest, access: beforeAccess, action: beforeAction })).worker?.vars as Record<string, string>
  expect([ACCESS_HOOK_CLIENT_IDS, ACCESS_EVENT_CLIENTS, HOOK_TARGETS, HOOK_NOTIFY, WATCHES, ACTION_LABEL, ACTION_HOOK]).toEqual(["", "", "", "", "", "", ""])
  expect([AI_SETTINGS, CF_ACCESS_MCP_AUD, ACCESS_MCP_PROPOSERS]).toEqual(["", "", ""])
  expect(SOURCES).toBe("[]")
  expect(GITHUB_PAYLOAD_RETENTION_DAYS).toBe("")
  expect(before).toEqual({
    CF_ACCESS_TEAM_DOMAIN: "https://example.cloudflareaccess.com",
    CF_ACCESS_AUD: "0".repeat(64),
    ACCESS_API_CLIENT_IDS: "",
    ALLOWED_ACCOUNTS: "example",
    ACTION_URL: "https://action.example.com",
    ACTION_SENDERS: "example",
    REPO_ALIASES: "example/old-name=example/new-name",
    DEFAULT_ISSUE_REPO: "example/new-name",
    BARE_REF_REPOS: "example/new-name",
    IGNORED_REF_PREFIXES: "oldtracker",
  })
  const emptied = voidConfig(parseSettings({ ...base, access: { ...access, hookClientIds: [], eventClients: [] }, targets: {}, watches: [] })).worker?.vars as Record<string, string>
  expect([emptied.ACCESS_HOOK_CLIENT_IDS, emptied.ACCESS_EVENT_CLIENTS, emptied.HOOK_TARGETS, emptied.WATCHES]).toEqual(["", "", "", ""])
})
test("必須は name と allowedAccounts だけで、省いた値は空になる", () => {
  const { cloudflare, worker } = voidConfig(parseSettings(base))
  expect(cloudflare?.d1_databases).toEqual([{ binding: "DB", database_name: "a", migrations_dir: "./db/migrations" }])
  const { ALLOWED_ACCOUNTS, SOURCES, ...rest } = worker?.vars as Record<string, string>
  expect(ALLOWED_ACCOUNTS).toBe("example")
  expect(SOURCES).toBe("[]")
  expect(new Set(Object.values(rest))).toEqual(new Set([""]))
  expect(voidConfig(parseSettings({ ...base, database: "b" })).cloudflare?.d1_databases?.[0]?.database_name).toBe("b")
})
test("Access の値がそろうまでは、公開先を1つも持たない", () => {
  for (const s of [LOCAL_SETTINGS, { ...base, domain: "a.example.com" }, { ...base, workersSubdomain: "example" }]) {
    const c = voidConfig(s).cloudflare
    expect([c?.workers_dev, c?.preview_urls, c?.routes]).toEqual([false, false, undefined])
  }
})
test("公開先は workers.dev か独自ドメインのどちらか1つで、プレビューの URL は出さない", () => {
  const dev = voidConfig({ ...base, access }).cloudflare
  expect([dev?.workers_dev, dev?.preview_urls, dev?.routes]).toEqual([true, false, undefined])
  const own = voidConfig({ ...base, domain: "a.example.com", access }).cloudflare
  expect([own?.workers_dev, own?.preview_urls, own?.routes]).toEqual([false, false, [{ pattern: "a.example.com", custom_domain: true }]])
})
test("トレースは、設定に何を書いても切っておく。外への fetch の URL が残り、path に入れた秘密の値が出る", () => {
  for (const s of [LOCAL_SETTINGS, parseSettings(base), parseSettings(example())]) expect(voidConfig(s).cloudflare?.observability).toEqual({ enabled: true, traces: { enabled: false } })
})

test("複数の値はカンマでつなぐ", () => {
  const id = (c: string) => `${c.repeat(32)}.access`
  const vars = voidConfig(
    parseSettings({
      ...base,
      allowedAccounts: ["example", "acme-inc"],
      access: { ...access, apiClientIds: [id("0"), id("0")] },
      repoAliases: [{ stored: "example/a", shown: "example/b" }, { stored: "example/c", shown: "acme/d.e" }],
      links: { bareRefRepos: ["example/b", "acme/x"], ignoredPrefixes: ["old tracker", "旧課題"] },
    }),
  ).worker?.vars
  expect(vars).toMatchObject({
    ALLOWED_ACCOUNTS: "example,acme-inc",
    ACCESS_API_CLIENT_IDS: `${id("0")},${id("0")}`,
    REPO_ALIASES: "example/a=example/b,example/c=acme/d.e",
    BARE_REF_REPOS: "example/b,acme/x",
    IGNORED_REF_PREFIXES: "old tracker,旧課題",
  })
})
const SECTIONS = [["action", "ACTION"], ["yonabe", "YONABE"]] as const
test.each(SECTIONS)("%s を書いたら url と senders が要る。頼める人がいないまま出さない", (key) => {
  const url = `https://${key}.example.com`
  for (const section of [{ url }, { url, senders: [] }]) expect(() => parseSettings({ ...base, [key]: section })).toThrow(`${key}.senders`)
  expect(() => parseSettings({ ...base, [key]: { senders: ["example"] } })).toThrow(`${key}.url`)
  expect(() => parseSettings({ ...base, [key]: { url: `http://${key}.example.com`, senders: ["example"] } })).toThrow(`${key}.url`)
  expect(parseSettings({ ...base, [key]: { url, senders: ["example", "github-actions[bot]"] } })[key]?.senders).toHaveLength(2)
})
test.each(SECTIONS)("%s.label は前後に空白が無く、改行と制御文字を含まない50文字までの名前だけを受け、書いたままの形で vars の %s_LABEL に渡す。書かなければ空になる", (key, prefix) => {
  const section = { url: `https://${key}.example.com`, senders: ["example"] }
  for (const label of ["", " ", " acme-bot", "acme-bot ", "acme\nbot", "acme-bot\n", "acme\tbot", "acme\u0000bot", "acme\u2028bot", "a".repeat(51), 1, null, true, ["acme-bot"]]) expect(() => parseSettings({ ...base, [key]: { ...section, label } })).toThrow(`${key}.label must be a label name of 1-50 characters`)
  for (const label of ["acme-bot", "Acme-Bot", "a", "ai: fix", "area/pr", "help wanted", "頼む", "a".repeat(50)]) expect(voidConfig(parseSettings({ ...base, [key]: { ...section, label } })).worker?.vars).toMatchObject({ [`${prefix}_LABEL`]: label })
  expect(voidConfig(parseSettings({ ...base, [key]: section })).worker?.vars).toMatchObject({ [`${prefix}_LABEL`]: "" })
  expect(voidConfig(parseSettings(base)).worker?.vars).toMatchObject({ ACTION_LABEL: "" })
})
test.each(SECTIONS)("%s.hook は Hook の id だけを受け、vars の %s_HOOK に渡す", (key, prefix) => {
  const section = { url: `https://${key}.example.com`, senders: ["example"] }
  for (const hook of ["", "h_", "h_0123456789a", "h_0123456789abc", "h_0123456789AB", "0123456789abcd", "h_0123456789ab\n", "h_0123456789ab:1", 1, null, true]) expect(() => parseSettings({ ...base, [key]: { ...section, hook } })).toThrow(`${key}.hook must be the id of a hook`)
  expect(voidConfig({ ...base, [key]: { ...section, hook: "h_0123456789ab" } }).worker?.vars).toMatchObject({ [`${prefix}_URL`]: section.url, [`${prefix}_SENDERS`]: "example", [`${prefix}_HOOK`]: "h_0123456789ab" })
})
test("action の節は vars を ACTION_ の名前で渡す。前の名前の yonabe で書いた設定は、同じ形を受け、vars も前の名前のまま渡す", () => {
  const { action: section, ...rest } = example()
  const [renamed, former] = [voidConfig(parseSettings({ ...rest, action: section })).worker?.vars, voidConfig(parseSettings({ ...rest, yonabe: section })).worker?.vars] as Record<string, string>[]
  const named = (vars: Record<string, string>, prefix: string) => Object.keys(vars).filter((name) => name.startsWith(prefix))
  expect([named(renamed, "ACTION_"), named(renamed, "YONABE_")]).toEqual([["ACTION_URL", "ACTION_SENDERS", "ACTION_LABEL", "ACTION_HOOK"], []])
  expect([named(former, "YONABE_"), named(former, "ACTION_")]).toEqual([["YONABE_URL", "YONABE_SENDERS", "YONABE_LABEL", "YONABE_HOOK"], []])
  expect(Object.fromEntries(Object.entries(renamed).map(([name, value]) => [name.replace(/^ACTION_/, "YONABE_"), value]))).toEqual(former)
  expect(named(voidConfig(parseSettings(base)).worker?.vars as Record<string, string>, "YONABE_")).toEqual([])
})
test("action の検査は yonabe と同じで、文には書いたほうの名前が出る。読んだ設定は書いたままの形で返す", () => {
  const url = "https://action.example.com"
  for (const action of [{ url }, { url, senders: [] }]) expect(() => parseSettings({ ...base, action })).toThrow("action.senders")
  expect(() => parseSettings({ ...base, action: { senders: ["example"] } })).toThrow("action.url must be like https://action.example.com")
  expect(() => parseSettings({ ...base, action: { url, senders: ["example"], label: " acme-bot" } })).toThrow("action.label must be a label name of 1-50 characters")
  expect(() => parseSettings({ ...base, action: { url, senders: ["example"], hook: "h_" } })).toThrow("action.hook must be the id of a hook")
  expect(() => parseSettings({ ...base, action: { url, senders: ["example"], model: "x" } })).toThrow('unknown key "action.model"')
  const written = { ...base, yonabe: { url, senders: ["example"] } }
  expect(parseSettings(written)).toBe(written as never)
  expect(parseSettings({ ...base, action: written.yonabe }).action).toEqual(written.yonabe)
})
test("action と yonabe の両方を書いた設定は、どちらを使うか決めずに止める", () => {
  const section = { url: "https://action.example.com", senders: ["example"] }
  expect(() => parseSettings({ ...base, action: section, yonabe: section })).toThrow('observation.config.json: "yonabe" is the former name of "action": write "action" only')
  expect(() => parseSettings({ ...base, action: section, yonabe: {} })).toThrow('write "action" only')
})
test("知らないキーと形の違う値は、既定に戻さずに止め、どこが違うかを言う", () => {
  const cases: [unknown, string][] = [
    [null, "JSON object"],
    [[], "JSON object"],
    [{ allowedAccounts: ["example"] }, "name"],
    [{ name: "a" }, "allowedAccounts"],
    [{ name: "a", allowedAccounts: [] }, "allowedAccounts"],
    [{ name: "a", allowedAccounts: "example" }, "allowedAccounts"],
    [{ name: "a", allowedAccounts: ["a,b"] }, "allowedAccounts[0]"],
    [{ ...base, name: "Bad Name" }, "name"],
    [{ ...base, acount: 1 }, '"acount"'],
    [{ ...base, accountId: "x" }, "accountId"],
    [{ ...base, domain: "https://a.example.com" }, "domain"],
    [{ ...base, domain: "a.example.workers.dev" }, "domain"],
    [{ ...base, workersSubdomain: "example.workers.dev" }, "workersSubdomain"],
    [{ ...base, database: "a b" }, "database"],
    [{ ...base, access: { teamDomain: "example", aud: access.aud } }, "access.teamDomain"],
    [{ ...base, access: { ...access, aud: "" } }, "access.aud"],
    [{ ...base, access: { ...access, other: 1 } }, '"access.other"'],
    [{ ...base, access: { ...access, apiClientIds: ["x"] } }, "access.apiClientIds[0]"],
    [{ ...base, repoAliases: {} }, "repoAliases"],
    [{ ...base, repoAliases: [{ stored: "example/a" }] }, "repoAliases[0].shown"],
    [{ ...base, repoAliases: [{ stored: "a", shown: "example/b" }] }, "repoAliases[0].stored"],
    [{ ...base, repoAliases: [{ stored: "example/a", shown: "Example/A" }] }, "more than once"],
    [{ ...base, repoAliases: [{ stored: "example/a", shown: "example/b" }, { stored: "example/b", shown: "example/c" }] }, "more than once"],
    [{ ...base, links: { bareRefs: [] } }, '"links.bareRefs"'],
    [{ ...base, links: { defaultIssueRepo: "x" } }, "links.defaultIssueRepo"],
    [{ ...base, links: { bareRefRepos: ["x"] } }, "links.bareRefRepos[0]"],
    [{ ...base, links: { ignoredPrefixes: ["a,b"] } }, "links.ignoredPrefixes[0]"],
    [{ ...base, links: { ignoredPrefixes: [""] } }, "links.ignoredPrefixes[0]"],
  ]
  for (const [input, message] of cases) expect(() => parseSettings(input)).toThrow(message)
})

const id = (c: string) => `${c.repeat(32)}.access`
test("書けるトークンと Event の送り手を、vars に渡す", () => {
  const vars = voidConfig(parseSettings({ ...base, access: { ...access, hookClientIds: [id("0")], eventClients: [{ clientId: id("0"), source: "ci" }] } })).worker?.vars
  expect(vars).toMatchObject({ ACCESS_HOOK_CLIENT_IDS: id("0"), ACCESS_EVENT_CLIENTS: `${id("0")}=ci` })
})
test("Event の送り手が名乗れない source と、1つのトークンに2つの source を断る", () => {
  const sources = (...names: unknown[]) => () => parseSettings({ ...base, access: { ...access, eventClients: names.map((source) => ({ clientId: id("0"), source })) } })
  for (const source of ["github", "github-2", "github-", "schedule", "watch", "manual", "hook", "source", "execution", "intervention", "judgment"]) expect(sources(source)).toThrow("reserved")
  for (const source of ["GitHub", "Hook", "", "a:b", "a=b", "a,b", "a b", "1a", "a".repeat(40), null, undefined]) expect(sources(source)).toThrow("access.eventClients[0].source")
  for (const source of ["ci", "githubby", "hooks", "my-watch", "executions", "my-intervention", "judgments"]) expect(sources(source)).not.toThrow()
  expect(sources("ci", "deploy")).toThrow("access.eventClients[1].clientId appears more than once")
})
test("宛先は https:// とホスト名だけ。パス、ポート、IP アドレス、localhost、自分の domain を断る", () => {
  const target = (origin: unknown, name = "notify") => () => parseSettings({ ...base, domain: "observation.example.com", targets: { [name]: { origin } } })
  for (const origin of ["https://notify.example.com", "https://a-b.c.example.com"]) expect(target(origin)).not.toThrow()
  const refused = [
    "http://notify.example.com",
    "notify.example.com",
    "//notify.example.com",
    "https://notify.example.com/",
    "https://notify.example.com/hooks",
    "https://notify.example.com?a=1",
    "https://notify.example.com#a",
    "https://notify.example.com:443",
    "https://notify.example.com:8443",
    "https://user:pass@example.com",
    "https://notify.example.com.",
    "https://NOTIFY.example.com",
    " https://notify.example.com",
    "https://notify.example.com\n",
    "https://127.0.0.1",
    "https://127.1",
    "https://2130706433",
    "https://0x7f.0.0.1",
    "https://[::1]",
    "https://localhost",
    "https://app.localhost",
    "https://notify",
    "",
    null,
    undefined,
  ]
  for (const origin of refused) expect(target(origin)).toThrow("targets.notify.origin")
  expect(target("https://observation.example.com")).toThrow("your own domain")
  for (const name of ["", "a b", "a.b", "1a", "__proto__x", "a".repeat(40)]) expect(target("https://notify.example.com", name)).toThrow("targets: ")
  expect(() => parseSettings(JSON.parse(`{"name":"a","allowedAccounts":["example"],"targets":{"__proto__":{"origin":"https://notify.example.com"}}}`))).toThrow("targets: ")
  expect(() => parseSettings({ ...base, targets: [] })).toThrow("targets must be a JSON object")
  expect(() => parseSettings({ ...base, targets: { notify: { origin: "https://notify.example.com", token: "value" } } })).toThrow('unknown key "targets.notify.token"')
})

test("宛先の approval は true か false だけを受け、vars の HOOK_TARGETS に渡す", () => {
  const origin = "https://notify.example.com"
  for (const approval of ["true", 1, null, {}]) expect(() => parseSettings({ ...base, targets: { notify: { origin, approval } } })).toThrow("targets.notify.approval must be true or false")
  expect((voidConfig({ ...base, targets: { notify: { origin, approval: true } } }).worker?.vars as Record<string, string>).HOOK_TARGETS).toBe(`{"notify":{"origin":"${origin}","approval":true}}`)
})

test("global_fetch_strictly_public は、globalFetchStrictlyPublic が true のときだけ付ける", () => {
  const flags = (s: object) => voidConfig(parseSettings({ ...base, ...s })).worker?.compatibility_flags
  for (const s of [{}, { globalFetchStrictlyPublic: false }, example()]) expect(flags(s)).toEqual(["nodejs_compat"])
  expect(flags({ globalFetchStrictlyPublic: true })).toEqual(["nodejs_compat", "global_fetch_strictly_public"])
  for (const given of ["true", 1, null, {}]) expect(() => parseSettings({ ...base, globalFetchStrictlyPublic: given })).toThrow("globalFetchStrictlyPublic must be true or false")
})

const targets = { notify: { origin: "https://notify.example.com" } }
const watch = { id: "status", target: "notify", path: "/status.json" }
const watches = (...given: unknown[]) => () => parseSettings({ ...base, targets, watches: given })
test("watch は間隔の既定を埋めて渡し、header には秘密の値の名前だけを書ける", () => {
  const headers = { authorization: "Bearer {{secret.token}}", accept: "application/json" }
  expect(JSON.parse((voidConfig(watches({ ...watch, headers }, { ...watch, id: "b", everyMinutes: 5 })()).worker?.vars as Record<string, string>).WATCHES)).toEqual([
    { ...watch, headers, everyMinutes: 15 },
    { ...watch, id: "b", everyMinutes: 5 },
  ])
})
test("watch の形の違う値を断る", () => {
  const cases: [unknown, string][] = [
    [{ ...watch, id: undefined }, "watches[0].id"],
    [{ ...watch, id: "a:b" }, "watches[0].id"],
    [{ ...watch, target: "other" }, "watches[0].target"],
    [{ ...watch, target: "constructor" }, "watches[0].target"],
    [{ ...watch, target: undefined }, "watches[0].target"],
    ...[undefined, "", "status.json", "//other.example.com/a", "/\\other.example.com", "/a/../b", "/a/%2e%2e/b", "/a b", "/a#b", "/状態", "https://other.example.com/", "/a\n"].map((path): [unknown, string] => [{ ...watch, path }, "watches[0].path"]),
    ...[4, 0, -15, 5.5, "15", Number.POSITIVE_INFINITY, null].map((everyMinutes): [unknown, string] => [{ ...watch, everyMinutes }, "watches[0].everyMinutes"]),
    ...["", ".", "a..b", "a.", 1].map((select): [unknown, string] => [{ ...watch, select }, "watches[0].select"]),
    ...["Host", "content-length", "Cookie", "a b", ""].map((name): [unknown, string] => [{ ...watch, headers: { [name]: "x" } }, "watches[0].headers"]),
    ...["a\r\nb: c", "{{event.after.title}}", "{{secret.}}", "{{ secret.token }}", "{{secret.token", "値", 1].map((value): [unknown, string] => [{ ...watch, headers: { "x-a": value } }, "watches[0].headers.x-a"]),
    [{ ...watch, headers: [] }, "watches[0].headers"],
    [{ ...watch, method: "POST" }, '"watches[0].method"'],
  ]
  for (const [input, message] of cases) expect(watches(input)).toThrow(message)
  expect(watches(watch, watch)).toThrow('watches[1].id "status" appears more than once')
  expect(() => parseSettings({ ...base, targets, watches: {} })).toThrow("watches must be an array")
  expect(() => parseSettings({ ...base, watches: [watch] })).toThrow("watches[0].target")
})
test("足したキーの誤りの文に、書いた値を出さない", () => {
  const secret = "s3cr3t-value"
  const inputs = [
    { ...base, HOOK_SECRETS: secret },
    { ...base, targets: { notify: { origin: `https://${secret}:x@example.com` } } },
    { ...base, targets: { notify: { origin: "https://notify.example.com", token: secret } } },
    { ...base, targets: { notify: secret } },
    { ...base, targets, watches: [{ ...watch, path: `/a b?token=${secret}` }] },
    { ...base, targets, watches: [{ ...watch, headers: { authorization: `${secret}\n` } }] },
  ]
  for (const input of inputs) {
    let message = ""
    try {
      parseSettings(input)
    } catch (error) {
      message = String(error)
    }
    expect(message).toContain("observation.config.json: ")
    expect(message).not.toContain(secret)
  }
})

const gmail = { id: "gmail", kind: "gmail", credential: "default", labels: ["INBOX"] }
const gcal = { id: "gcal", kind: "gcal", credential: "default", calendars: ["owner@example.com"] }
const meeting = { id: "meeting", kind: "meeting", credential: "default", senders: ["notes@example.com"] }
const slack = { id: "slack", kind: "slack", credential: "default", workspace: "example", channels: ["C0123456789"] }
const freee = { id: "freee", kind: "freee", credential: "default", companyId: 1234567 }
const observed = (...given: unknown[]) => () => parseSettings({ ...base, sources: given })
const sourcesIn = (settings: ReturnType<typeof parseSettings>) => JSON.parse((voidConfig(settings).worker?.vars as Record<string, string>).SOURCES)
const without = (source: Record<string, unknown>, key: string) => Object.fromEntries(Object.entries(source).filter(([k]) => k !== key))

test("sources を書かない設定と空の設定から作る構成は、足す前と SOURCES が [] になるほかは同じ", () => {
  const { sources, ...rest } = example()
  const plain = voidConfig(parseSettings(rest))
  expect((plain.worker?.vars as Record<string, string>).SOURCES).toBe("[]")
  expect(voidConfig(parseSettings({ ...rest, sources: [] }))).toEqual(plain)
})
test("何を読むかを決めるキーが無いか空なら、どの種類も止める", () => {
  const scopes: [Record<string, unknown>, string][] = [
    [gmail, "labels"],
    [gcal, "calendars"],
    [meeting, "senders"],
    [slack, "channels"],
    [freee, "companyId"],
  ]
  for (const [source, key] of scopes) {
    expect(observed(source)).not.toThrow()
    expect(observed(without(source, key))).toThrow(`sources[0].${key} is required: it decides what this source reads`)
    for (const empty of [[], null, "", {}]) expect(observed({ ...source, [key]: empty })).toThrow(`sources[0].${key}`)
  }
  for (const { source, key, max, entry } of [
    { source: gmail, key: "labels", max: 3, entry: (i: number) => `Label_${i}` },
    { source: gcal, key: "calendars", max: 5, entry: (i: number) => `c${i}@example.com` },
    { source: meeting, key: "senders", max: 10, entry: (i: number) => `n${i}@example.com` },
    { source: slack, key: "channels", max: 50, entry: (i: number) => `C${1000 + i}` },
  ]) {
    const entries = (n: number) => Array.from({ length: n }, (_, i) => entry(i))
    expect(observed({ ...source, [key]: entries(max) })).not.toThrow()
    expect(observed({ ...source, [key]: entries(max + 1) })).toThrow(`sources[0].${key} must have at most ${max} entries`)
    expect(observed({ ...source, [key]: [entry(0), entry(0)] })).toThrow(`sources[0].${key} has the same entry more than once`)
  }
})
test("Source の id は、Worker が使う名前、Event の送り手の source、ほかの Source と重ならない", () => {
  for (const id of ["github", "github-2", "github-", "schedule", "watch", "manual", "hook", "source", "execution", "intervention", "judgment", "retention"]) expect(observed({ ...gmail, id })).toThrow(`sources[0].id "${id}" is reserved`)
  for (const id of ["Gmail", "g", "", "1gmail", "-a", "gmail.work", "gmail/work", "gmail:work", "gmail_work", "%67mail", "gm ail", "gmail\n", "a".repeat(33), null, undefined, 1]) expect(observed({ ...gmail, id })).toThrow("sources[0].id must be")
  for (const id of ["gm", "gmail-work", "gmail2", "a".repeat(32), "hooks", "retention-2"]) expect(observed({ ...gmail, id })).not.toThrow()
  expect(observed(gmail, { ...slack, id: "gmail" })).toThrow('sources[1].id "gmail" appears more than once in sources')
  expect(() => parseSettings({ ...base, access: { ...access, eventClients: [{ clientId: id("0"), source: "gmail" }] }, sources: [slack, gmail] })).toThrow('sources[1].id "gmail" is already a source in access.eventClients')
})
test("既定を埋め、書いた値はそのまま渡す", () => {
  expect(sourcesIn(observed({ id: "chat", kind: "slack", workspace: "example", channels: ["C0123456789"] })())).toEqual([{ id: "chat", kind: "slack", credential: "default", workspace: "example", channels: ["C0123456789"], includeBots: false, retentionDays: 90, expose: [] }])
  const given = [
    { ...gmail, everyMinutes: 30, retentionDays: 1, expose: ["resource.title", "event.payload.from"] },
    { ...gcal, everyMinutes: 5, minutesSource: "notes" },
    { ...meeting, id: "notes", subjectIncludes: "議事録", everyMinutes: 5, retentionDays: 3650 },
    { ...slack, includeBots: true, credential: "second" },
    { ...freee, lookbackDays: 30, everyMinutes: 60 },
  ]
  expect(sourcesIn(observed(...given)())).toMatchObject(given)
})
test("Source の形の違う値を断る", () => {
  const cases: [unknown, string][] = [
    ["gmail", "sources[0] must be a JSON object"],
    [without(gmail, "kind"), "sources[0].kind must be one of gmail, gcal, meeting, slack, freee"],
    [{ ...gmail, kind: "drive" }, "sources[0].kind"],
    [{ ...gmail, kind: "constructor" }, "sources[0].kind"],
    [{ ...gmail, label: ["INBOX"] }, '"sources[0].label"'],
    [{ ...gmail, channels: ["C0123456789"] }, '"sources[0].channels"'],
    [{ ...slack, everyMinutes: 5 }, '"sources[0].everyMinutes"'],
    ...[gmail, gcal, meeting, freee].map((source): [unknown, string] => [without(source, "credential"), "sources[0].credential"]),
    ...["", "Default", "a b", "a".repeat(25), 1, null].map((credential): [unknown, string] => [{ ...slack, credential }, "sources[0].credential"]),
    ...[4, 0, -5, 5.5, "5", null].map((everyMinutes): [unknown, string] => [{ ...gmail, everyMinutes }, "sources[0].everyMinutes must be a whole number of at least 5"]),
    [{ ...freee, everyMinutes: 14 }, "sources[0].everyMinutes must be a whole number of at least 15"],
    ...[0, 3651, 1.5, "90", null].map((retentionDays): [unknown, string] => [{ ...gmail, retentionDays }, "sources[0].retentionDays must be a whole number from 1 to 3650"]),
    [{ ...gmail, expose: "resource.title" }, "sources[0].expose must be an array"],
    ...["event.payload.body", "event.payload", "event.payload.snippet", "**", "", 1, null].map((path): [unknown, string] => [{ ...gmail, expose: [path] }, "sources[0].expose[0] must be one of "]),
    [{ ...gmail, labels: ["INBOX", "a b"] }, "sources[0].labels[1]"],
    [{ ...gcal, calendars: ["primary"] }, 'not "primary"'],
    [{ ...gcal, calendars: ["owner@example.com", "primary"] }, 'not "primary"'],
    [{ ...gcal, calendars: ["a/b@example.com"] }, "sources[0].calendars[0]"],
    [{ ...gcal, minutesSource: "meeting" }, "sources[0].minutesSource must be the id of a source whose kind is meeting"],
    ...["notes", "a@b", "a@example.com) OR (from:b@example.com", '"a"@example.com', "a @example.com"].map((sender): [unknown, string] => [{ ...meeting, senders: [sender] }, "sources[0].senders[0]"]),
    ...["", " a", "a\nb", "a".repeat(101), 1].map((subjectIncludes): [unknown, string] => [{ ...meeting, subjectIncludes }, "sources[0].subjectIncludes"]),
    ...["D0123456789", "general", "#general", "c0123456789"].map((channel): [unknown, string] => [{ ...slack, channels: [channel] }, "sources[0].channels[0]"]),
    ...[undefined, "", "example.slack.com", "https://example.slack.com", "Example"].map((workspace): [unknown, string] => [{ ...slack, workspace }, "sources[0].workspace"]),
    [{ ...slack, includeBots: "true" }, "sources[0].includeBots"],
    ...[0, -1, 1.5, "1234567"].map((companyId): [unknown, string] => [{ ...freee, companyId }, "sources[0].companyId"]),
    ...[0, 3651, "180"].map((lookbackDays): [unknown, string] => [{ ...freee, lookbackDays }, "sources[0].lookbackDays"]),
  ]
  for (const [input, message] of cases) expect(observed(input)).toThrow(message)
  expect(() => parseSettings({ ...base, sources: {} })).toThrow("sources must be an array")
  expect(observed({ ...gcal, minutesSource: "gmail" }, gmail)).toThrow("minutesSource")
})
test("SOURCES が1つの vars の上限を超える設定を断る", () => {
  const COUNT = 20
  const padded = (extra: number) => Array.from({ length: COUNT }, (_, i) => ({ ...meeting, id: `m${10 + i}`, subjectIncludes: "a".repeat(1 + Math.min(99, Math.max(0, extra - 99 * i))) }))
  const room = 5_000 - JSON.stringify(sourcesIn({ ...base, sources: padded(0) } as never)).length
  expect(room).toBeGreaterThan(0)
  expect(room).toBeLessThan(99 * COUNT)
  expect(observed(...padded(room))).not.toThrow()
  expect(observed(...padded(room + 1))).toThrow("sources must fit in 5000 bytes")
  const [first, ...rest] = padded(room)
  expect(observed({ ...first, subjectIncludes: `${first.subjectIncludes.slice(1)}件` }, ...rest)).toThrow("sources must fit in 5000 bytes")
})
test("認証の値を設定に書いたら止め、その値を文に出さない", () => {
  const secrets = { google: "GOCSPX-s3cr3tValue_0123456789", refresh: "1//0s3cr3t-refresh", slack: "a1b2".repeat(8), freee: "f00d".repeat(16) }
  const inputs = [
    { ...gmail, credential: secrets.google },
    { ...gmail, credential: secrets.refresh },
    { ...slack, credential: secrets.slack },
    { ...freee, credential: secrets.freee },
    { ...gmail, credential: { clientSecret: secrets.google } },
    { ...gmail, clientSecret: secrets.google },
    { ...slack, signingSecret: secrets.slack },
    { ...gmail, kind: secrets.google },
    { ...gmail, id: secrets.google },
    { ...gmail, labels: [secrets.refresh] },
    { ...gmail, expose: [secrets.google] },
    secrets.google,
  ]
  for (const input of inputs) {
    let message = ""
    try {
      observed(input)()
    } catch (error) {
      message = String(error)
    }
    expect(message).toContain("observation.config.json: ")
    for (const secret of Object.values(secrets)) expect(message).not.toContain(secret)
  }
})

test("sources の aiAccess は true か false だけを受け、書いたときだけ SOURCES に入れる", () => {
  for (const aiAccess of ["true", 1, null, []]) expect(observed({ ...gmail, aiAccess })).toThrow("sources[0].aiAccess must be true or false")
  for (const aiAccess of [true, false]) expect(sourcesIn(observed({ ...gmail, aiAccess })())[0].aiAccess).toBe(aiAccess)
  for (const source of sourcesIn(observed(gmail, gcal, meeting, slack, freee)())) expect(source).not.toHaveProperty("aiAccess")
})

const price = { inputPerMTok: 0.1, outputPerMTok: 0.5 }
const ai = { provider: "anthropic", model: "claude-haiku-5-5", price }
const asked = (over: object) => () => parseSettings({ ...base, ai: { ...ai, ...over } })
const aiVar = (settings: ReturnType<typeof parseSettings>) => (voidConfig(settings).worker?.vars as Record<string, string>).AI_SETTINGS
test("ai は provider、model、price が要る。省いた limits は仮の値で埋めて AI_SETTINGS に渡す", () => {
  const limits = { usdPerCall: 0.01, usdPerDay: 0.5, callsPerDay: 300, callsPerHookPerDay: 50, testCallsPerDay: 20 }
  expect(JSON.parse(aiVar(asked({})()))).toEqual({ ...ai, limits })
  expect(JSON.parse(aiVar(asked({ limits: { callsPerDay: 100 } })()))).toEqual({ ...ai, limits: { ...limits, callsPerDay: 100 } })
  expect(JSON.parse(aiVar(asked({ baseUrl: "http://127.0.0.1:5341" })())).baseUrl).toBe("http://127.0.0.1:5341")
  for (const key of ["provider", "model", "price"]) expect(() => parseSettings({ ...base, ai: without(ai, key) })).toThrow(`ai.${key}`)
})
test("Worker は AI_SETTINGS を設定と同じ形で読み、設定に ai が無ければ null になる", () => {
  expect(aiIn({ AI_SETTINGS: aiVar(asked({})()) })).toEqual({ ...ai, provider: "anthropic", limits: AI_LIMITS })
  for (const env of [{}, { AI_SETTINGS: aiVar(parseSettings(base)) }]) expect(aiIn(env)).toBeNull()
})
test("ai の形の違う値を断る", () => {
  const cases: [object, string][] = [
    [{ provider: "openrouter" }, "ai.provider must be one of anthropic"],
    [{ provider: "constructor" }, "ai.provider"],
    ...["", " claude", "claude haiku", "a".repeat(129), 1, null].map((model): [object, string] => [{ model }, "ai.model"]),
    [{ apiKey: "x" }, '"ai.apiKey"'],
    [{ price: { ...price, cachedPerMTok: 0.1 } }, '"ai.price.cachedPerMTok"'],
    [{ price: { inputPerMTok: 0.1 } }, "ai.price.outputPerMTok"],
    ...[0, -0.1, "0.1", null, Number.NaN, Number.POSITIVE_INFINITY].flatMap((v): [object, string][] => [
      [{ price: { ...price, inputPerMTok: v } }, "ai.price.inputPerMTok must be a positive number"],
      [{ price: { ...price, outputPerMTok: v } }, "ai.price.outputPerMTok must be a positive number"],
    ]),
    [{ limits: [] }, "ai.limits must be a JSON object"],
    [{ limits: { usdPerHour: 1 } }, '"ai.limits.usdPerHour"'],
    ...["usdPerCall", "usdPerDay"].flatMap((key) => [0, -1, 1e-10, 1_000_001, "0.5", null, Number.NaN, Number.POSITIVE_INFINITY].map((v): [object, string] => [{ limits: { [key]: v } }, `ai.limits.${key} must be a number of US dollars`])),
    ...["callsPerDay", "callsPerHookPerDay"].flatMap((key) => [0, -1, 1.5, "5", null, Number.POSITIVE_INFINITY].map((v): [object, string] => [{ limits: { [key]: v } }, `ai.limits.${key} must be a whole number`])),
    ...[-1, 1.5, null].map((testCallsPerDay): [object, string] => [{ limits: { testCallsPerDay } }, "ai.limits.testCallsPerDay must be a whole number"]),
    [{ limits: { usdPerCall: 0.5, usdPerDay: 0.49 } }, "ai.limits.usdPerCall must not be more than ai.limits.usdPerDay"],
    [{ limits: { callsPerDay: 49 } }, "ai.limits.callsPerHookPerDay must not be more than ai.limits.callsPerDay"],
    [{ limits: { callsPerDay: 10, callsPerHookPerDay: 10 } }, "ai.limits.testCallsPerDay must not be more than ai.limits.callsPerDay"],
  ]
  for (const [over, message] of cases) expect(asked(over)).toThrow(message)
  expect(() => parseSettings({ ...base, ai: null })).toThrow("ai must be a JSON object")
  expect(asked({ limits: { callsPerDay: 1, callsPerHookPerDay: 1, testCallsPerDay: 0, usdPerDay: 1_000_000 } })).not.toThrow()
})
test("1回の最悪の額が usdPerCall を超える単価と上限の組を断る。100万トークンあたりでない単価の書き間違いも、ここで止まる", () => {
  const worst = costCeiling(price)
  expect(asked({ limits: { usdPerCall: worst / 1e9 } })).not.toThrow()
  expect(asked({ limits: { usdPerCall: (worst - 1) / 1e9 } })).toThrow("ai.limits.usdPerCall must cover the worst cost of one call")
  for (const wrong of [{ ...price, inputPerMTok: 100 }, { ...price, outputPerMTok: 500 }, { inputPerMTok: 1e300, outputPerMTok: 0.5 }]) expect(asked({ price: wrong })).toThrow("ai.limits.usdPerCall must cover")
})
test("ai.baseUrl は https:// の URL か、手元の http:// だけ", () => {
  for (const baseUrl of ["https://gateway.example.com", "https://gateway.example.com/v1/acme", "http://localhost:5341", "http://127.0.0.1:5341", "http://127.0.0.1/"]) expect(asked({ baseUrl })).not.toThrow()
  for (const baseUrl of ["http://gateway.example.com", "http://127.0.0.1.example.com", "http://localhost.example.com", "http://0.0.0.0", "http://[::1]", "https://127.0.0.1", "https://localhost", "https://user:pass@example.com", "https://gateway.example.com?a=1", "https://gateway.example.com/?a=1", "https://gateway.example.com#a", "https://gateway.example.com/#a", "https://GATEWAY.example.com", "https://gateway.example.com/a/../b", "//gateway.example.com", "gateway.example.com", "ftp://gateway.example.com", "", 1, null])
    expect(asked({ baseUrl })).toThrow("ai.baseUrl must be")
})

const mcp = { aud: "1".repeat(64) }
const withMcp = (over: object, more: object = {}) => () => parseSettings({ ...base, access: { ...access, ...more, mcp: { ...mcp, ...over } } })
test("access.mcp は aud と提案できる呼び手を vars に渡す。proposers を省くと読むだけになる", () => {
  const vars = (settings: ReturnType<typeof parseSettings>) => voidConfig(settings).worker?.vars
  expect(vars(withMcp({ proposers: ["owner@example.com", id("2")] })())).toMatchObject({ CF_ACCESS_MCP_AUD: mcp.aud, ACCESS_MCP_PROPOSERS: `owner@example.com,${id("2")}` })
  for (const over of [{}, { proposers: [] }]) expect(vars(withMcp(over)())).toMatchObject({ CF_ACCESS_MCP_AUD: mcp.aud, ACCESS_MCP_PROPOSERS: "" })
})
test("access.mcp.aud は、画面と API の access.aud と同じにできない。同じにすると、/mcp のトークンが人の口に届く", () => {
  expect(withMcp({ aud: access.aud })).toThrow("access.mcp.aud must be the AUD of a separate Access application")
  for (const aud of [undefined, "", "1".repeat(63), "G".repeat(64), null]) expect(withMcp({ aud })).toThrow("access.mcp.aud must be 64 hex characters")
  expect(withMcp({ role: "x" })).toThrow('"access.mcp.role"')
})
test("access.mcp.proposers は、メールか client id だけを受け、/api/ を呼べるトークンとの重なりを断る", () => {
  for (const proposer of ["", "owner", "a@b", "a@example.com,b@example.com", "owner@example.com\n", " owner@example.com", "0".repeat(32), 1, null]) expect(withMcp({ proposers: [proposer] })).toThrow("access.mcp.proposers[0] must be an email address or a service token client ID")
  expect(withMcp({ proposers: "owner@example.com" })).toThrow("access.mcp.proposers must be an array")
  for (const rooted of [{ apiClientIds: [id("2")] }, { hookClientIds: [id("2")] }, { eventClients: [{ clientId: id("2"), source: "ci" }] }]) {
    expect(withMcp({ proposers: ["owner@example.com", id("2")] }, rooted)).toThrow("access.mcp.proposers[1] must not also be in access.apiClientIds, access.hookClientIds or access.eventClients")
    expect(withMcp({ proposers: ["owner@example.com", id("3")] }, rooted)).not.toThrow()
  }
})
test("AI の鍵を設定に書いたら止め、その値を文に出さない", () => {
  const key = "sk-s3cr3t-value"
  for (const input of [{ ...base, AI_API_KEY: key }, { ...base, ai: { ...ai, apiKey: key } }, { ...base, ai: { ...ai, model: `${key} ` } }, { ...base, ai: { ...ai, baseUrl: `https://${key}:x@example.com` } }, { ...base, ai: key }]) {
    let message = ""
    try {
      parseSettings(input)
    } catch (error) {
      message = String(error)
    }
    expect(message).toContain("observation.config.json: ")
    expect(message).not.toContain(key)
  }
})
test("notify は targets の名前を指す discord だけを受け、自分の URL を足して HOOK_NOTIFY に渡す", () => {
  const discord = { discord: { origin: "https://discord.com" } }
  const vars = (s: object) => (voidConfig(parseSettings({ ...base, targets: discord, notify: { kind: "discord", target: "discord" }, ...s })).worker?.vars as Record<string, string>).HOOK_NOTIFY
  expect(vars({ domain: "observation.example.com" })).toBe('{"kind":"discord","target":"discord","site":"https://observation.example.com"}')
  expect(vars({ workersSubdomain: "example" })).toBe('{"kind":"discord","target":"discord","site":"https://a.example.workers.dev"}')
  expect(vars({})).toBe('{"kind":"discord","target":"discord"}')
  expect(() => parseSettings({ ...base, targets: discord, notify: { kind: "slack", target: "discord" } })).toThrow("notify.kind must be one of: discord")
  expect(() => parseSettings({ ...base, targets: discord, notify: { kind: "discord", target: "gone" } })).toThrow("notify.target must be a name in targets")
  expect(() => parseSettings({ ...base, notify: { kind: "discord", target: "discord" } })).toThrow("notify.target must be a name in targets")
  expect(() => parseSettings({ ...base, targets: discord, notify: { kind: "discord", target: "discord", url: "https://discord.com/api/webhooks/1/x" } })).toThrow("notify")
})

test("githubPayloadRetentionDays は省けて、省くと本文を消さない。Hook が待てる日数より短い値は断る", () => {
  const days = (value?: unknown) => (voidConfig(parseSettings(value === undefined ? base : { ...base, githubPayloadRetentionDays: value })).worker?.vars as Record<string, string>).GITHUB_PAYLOAD_RETENTION_DAYS
  expect([days(), days(31), days(3650)]).toEqual(["", "31", "3650"])
  for (const value of [0, 1, 30, 3651, 31.5, "90", null]) expect(() => days(value)).toThrow("githubPayloadRetentionDays must be a whole number from 31 to 3650")
})
