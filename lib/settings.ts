// 導入ごとに違う値（observation.config.json）を読み、Void の設定に直す。値の例は observation.config.example.json。
// 特定の人の値をこのファイルに書かない（test/no-private-values.test.ts が見る）
import { existsSync, readFileSync } from "node:fs"
import type { defineConfig } from "void/config"
import type { Notify, Targets } from "../src/core/hooks/types"
import { costCeiling, DATA_MAX_BYTES, nanoUsd, QUESTION_MAX_CHARS } from "../src/core/judge"
import { AI_LIMITS, AI_PROVIDERS, withLimits, type AiProvider, type AiSetting } from "../src/judges/settings"
import { PAYLOAD_RETENTION_MIN_DAYS } from "../src/sources/github/payload-retention"
import { KINDS, withDefaults, type SourceKind, type SourceSetting } from "../src/sources/kinds"
import { each, fail, list, object, text, wholeNumber } from "./checks"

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
  /** Cloudflare Access の値。これが無い間は、公開先を1つも持たない。下の3つはサービストークンの client id で、どのトークンに何ができるかは src/server/access.ts の一覧にある */
  access?: {
    teamDomain: string
    aud: string
    /** /api/ を読めるトークン */
    apiClientIds?: string[]
    /** Hook と実行を読み書きできるトークン */
    hookClientIds?: string[]
    /** POST /api/events を呼べるトークンと、その Event に書く source */
    eventClients?: { clientId: string; source: string }[]
    /** /mcp に置く別の Access のアプリ。無ければ /mcp は 404 を返す。proposers は提案の道具を使える呼び手（OAuth の email かサービストークンの client id） */
    mcp?: { aud: string; proposers?: string[] }
  }
  /** webhook を積む GitHub のアカウント。GitHub App を public にすると誰でもインストールできるので、ここに無いものは積まない */
  allowedAccounts: string[]
  /** GitHub の webhook の本文（events.payload）を、受けてから何日で空にするか。書かなければ消さない。行と他の列は残る */
  githubPayloadRetentionDays?: number
  /** ラベルで PR を頼む先と、頼める人。無ければラベルに何もしない */
  action?: ActionSetting
  /** action の前の名前。前から書いてある導入先のために読む。action と両方は書けない */
  yonabe?: ActionSetting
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
  /** Hook と watch が要求を送ってよい相手。名前は Hook の action.target と HOOK_SECRETS の外側のキーになる */
  targets?: Targets
  /** 外への fetch を、同じアカウントの Worker や同じゾーンの宛先にも、外からの要求と同じ経路で送る。既定は false */
  globalFetchStrictlyPublic?: boolean
  /** 既定の通知先。Hook の action を省くか type notify にすると、ここへ知らせる。target は targets の名前で、HOOK_SECRETS のその宛先に webhookId と webhookToken を入れる */
  notify?: Pick<Notify, "kind" | "target">
  /** 定期に読み、変わったら Event にする URL */
  watches?: Watch[]
  /** 観測する外部サービス。書かなければ、どれも読まない */
  sources?: SourceSetting[]
  /** AI の判定。鍵（secret の AI_API_KEY）とそろうまで動かない */
  ai?: AiSetting
}

export type ActionSetting = {
  url: string
  senders: string[]
  label?: string
  /** そのラベルを受け持つ Hook の id。書くと、受け口は頼む先を呼ばない */
  hook?: string
}

export type Watch = {
  id: string
  target: string
  path: string
  /** 既定は15、最小は5 */
  everyMinutes?: number
  /** 応答の JSON のうち、比べる部分の path。省くと全体を比べる */
  select?: string
  headers?: Record<string, string>
}

/** 設定ファイルが無いときの値。手元の開発とテストとビルドのためのもので、公開先は持たない。example は test/fixtures の送り主 */
export const LOCAL_SETTINGS: Settings = { name: "observation", allowedAccounts: ["example"] }
const NOTIFY_KINDS: readonly Notify["kind"][] = ["discord"]
const ACTION_KEYS = ["action", "yonabe"] as const

// Discord は user-agent に呼び手の URL を求める（https://discord.com/developers/docs/reference#user-agent）
const siteOf = (s: Settings): { site?: string } =>
  s.domain ? { site: `https://${s.domain}` } : s.workersSubdomain ? { site: `https://${s.name}.${s.workersSubdomain}.workers.dev` } : {}

const TEAM_DOMAIN = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/
const AUD = /^[0-9a-f]{64}$/
const CLIENT_ID = /^[0-9a-f]{32}\.access$/
const CLIENT_ID_SHAPE = "a service token client ID (<32 hex characters>.access)"
const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/
const SENDER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}(\[bot\])?$/
const REPO = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}\/[\w.-]{1,100}$/
const PREFIX = /^[^\s,]([^,\r\n]{0,38}[^\s,])?$/
const HOOK_ID = /^h_[0-9a-z]{12}$/
const LABEL = /^(?=.{1,50}$)[^\s\p{Cc}]([^\p{Cc}\p{Zl}\p{Zp}]*[^\s\p{Cc}])?$/u
const TARGET = /^[A-Za-z][A-Za-z0-9_-]{0,38}$/
const SOURCE = /^[a-z][a-z0-9-]{0,38}$/
// Worker が自分で書く source と、GitHub の2つ目の実体に使う名前（github-2 など）。トークンに許すと、外から送った Event と重複の鍵がぶつかる
const RESERVED_SOURCE = /^(github(-.*)?|schedule|watch|manual|hook|source|execution|intervention|judgment)$/
const SOURCE_ID = /^[a-z][a-z0-9-]{1,31}$/
const SOURCE_KEYS = ["id", "kind", "credential", "retentionDays", "expose", "aiAccess"]
// 保持期間の Poller の名前。jobs の行は Poller の名前で分かれ、Source の Poller は id を名前にする
const RETENTION_POLLER = "retention"
// Slack の Signing Secret は32桁の16進なので、それより短くし、値を貼り間違えたら vars に入る前に止める
const CREDENTIAL = /^[a-z][a-z0-9-]{0,23}$/
const RETENTION_MAX_DAYS = 3650
// Workers の vars は1つ 5 KB まで（https://developers.cloudflare.com/workers/platform/limits/）。1,000 と 1,024 のどちらで数えるかは書かれていない
const VAR_MAX_BYTES = 5_000
const WATCH_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/
const SELECT = /^[^.\r\n]+(\.[^.\r\n]+)*$/
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/
const HEADER_VALUE = /^[\x20-\x7e]*$/
const FIXED_HEADERS = ["host", "content-length", "cookie"]
const SECRET_PLACEHOLDER = /\{\{secret\.[A-Za-z0-9_-]+\}\}/g
const WATCH_EVERY_MINUTES = 15
const WATCH_MIN_MINUTES = 5
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/
const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/
// http:// は偽の AI で試すためのもの（docs/design/phase-5-ai.md の6.1）
const LOOPBACK = ["localhost", "127.0.0.1"]
// 台帳は10億分の1ドルの整数で数え、1日の合計も D1 の整数と JavaScript の安全な整数に収める
const USD_LIMIT_MAX = 1_000_000

const isTargetHost = (host: string) => HOST.test(host) && !host.endsWith(".localhost")

/** .. の区切りや空白など、fetch が書き換えて送る path と、// で始まって別のホストを指しうる path を断る */
const isExactPath = (path: string) => /^\/(?!\/)/.test(path) && !path.includes("#") && URL.parse(`https://example.com${path}`)?.href === `https://example.com${path}`

function checkSources(value: unknown, pushed: unknown[]): void {
  const entries = each(value, "sources").map(([at, v]) => ({ at, source: object(v, at) }))
  const seen = new Set<unknown>()
  for (const { at, source } of entries) {
    if (typeof source.kind !== "string" || !Object.hasOwn(KINDS, source.kind)) fail(`${at}.kind must be one of ${Object.keys(KINDS).join(", ")}`)
    const kind = KINDS[source.kind as SourceKind]
    object(source, at, [...SOURCE_KEYS, ...(kind.poll ? ["everyMinutes"] : []), ...kind.scope, ...kind.keys])
    text(source.id, `${at}.id`, SOURCE_ID, "2-32 lowercase letters, digits or hyphens, starting with a letter")
    if (RESERVED_SOURCE.test(source.id as string) || source.id === RETENTION_POLLER) fail(`${at}.id "${source.id}" is reserved`)
    if (seen.has(source.id)) fail(`${at}.id "${source.id}" appears more than once in sources`)
    if (source.aiAccess !== undefined && typeof source.aiAccess !== "boolean") fail(`${at}.aiAccess must be true or false`)
    if (pushed.includes(source.id)) fail(`${at}.id "${source.id}" is already a source in access.eventClients`)
    seen.add(source.id)
    if (source.credential !== undefined || !("credential" in kind.defaults)) text(source.credential, `${at}.credential`, CREDENTIAL, `the name of an entry in ${kind.secret.name} (1-24 lowercase letters, digits or hyphens, starting with a letter), not the secret itself`)
    if (kind.poll && source.everyMinutes !== undefined) wholeNumber(source.everyMinutes, `${at}.everyMinutes`, kind.poll.min)
    if (source.retentionDays !== undefined) wholeNumber(source.retentionDays, `${at}.retentionDays`, 1, RETENTION_MAX_DAYS)
    const kept = kind.rules.map((r) => r.path)
    for (const [where, path] of source.expose === undefined ? [] : each(source.expose, `${at}.expose`)) if (!kept.includes(path as string)) fail(`${where} must be one of ${kept.join(", ")}`)
  }
  const sources = entries.map((e) => e.source)
  for (const { at, source } of entries) KINDS[source.kind as SourceKind].check(source, at, sources)
  if (new TextEncoder().encode(sourcesVar(sources as unknown as SourceSetting[])).length > VAR_MAX_BYTES) fail(`sources must fit in ${VAR_MAX_BYTES} bytes as JSON`)
}

const sourcesVar = (sources: SourceSetting[] | undefined) => JSON.stringify((sources ?? []).map(withDefaults))

function isBaseUrl(value: unknown): boolean {
  const url = typeof value === "string" ? URL.parse(value) : null
  if (!url || url.username || url.password || url.search || url.hash || (url.href !== value && url.href !== `${value}/`)) return false
  return url.protocol === "https:" ? isTargetHost(url.hostname) : url.protocol === "http:" && LOOPBACK.includes(url.hostname)
}

function usd(value: unknown, at: string): void {
  if (typeof value !== "number" || !Number.isFinite(value) || nanoUsd(value) < 1 || value > USD_LIMIT_MAX) fail(`${at} must be a number of US dollars from 0.000000001 to ${USD_LIMIT_MAX}`)
}

function checkAi(value: unknown): void {
  const ai = object(value, "ai", ["provider", "model", "baseUrl", "price", "limits"])
  if (!AI_PROVIDERS.includes(ai.provider as AiProvider)) fail(`ai.provider must be one of ${AI_PROVIDERS.join(", ")}`)
  text(ai.model, "ai.model", MODEL, "a model ID, like claude-haiku-5-5")
  if (ai.baseUrl !== undefined && !isBaseUrl(ai.baseUrl)) fail("ai.baseUrl must be an https:// URL without a query, or http://localhost or http://127.0.0.1 for a fake AI, written in lowercase")
  const price = object(ai.price, "ai.price", ["inputPerMTok", "outputPerMTok"])
  for (const key of ["inputPerMTok", "outputPerMTok"]) {
    const v = price[key]
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) fail(`ai.price.${key} must be a positive number of US dollars per million tokens`)
  }
  const given = ai.limits === undefined ? {} : object(ai.limits, "ai.limits", Object.keys(AI_LIMITS))
  for (const key of ["usdPerCall", "usdPerDay"]) if (given[key] !== undefined) usd(given[key], `ai.limits.${key}`)
  if (given.callsPerDay !== undefined) wholeNumber(given.callsPerDay, "ai.limits.callsPerDay", 1)
  if (given.callsPerHookPerDay !== undefined) wholeNumber(given.callsPerHookPerDay, "ai.limits.callsPerHookPerDay", 1)
  if (given.testCallsPerDay !== undefined) wholeNumber(given.testCallsPerDay, "ai.limits.testCallsPerDay", 0)
  const { price: checked, limits } = withLimits(ai as AiSetting)
  if (limits.usdPerCall > limits.usdPerDay) fail("ai.limits.usdPerCall must not be more than ai.limits.usdPerDay")
  if (limits.callsPerHookPerDay > limits.callsPerDay) fail("ai.limits.callsPerHookPerDay must not be more than ai.limits.callsPerDay")
  if (limits.testCallsPerDay > limits.callsPerDay) fail("ai.limits.testCallsPerDay must not be more than ai.limits.callsPerDay")
  const worst = costCeiling(checked)
  if (!(worst <= nanoUsd(limits.usdPerCall))) fail(`ai.limits.usdPerCall must cover the worst cost of one call, ${worst / 1e9} US dollars at ai.price (a ${QUESTION_MAX_CHARS}-character question and ${DATA_MAX_BYTES} bytes of data). Check that ai.price is per million tokens`)
}

export function parseSettings(input: unknown): Settings {
  const s = object(input, "", ["name", "accountId", "domain", "workersSubdomain", "database", "access", "allowedAccounts", "githubPayloadRetentionDays", "action", "yonabe", "repoAliases", "links", "targets", "globalFetchStrictlyPublic", "notify", "watches", "sources", "ai"])
  text(s.name, "name", /^[a-z]([a-z0-9-]{0,52}[a-z0-9])?$/, "1-54 lowercase letters, digits or hyphens, starting with a letter")
  list(s.allowedAccounts, "allowedAccounts", LOGIN, "a GitHub user or organization name", 1)
  if (s.githubPayloadRetentionDays !== undefined) wholeNumber(s.githubPayloadRetentionDays, "githubPayloadRetentionDays", PAYLOAD_RETENTION_MIN_DAYS, RETENTION_MAX_DAYS)
  if (s.accountId !== undefined) text(s.accountId, "accountId", /^[0-9a-f]{32}$/, "32 hex characters")
  if (s.domain !== undefined) {
    text(s.domain, "domain", HOST, "a hostname in one of your Cloudflare zones")
    if ((s.domain as string).endsWith(".workers.dev")) fail("domain must not be a workers.dev name (leave it out to use workers.dev)")
  }
  if (s.workersSubdomain !== undefined) text(s.workersSubdomain, "workersSubdomain", /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, "the part before .workers.dev")
  if (s.database !== undefined) text(s.database, "database", /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, "a D1 database name (letters, digits, hyphens or underscores)")
  if (s.access !== undefined) {
    const a = object(s.access, "access", ["teamDomain", "aud", "apiClientIds", "hookClientIds", "eventClients", "mcp"])
    text(a.teamDomain, "access.teamDomain", TEAM_DOMAIN, "like https://<team>.cloudflareaccess.com")
    text(a.aud, "access.aud", AUD, "64 hex characters")
    if (a.apiClientIds !== undefined) list(a.apiClientIds, "access.apiClientIds", CLIENT_ID, CLIENT_ID_SHAPE)
    if (a.hookClientIds !== undefined) list(a.hookClientIds, "access.hookClientIds", CLIENT_ID, CLIENT_ID_SHAPE)
    if (a.eventClients !== undefined) {
      const seen = new Set<unknown>()
      for (const [at, value] of each(a.eventClients, "access.eventClients")) {
        const e = object(value, at, ["clientId", "source"])
        text(e.clientId, `${at}.clientId`, CLIENT_ID, CLIENT_ID_SHAPE)
        text(e.source, `${at}.source`, SOURCE, "1-39 lowercase letters, digits or hyphens, starting with a letter")
        if (RESERVED_SOURCE.test(e.source as string)) fail(`${at}.source "${e.source}" is reserved`)
        if (seen.has(e.clientId)) fail(`${at}.clientId appears more than once in access.eventClients`)
        seen.add(e.clientId)
      }
    }
    if (a.mcp !== undefined) {
      const m = object(a.mcp, "access.mcp", ["aud", "proposers"])
      text(m.aud, "access.mcp.aud", AUD, "64 hex characters")
      if (m.aud === a.aud) fail("access.mcp.aud must be the AUD of a separate Access application for /mcp, not access.aud")
      if (m.proposers !== undefined) {
        list(m.proposers, "access.mcp.proposers", new RegExp(`${EMAIL.source}|${CLIENT_ID.source}`), "an email address or a service token client ID")
        // 根のアプリのポリシーに入ったトークンは、/mcp の外の口で、そのトークンの権限で通る（docs/design/phase-5-ai.md の9.2）
        const rooted = [...((a.apiClientIds as string[] | undefined) ?? []), ...((a.hookClientIds as string[] | undefined) ?? []), ...(((a.eventClients as { clientId: string }[] | undefined) ?? []).map((e) => e.clientId))]
        ;(m.proposers as string[]).forEach((p, i) => {
          if (rooted.includes(p)) fail(`access.mcp.proposers[${i}] must not also be in access.apiClientIds, access.hookClientIds or access.eventClients`)
        })
      }
    }
  }
  if (s.action !== undefined && s.yonabe !== undefined) fail('"yonabe" is the former name of "action": write "action" only')
  for (const key of ACTION_KEYS) {
    if (s[key] === undefined) continue
    const a = object(s[key], key, ["url", "senders", "label", "hook"])
    text(a.url, `${key}.url`, /^https:\/\/[^\s/?#]+\/?$/, `like https://${key}.example.com`)
    list(a.senders, `${key}.senders`, SENDER, "a GitHub user name", 1)
    if (a.label !== undefined) text(a.label, `${key}.label`, LABEL, "a label name of 1-50 characters, with no space at either end and no line break or control character")
    if (a.hook !== undefined) text(a.hook, `${key}.hook`, HOOK_ID, "the id of a hook, like h_0123456789ab")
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
  if (s.targets !== undefined) {
    const t = object(s.targets, "targets")
    for (const [name, value] of Object.entries(t)) {
      if (!TARGET.test(name)) fail(`targets: "${name}" must be 1-39 letters, digits, hyphens or underscores, starting with a letter`)
      const { origin, approval } = object(value, `targets.${name}`, ["origin", "approval"])
      const host = typeof origin === "string" && origin.startsWith("https://") ? origin.slice("https://".length) : ""
      if (!isTargetHost(host)) fail(`targets.${name}.origin must be https:// and a hostname only, like https://notify.example.com`)
      if (host === s.domain) fail(`targets.${name}.origin must not be your own domain`)
      if (approval !== undefined && typeof approval !== "boolean") fail(`targets.${name}.approval must be true or false`)
    }
  }
  if (s.globalFetchStrictlyPublic !== undefined && typeof s.globalFetchStrictlyPublic !== "boolean") fail("globalFetchStrictlyPublic must be true or false")
  if (s.notify !== undefined) {
    const n = object(s.notify, "notify", ["kind", "target"])
    if (!NOTIFY_KINDS.includes(n.kind as Notify["kind"])) fail(`notify.kind must be one of: ${NOTIFY_KINDS.join(", ")}`)
    if (typeof n.target !== "string" || !Object.hasOwn((s.targets ?? {}) as object, n.target)) fail("notify.target must be a name in targets")
  }
  if (s.watches !== undefined) {
    const seen = new Set<unknown>()
    for (const [at, value] of each(s.watches, "watches")) {
      const w = object(value, at, ["id", "target", "path", "everyMinutes", "select", "headers"])
      text(w.id, `${at}.id`, WATCH_ID, "1-39 letters, digits, hyphens or underscores")
      if (seen.has(w.id)) fail(`${at}.id "${w.id}" appears more than once in watches`)
      seen.add(w.id)
      if (typeof w.target !== "string" || !Object.hasOwn((s.targets ?? {}) as object, w.target)) fail(`${at}.target must be a name in targets`)
      if (typeof w.path !== "string" || !isExactPath(w.path)) fail(`${at}.path must be a path like /status.json, already percent-encoded`)
      if (w.everyMinutes !== undefined && !(Number.isSafeInteger(w.everyMinutes) && (w.everyMinutes as number) >= WATCH_MIN_MINUTES)) fail(`${at}.everyMinutes must be a whole number of at least ${WATCH_MIN_MINUTES}`)
      if (w.select !== undefined) text(w.select, `${at}.select`, SELECT, "a path in the JSON, like incidents or page.status")
      for (const [name, v] of Object.entries(w.headers === undefined ? {} : object(w.headers, `${at}.headers`))) {
        if (!HEADER_NAME.test(name) || FIXED_HEADERS.includes(name.toLowerCase())) fail(`${at}.headers: "${name}" cannot be used as a header`)
        if (typeof v !== "string" || !HEADER_VALUE.test(v) || v.replace(SECRET_PLACEHOLDER, "").includes("{{")) fail(`${at}.headers.${name} must be printable ASCII text, with secrets written as {{secret.<name>}}`)
      }
    }
  }
  if (s.ai !== undefined) checkAi(s.ai)
  if (s.sources !== undefined) checkSources(s.sources, ((s.access as Settings["access"])?.eventClients ?? []).map((e) => e.source))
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
  // 前の名前の節で書いた導入先には、変数も前の名前で渡す。導入先が変数を名前で検査していても、節を書き換えるまで何も変わらない
  const [actionPrefix, action] = s.yonabe !== undefined && s.action === undefined ? (["YONABE", s.yonabe] as const) : (["ACTION", s.action] as const)
  return {
    worker: {
      compatibility_date: "2026-11-01",
      compatibility_flags: ["nodejs_compat", ...(s.globalFetchStrictlyPublic ? ["global_fetch_strictly_public"] : [])],
      // 秘密の値はここに置かず、void secret で渡す（env.ts）
      vars: {
        CF_ACCESS_TEAM_DOMAIN: s.access?.teamDomain ?? "",
        CF_ACCESS_AUD: s.access?.aud ?? "",
        ACCESS_API_CLIENT_IDS: (s.access?.apiClientIds ?? []).join(","),
        ACCESS_HOOK_CLIENT_IDS: (s.access?.hookClientIds ?? []).join(","),
        ACCESS_EVENT_CLIENTS: (s.access?.eventClients ?? []).map((e) => `${e.clientId}=${e.source}`).join(","),
        ALLOWED_ACCOUNTS: s.allowedAccounts.join(","),
        GITHUB_PAYLOAD_RETENTION_DAYS: s.githubPayloadRetentionDays === undefined ? "" : String(s.githubPayloadRetentionDays),
        [`${actionPrefix}_URL`]: action?.url ?? "",
        [`${actionPrefix}_SENDERS`]: (action?.senders ?? []).join(","),
        [`${actionPrefix}_LABEL`]: action?.label ?? "",
        [`${actionPrefix}_HOOK`]: action?.hook ?? "",
        REPO_ALIASES: (s.repoAliases ?? []).map((a) => `${a.stored}=${a.shown}`).join(","),
        DEFAULT_ISSUE_REPO: s.links?.defaultIssueRepo ?? "",
        BARE_REF_REPOS: (s.links?.bareRefRepos ?? []).join(","),
        IGNORED_REF_PREFIXES: (s.links?.ignoredPrefixes ?? []).join(","),
        HOOK_TARGETS: Object.keys(s.targets ?? {}).length > 0 ? JSON.stringify(s.targets) : "",
        HOOK_NOTIFY: s.notify ? JSON.stringify({ ...s.notify, ...siteOf(s) }) : "",
        WATCHES: s.watches?.length ? JSON.stringify(s.watches.map((w) => ({ ...w, everyMinutes: w.everyMinutes ?? WATCH_EVERY_MINUTES }))) : "",
        SOURCES: sourcesVar(s.sources),
        AI_SETTINGS: s.ai ? JSON.stringify(withLimits(s.ai)) : "",
        CF_ACCESS_MCP_AUD: s.access?.mcp?.aud ?? "",
        ACCESS_MCP_PROPOSERS: (s.access?.mcp?.proposers ?? []).join(","),
      },
    },
    cloudflare: {
      name: s.name,
      ...(s.accountId ? { account_id: s.accountId } : {}),
      workers_dev: open && !s.domain,
      preview_urls: false,
      ...(open && s.domain ? { routes: [{ pattern: s.domain, custom_domain: true }] } : {}),
      d1_databases: [{ binding: "DB", database_name: s.database ?? s.name, migrations_dir: "./db/migrations" }],
      // トレースは外への fetch の URL を残す（https://developers.cloudflare.com/workers/observability/traces/spans-and-attributes/ の url.full）。Hook の path に入れた秘密の値が出る
      observability: { enabled: true, traces: { enabled: false } },
    },
    routing: {
      alwaysUseHttps: true,
      headers: {
        "/*": ["X-Robots-Tag: noindex, nofollow", "X-Content-Type-Options: nosniff"],
      },
    },
  }
}
