import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { LOCAL_SETTINGS, parseSettings, voidConfig } from "../lib/settings"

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
    YONABE_URL: "https://yonabe.example.com",
    YONABE_SENDERS: "example",
    REPO_ALIASES: "example/old-name=example/new-name",
    DEFAULT_ISSUE_REPO: "example/new-name",
    BARE_REF_REPOS: "example/new-name",
    IGNORED_REF_PREFIXES: "oldtracker",
    HOOK_TARGETS: '{"notify":{"origin":"https://notify.example.com"}}',
    WATCHES: '[{"id":"status","target":"notify","path":"/status.json","everyMinutes":15,"select":"incidents"}]',
  })
})
test("Hook のキーを書かない設定からは、足す前と同じ vars ができ、足した名前は空になる", () => {
  const { targets, watches, ...rest } = example()
  const { hookClientIds, eventClients, ...beforeAccess } = rest.access
  const { ACCESS_HOOK_CLIENT_IDS, ACCESS_EVENT_CLIENTS, HOOK_TARGETS, WATCHES, ...before } = voidConfig(parseSettings({ ...rest, access: beforeAccess })).worker?.vars as Record<string, string>
  expect([ACCESS_HOOK_CLIENT_IDS, ACCESS_EVENT_CLIENTS, HOOK_TARGETS, WATCHES]).toEqual(["", "", "", ""])
  expect(before).toEqual({
    CF_ACCESS_TEAM_DOMAIN: "https://example.cloudflareaccess.com",
    CF_ACCESS_AUD: "0".repeat(64),
    ACCESS_API_CLIENT_IDS: "",
    ALLOWED_ACCOUNTS: "example",
    YONABE_URL: "https://yonabe.example.com",
    YONABE_SENDERS: "example",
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
  const { ALLOWED_ACCOUNTS, ...rest } = worker?.vars as Record<string, string>
  expect(ALLOWED_ACCOUNTS).toBe("example")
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
test("yonabe を書いたら url と senders が要る。頼める人がいないまま出さない", () => {
  const url = "https://yonabe.example.com"
  for (const yonabe of [{ url }, { url, senders: [] }]) expect(() => parseSettings({ ...base, yonabe })).toThrow("yonabe.senders")
  expect(() => parseSettings({ ...base, yonabe: { senders: ["example"] } })).toThrow("yonabe.url")
  expect(() => parseSettings({ ...base, yonabe: { url: "http://yonabe.example.com", senders: ["example"] } })).toThrow("yonabe.url")
  expect(parseSettings({ ...base, yonabe: { url, senders: ["example", "github-actions[bot]"] } }).yonabe?.senders).toHaveLength(2)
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
  for (const source of ["github", "github-2", "github-", "schedule", "watch", "manual", "hook"]) expect(sources(source)).toThrow("reserved")
  for (const source of ["GitHub", "Hook", "", "a:b", "a=b", "a,b", "a b", "1a", "a".repeat(40), null, undefined]) expect(sources(source)).toThrow("access.eventClients[0].source")
  for (const source of ["ci", "githubby", "hooks", "my-watch"]) expect(sources(source)).not.toThrow()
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
    "https://user:pass@notify.example.com",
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
    { ...base, targets: { notify: { origin: `https://${secret}:x@notify.example.com` } } },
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
