import type { HookDeps, SourceReader } from "../core/hooks/types"
import type { PollContext, Poller } from "../core/poll"
import { retentionPoller } from "../core/retention"
import type { Executor, SourceAdapter } from "../core/types"
import { parseAllowed } from "../server/github"
import { repoNames } from "../server/repos"
import { fingerprint, readCredential, type Credential } from "./credentials"
import { freeePoller } from "./freee/adapter"
import { gcalPoller } from "./gcal/adapter"
import { gmailPoller } from "./gmail/adapter"
import { github } from "./github/adapter"
import { catchUpEvents } from "./github/catch-up"
import { payloadRetentionPoller } from "./github/payload-retention"
import { githubReader } from "./github/reader"
import { githubIdFromUrl } from "./github/url"
import { googleAccessToken } from "./google/oauth"
import { KINDS, sourcesIn, type Source } from "./kinds"
import { meetingPoller } from "./meeting/adapter"
import { slackAdapter } from "./slack/adapter"
import { watchPollers, type WatchSpec } from "./watch/adapter"

export type CatchUp = (exec: Executor, now: number) => Promise<void>

export const readers: Record<string, SourceReader> = { [github.id]: githubReader }

export const catchUps: CatchUp[] = [catchUpEvents]

/** SOURCE_<種類> の secret は、種類の設定（KINDS）にある名前で readCredential が読む */
export type SourceEnv = { SOURCES?: string; ALLOWED_ACCOUNTS?: string; REPO_ALIASES?: string; GITHUB_PAYLOAD_RETENTION_DAYS?: string; DEV_NO_AUTH?: string; DEV_SOURCE_ORIGIN?: string }

export type Shared = {
  /** 本文の URL が観測している GitHub の issue か PR を指すなら、その Resource の id */
  resourceIdFromUrl: (url: string) => string | null
  now: () => number
}

export type PollingSource = Extract<Source, { everyMinutes: number }>
export type WebhookSource = Exclude<Source, { everyMinutes: number }>
type Build<S, Made> = (source: S, credential: Credential<string>, shared: Shared) => Made

/** Polling で読む種類。fingerprint は pollers が付ける */
const POLLING: { [K in PollingSource["kind"]]: Build<Extract<Source, { kind: K }>, Poller> } = {
  gmail: (source, credential) => gmailPoller(source, { accessToken: googleAccessToken(credential) }),
  gcal: (source, credential) => gcalPoller(source, { accessToken: googleAccessToken(credential) }),
  meeting: (source, credential, { resourceIdFromUrl }) => meetingPoller(source, { accessToken: googleAccessToken(credential), resourceIdFromUrl }),
  freee: (source, credential) => freeePoller(source, { credential }),
}

/** POST /webhook/<id> で受ける種類 */
const WEBHOOKS: { [K in WebhookSource["kind"]]: Build<Extract<Source, { kind: K }>, SourceAdapter<unknown, unknown>> } = {
  slack: (source, credential, shared) => slackAdapter(source, { credential, ...shared }),
}

export const isWebhookSource = (source: Source): source is WebhookSource => KINDS[source.kind].poll === null

const credentialOf = (env: object, source: Source) => readCredential(env, KINDS[source.kind].secret, source.credential)

function sharedOf(env: SourceEnv): Shared {
  const rules = { names: repoNames(env.REPO_ALIASES), allowed: parseAllowed(env.ALLOWED_ACCOUNTS) }
  return { resourceIdFromUrl: (url) => githubIdFromUrl(url, rules), now: () => Date.now() }
}

// 認証の値が無いときも error の文が指紋に入るので、secret を入れれば指紋が変わり、止まった Poller が戻る
async function sourcePoller(env: SourceEnv, source: PollingSource, shared: Shared): Promise<Poller> {
  const credential = credentialOf(env, source)
  const build = POLLING[source.kind] as Build<PollingSource, Poller>
  return { ...build(source, credential, shared), fingerprint: await fingerprint(source, credential) }
}

export async function pollers(env: SourceEnv & { WATCHES?: string }, deps: Pick<HookDeps, "targets" | "secrets" | "fetch">): Promise<Poller[]> {
  const watches = env.WATCHES ? watchPollers(JSON.parse(env.WATCHES) as WatchSpec[], deps) : []
  const sources = sourcesIn(env)
  // sources の無い導入先に、保持期間の Poller の jobs の行と D1 の読み取りを足さない
  const payloads = env.GITHUB_PAYLOAD_RETENTION_DAYS ? [payloadRetentionPoller(Number(env.GITHUB_PAYLOAD_RETENTION_DAYS))] : []
  if (sources.length === 0) return [...watches, ...payloads]
  const shared = sharedOf(env)
  const polled = await Promise.all(sources.flatMap((source) => (isWebhookSource(source) ? [] : [sourcePoller(env, source, shared)])))
  return [...watches, ...polled, retentionPoller(sources.map(({ id, retentionDays }) => ({ source: id, retentionDays }))), ...payloads]
}

/** sources にある、Webhook で受ける種類の実体の Adapter。無ければ null */
export function webhookAdapter(env: SourceEnv, id: string): SourceAdapter<unknown, unknown> | null {
  const source = sourcesIn(env).find((s) => s.id === id)
  if (!source || !isWebhookSource(source)) return null
  const build = WEBHOOKS[source.kind] as Build<WebhookSource, SourceAdapter<unknown, unknown>>
  return build(source, credentialOf(env, source), sharedOf(env))
}

const LOOPBACK_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}$/

/**
 * Poller の外への要求を送る関数。手元の台本（verify-observation の sources-local.sh）は .env の DEV_SOURCE_ORIGIN で、
 * https://<host><path> への要求を <DEV_SOURCE_ORIGIN>/<host><path> の偽のサービスへ向ける。
 * 本番で本物のサービスへ向くことも、手元で本物へ漏れることも無いよう、設定のキーにせず、DEV_NO_AUTH=1 と loopback の http のときだけ受け、ほかは投げる
 */
export function pollFetch(env: SourceEnv): PollContext["fetch"] {
  const origin = env.DEV_SOURCE_ORIGIN
  // workerd の fetch は、ほかのオブジェクトのメソッドとして呼ぶと this が違うので落ちる
  if (origin === undefined || origin === "") return (input, init) => fetch(input, init)
  if (env.DEV_NO_AUTH !== "1" || !LOOPBACK_ORIGIN.test(origin)) throw new Error("DEV_SOURCE_ORIGIN は、DEV_NO_AUTH=1 の手元で http://127.0.0.1:<port> の形にしたときだけ使える")
  return (input, init) => {
    const url = new URL(input)
    return fetch(`${origin}/${url.host}${url.pathname}${url.search}`, init)
  }
}
