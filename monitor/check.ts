export const STALE_AFTER_MS = 10 * 60_000
const TIMEOUT_MS = 20_000
const ERROR_CHARS = 500

export type Outage = { since: number; notified: boolean }

const SECRETS = ["OBSERVATION_URL", "CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET", "DISCORD_WEBHOOK_URL"] as const

export type Watched = Record<(typeof SECRETS)[number], string>

export type Deps = {
  fetch: (url: string, init: RequestInit) => Promise<Response>
  outage: { read(): Promise<Outage | null>; probe(): Promise<void>; write(outage: Outage): Promise<void>; clear(): Promise<void> }
}

type Reading = { completedAt: number | null; problem: string | null }

const unreadable = (problem: string): Reading => ({ completedAt: null, problem })

const timeOf = (value: unknown) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null)

function endpoint(base: string): URL | null {
  const url = URL.parse("/api/hooks", base)
  if (url === null) return null
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost"
  return url.protocol === "https:" || (local && url.protocol === "http:") ? url : null
}

async function readTick(env: Watched, deps: Deps, now: number): Promise<Reading> {
  const url = endpoint(env.OBSERVATION_URL)
  if (url === null) return unreadable("OBSERVATION_URL が https:// の URL でない")
  let response: Response
  try {
    response = await deps.fetch(url.href, {
      headers: { "cf-access-client-id": env.CF_ACCESS_CLIENT_ID, "cf-access-client-secret": env.CF_ACCESS_CLIENT_SECRET },
      // Access は認証の無い要求をログインの画面へ 302 で送る。追うと 200 の HTML になる
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    return unreadable("GET /api/hooks に届かない")
  }
  if (response.status !== 200) return unreadable(`GET /api/hooks が HTTP ${response.status}`)
  let tick: { lastRunAt?: unknown; lastCompletedAt?: unknown; lastError?: unknown } | null
  try {
    const body = (await response.json()) as { tick?: typeof tick }
    tick = body.tick ?? null
  } catch {
    return unreadable("GET /api/hooks の応答が JSON でない")
  }
  if (tick === null) return unreadable("毎分の処理の記録が無い")
  const completedAt = timeOf(tick.lastCompletedAt)
  if (completedAt !== null && now - completedAt < STALE_AFTER_MS) return { completedAt, problem: null }
  const ranAt = timeOf(tick.lastRunAt)
  const called = ranAt !== null && now - ranAt < STALE_AFTER_MS ? "呼ばれているが、最後まで通らない" : "呼ばれていない"
  const error = typeof tick.lastError === "string" ? `。最後のエラー: ${tick.lastError.slice(0, ERROR_CHARS)}` : ""
  return { completedAt, problem: `${called}${error}` }
}

async function notify(env: Watched, deps: Deps, content: string): Promise<void> {
  let response: Response
  try {
    response = await deps.fetch(env.DISCORD_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    // 例外の文は webhook の URL を含みうる
    throw new Error("Discord に届かない")
  }
  if (!response.ok) throw new Error(`Discord が HTTP ${response.status}`)
}

const shown = (at: number | null) => (at === null ? "分からない" : new Date(at).toISOString())
const minutes = (ms: number) => Math.floor(ms / 60_000)

const isComplete = (env: Partial<Watched>): env is Watched => SECRETS.every((name) => env[name])

/** 知らせが送れなかったときは投げて、記録を進めない。次の回が送り直す。KV に書けないときは、送ったことを覚えられないので送らない */
export async function check(env: Partial<Watched>, deps: Deps, now: number): Promise<void> {
  if (!isComplete(env)) {
    console.log(`monitor: secret が足りないので何もしない（${SECRETS.filter((name) => !env[name]).join(", ")}）`)
    return
  }
  const { completedAt, problem } = await readTick(env, deps, now)
  const outage = await deps.outage.read()
  if (problem === null) {
    if (outage === null) return
    if (outage.notified) {
      await deps.outage.probe()
      await notify(env, deps, `observation の毎分の処理が戻った。最後に通った時刻: ${shown(completedAt)}。止まっていたのは約${minutes(now - outage.since)}分`)
    }
    await deps.outage.clear()
    return
  }
  if (outage?.notified) return
  const since = Math.min(outage?.since ?? now, completedAt ?? now)
  if (now - since < STALE_AFTER_MS) {
    if (outage?.since !== since) await deps.outage.write({ since, notified: false })
    return
  }
  await deps.outage.probe()
  await notify(env, deps, `observation の毎分の処理が${minutes(now - since)}分、最後まで通ったと確かめられない。最後に通った時刻: ${shown(completedAt)}。${problem}`)
  await deps.outage.write({ since, notified: true })
}
