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
    ALLOWED_ACCOUNTS: "example",
    YONABE_URL: "https://yonabe.example.com",
    YONABE_SENDERS: "example",
    REPO_ALIASES: "example/old-name=example/new-name",
    DEFAULT_ISSUE_REPO: "example/new-name",
    BARE_REF_REPOS: "example/new-name",
    IGNORED_REF_PREFIXES: "oldtracker",
  })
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
