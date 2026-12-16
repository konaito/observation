// 導入ごとに違う値（observation.config.json）を読み、Void の設定に直す。値の例は observation.config.example.json。
// 特定の人の値をこのファイルに書かない（test/no-private-values.test.ts が見る）
import { existsSync, readFileSync } from "node:fs"
import type { defineConfig } from "void/config"

export type Settings = {
  /** Worker の名前。出した後に変えると、別の Worker になる */
  name: string
  accountId?: string
  /** 独自ドメイン。無ければ workers.dev に出す */
  domain?: string
  /** アカウントの workers.dev の名前（<これ>.workers.dev） */
  workersSubdomain?: string
  /** D1 の名前。無ければ name と同じ */
  database?: string
  /** Cloudflare Access の値。これが無い間は、公開先を1つも持たない。apiClientIds は /api/ を読めるサービストークンの client id */
  access?: { teamDomain: string; aud: string; apiClientIds?: string[] }
  /** webhook を積む GitHub のアカウント。GitHub App を public にすると誰でもインストールできるので、ここに無いものは積まない */
  allowedAccounts: string[]
  /** yonabe ラベルで PR を頼む先と、頼める人。無ければ yonabe ラベルに何もしない */
  yonabe?: { url: string; senders: string[] }
  /** 改名した repo。D1 には stored で積み、画面と API は shown で返す */
  repoAliases?: { stored: string; shown: string }[]
  links?: {
    /** /api/links?issue=<N> の repo の既定。無ければ repo= を必須にする */
    defaultIssueRepo?: string
    /** 番号だけの行と文の途中の #N も issue として読む repo */
    bareRefRepos?: string[]
    /** 直前にあれば #N を issue に数えない語（別の課題管理の名前など） */
    ignoredPrefixes?: string[]
  }
}

/** 設定ファイルが無いときの値。手元の開発とテストとビルドのためのもので、公開先は持たない。example は test/fixtures の送り主 */
export const LOCAL_SETTINGS: Settings = { name: "observation", allowedAccounts: ["example"] }

const TEAM_DOMAIN = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/
const AUD = /^[0-9a-f]{64}$/
const CLIENT_ID = /^[0-9a-f]{32}\.access$/
const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/
const SENDER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}(\[bot\])?$/
const REPO = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}\/[\w.-]{1,100}$/
const PREFIX = /^[^\s,]([^,\r\n]{0,38}[^\s,])?$/

/** 間違った値は、黙って既定に戻さずに止める */
export function parseSettings(input: unknown): Settings {
  const fail = (what: string): never => {
    throw new Error(`observation.config.json: ${what}`)
  }
  const object = (value: unknown, at: string, keys: string[]) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return fail(`${at || "the file"} must be a JSON object`)
    for (const k of Object.keys(value)) if (!keys.includes(k)) fail(`unknown key "${at ? `${at}.` : ""}${k}"`)
    return value as Record<string, unknown>
  }
  const text = (value: unknown, at: string, shape: RegExp, what: string) => {
    if (typeof value !== "string" || !shape.test(value)) fail(`${at} must be ${what}`)
  }
  const list = (value: unknown, at: string, shape: RegExp, what: string, min = 0) => {
    if (!Array.isArray(value) || value.length < min) return fail(`${at} must be an array${min ? " with at least one entry" : ""}`)
    value.forEach((v, i) => text(v, `${at}[${i}]`, shape, what))
  }

  const s = object(input, "", ["name", "accountId", "domain", "workersSubdomain", "database", "access", "allowedAccounts", "yonabe", "repoAliases", "links"])
  text(s.name, "name", /^[a-z]([a-z0-9-]{0,52}[a-z0-9])?$/, "1-54 lowercase letters, digits or hyphens, starting with a letter")
  list(s.allowedAccounts, "allowedAccounts", LOGIN, "a GitHub user or organization name", 1)
  if (s.accountId !== undefined) text(s.accountId, "accountId", /^[0-9a-f]{32}$/, "32 hex characters")
  if (s.domain !== undefined) {
    text(s.domain, "domain", HOST, "a hostname in one of your Cloudflare zones")
    if ((s.domain as string).endsWith(".workers.dev")) fail("domain must not be a workers.dev name (leave it out to use workers.dev)")
  }
  if (s.workersSubdomain !== undefined) text(s.workersSubdomain, "workersSubdomain", /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, "the part before .workers.dev")
  if (s.database !== undefined) text(s.database, "database", /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, "a D1 database name (letters, digits, hyphens or underscores)")
  if (s.access !== undefined) {
    const a = object(s.access, "access", ["teamDomain", "aud", "apiClientIds"])
    text(a.teamDomain, "access.teamDomain", TEAM_DOMAIN, "like https://<team>.cloudflareaccess.com")
    text(a.aud, "access.aud", AUD, "64 hex characters")
    if (a.apiClientIds !== undefined) list(a.apiClientIds, "access.apiClientIds", CLIENT_ID, "a service token client ID (<32 hex characters>.access)")
  }
  if (s.yonabe !== undefined) {
    const y = object(s.yonabe, "yonabe", ["url", "senders"])
    text(y.url, "yonabe.url", /^https:\/\/[^\s/?#]+\/?$/, "like https://yonabe.example.com")
    list(y.senders, "yonabe.senders", SENDER, "a GitHub user name", 1)
  }
  if (s.repoAliases !== undefined) {
    if (!Array.isArray(s.repoAliases)) fail("repoAliases must be an array")
    const seen = new Set<string>()
    ;(s.repoAliases as unknown[]).forEach((alias, i) => {
      const at = `repoAliases[${i}]`
      const a = object(alias, at, ["stored", "shown"])
      for (const k of ["stored", "shown"]) {
        text(a[k], `${at}.${k}`, REPO, "owner/repo")
        const name = (a[k] as string).toLowerCase()
        if (seen.has(name)) fail(`${at}.${k} "${a[k]}" appears more than once in repoAliases`)
        seen.add(name)
      }
    })
  }
  if (s.links !== undefined) {
    const l = object(s.links, "links", ["defaultIssueRepo", "bareRefRepos", "ignoredPrefixes"])
    if (l.defaultIssueRepo !== undefined) text(l.defaultIssueRepo, "links.defaultIssueRepo", REPO, "owner/repo")
    if (l.bareRefRepos !== undefined) list(l.bareRefRepos, "links.bareRefRepos", REPO, "owner/repo")
    if (l.ignoredPrefixes !== undefined) list(l.ignoredPrefixes, "links.ignoredPrefixes", PREFIX, "1-40 characters without commas")
  }
  return input as Settings
}

/** 設定ファイルが無ければ null。OBSERVATION_CONFIG は、手元の検証の台本が自分の設定ファイルを使わせるためのパス */
export function readSettings(): Settings | null {
  const given = process.env.OBSERVATION_CONFIG
  const file = given || new URL("../observation.config.json", import.meta.url)
  if (!given && !existsSync(file)) return null
  return parseSettings(JSON.parse(readFileSync(file, "utf8")))
}

/** Access の値がそろうまでは、workers.dev にも独自ドメインにも出さない。プレビューの URL は、いつも出さない */
export function voidConfig(s: Settings): Parameters<typeof defineConfig>[0] {
  const open = s.access !== undefined
  return {
    worker: {
      compatibility_date: "2026-11-01",
      compatibility_flags: ["nodejs_compat"],
      // 秘密の値はここに置かず、void secret で渡す（env.ts）
      vars: {
        CF_ACCESS_TEAM_DOMAIN: s.access?.teamDomain ?? "",
        CF_ACCESS_AUD: s.access?.aud ?? "",
        ACCESS_API_CLIENT_IDS: (s.access?.apiClientIds ?? []).join(","),
        ALLOWED_ACCOUNTS: s.allowedAccounts.join(","),
        YONABE_URL: s.yonabe?.url ?? "",
        YONABE_SENDERS: (s.yonabe?.senders ?? []).join(","),
        REPO_ALIASES: (s.repoAliases ?? []).map((a) => `${a.stored}=${a.shown}`).join(","),
        DEFAULT_ISSUE_REPO: s.links?.defaultIssueRepo ?? "",
        BARE_REF_REPOS: (s.links?.bareRefRepos ?? []).join(","),
        IGNORED_REF_PREFIXES: (s.links?.ignoredPrefixes ?? []).join(","),
      },
    },
    cloudflare: {
      name: s.name,
      ...(s.accountId ? { account_id: s.accountId } : {}),
      workers_dev: open && !s.domain,
      preview_urls: false,
      ...(open && s.domain ? { routes: [{ pattern: s.domain, custom_domain: true }] } : {}),
      d1_databases: [{ binding: "DB", database_name: s.database ?? s.name, migrations_dir: "./db/migrations" }],
      observability: { enabled: true },
    },
    routing: {
      alwaysUseHttps: true,
      headers: {
        "/*": ["X-Robots-Tag: noindex, nofollow", "X-Content-Type-Options: nosniff"],
      },
    },
  }
}
