import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { authorize, scopesFor, type Authorization } from "../../../scripts/google-auth"
import example from "../../../observation.config.example.json"
import type { SourceSetting } from "../../../src/sources/kinds"

const GMAIL = "https://www.googleapis.com/auth/gmail.readonly"
const CALENDAR = "https://www.googleapis.com/auth/calendar.readonly"
const CODE = "4/example-authorization-code"
const REFRESH = "1//example-refresh-token"

const servers: ReturnType<typeof Bun.serve>[] = []
afterEach(() => servers.splice(0).forEach((s) => s.stop(true)))

/** 偽のトークンのエンドポイント。応答の形は https://developers.google.com/identity/protocols/oauth2/native-app の「Exchange authorization code」の項目の表から作った */
function tokenServer(make: (form: URLSearchParams) => Response = () => Response.json({ access_token: "1/fFAGRNJru1FTz70BzhT3Zg", expires_in: 3920, token_type: "Bearer", scope: GMAIL, refresh_token: REFRESH })) {
  const forms: URLSearchParams[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      forms.push(new URLSearchParams(await request.text()))
      return make(forms.at(-1)!)
    },
  })
  servers.push(server)
  return { forms, tokenUrl: `http://127.0.0.1:${server.port}/token` }
}

/** 人がブラウザで認可する代わりに、画面の URL を受けて、リダイレクト先を開く */
function run(act: (page: URL, open: (params: Record<string, string>, path?: string, init?: RequestInit) => Promise<Response>) => Promise<unknown>, over: Partial<Authorization> = {}) {
  let acted: Promise<unknown> = Promise.resolve()
  const result = authorize({
    clientId: "client.apps.example.com",
    clientSecret: "client-secret-value",
    scopes: [GMAIL],
    show(url) {
      const page = new URL(url)
      acted = act(page, (params, path = "/", init) => fetch(`${page.searchParams.get("redirect_uri")}${path}?${new URLSearchParams(params)}`, init))
    },
    ...over,
  })
  return { result, acted: () => acted }
}
const stateOf = (page: URL) => page.searchParams.get("state")!
const failureOf = (result: Promise<string>) => result.then(() => Promise.reject(new Error("失敗しなかった")), (e: Error) => e)

describe("authorize", () => {
  test("PKCE と state を付けて認可し、更新トークンを返す。終わったら待つのをやめる", async () => {
    const { forms, tokenUrl } = tokenServer()
    let page!: URL
    let shown!: Response
    const { result, acted } = run(async (url, open) => void ([page, shown] = [url, await open({ code: CODE, state: stateOf(url) })]), { tokenUrl })
    expect(await result).toBe(REFRESH)
    await acted()
    const asked = Object.fromEntries(page.searchParams)
    expect(page.origin + page.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth")
    expect(asked).toMatchObject({ client_id: "client.apps.example.com", response_type: "code", scope: GMAIL, access_type: "offline", prompt: "consent", code_challenge_method: "S256" })
    expect(asked.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(page.href).not.toContain("client-secret-value")

    const form = Object.fromEntries(forms[0])
    expect(forms).toHaveLength(1)
    expect(form).toMatchObject({ grant_type: "authorization_code", code: CODE, redirect_uri: asked.redirect_uri, client_id: "client.apps.example.com", client_secret: "client-secret-value" })
    expect(form.code_verifier).toMatch(/^[A-Za-z0-9._~-]{43,128}$/)
    expect(new Bun.CryptoHasher("sha256").update(form.code_verifier).digest("base64url")).toBe(asked.code_challenge)
    expect(page.href).not.toContain(form.code_verifier)

    expect(shown.status).toBe(200)
    expect(await shown.text()).not.toContain(CODE)
    await expect(fetch(asked.redirect_uri)).rejects.toThrow()
  })

  test("認可のたびに、state と code_verifier を変える", async () => {
    const { forms, tokenUrl } = tokenServer()
    const states: string[] = []
    for (let i = 0; i < 2; i++) await run(async (page, open) => (states.push(stateOf(page)), open({ code: CODE, state: stateOf(page) })), { tokenUrl }).result
    expect(new Set([...states, ...forms.map((f) => f.get("code_verifier"))]).size).toBe(4)
    for (const s of states) expect(s.length).toBeGreaterThanOrEqual(43)
  })

  test("state の合わない要求、別の path、別の method は断り、正しい要求を待ち続ける", async () => {
    const { forms, tokenUrl } = tokenServer()
    const statuses: number[] = []
    const { result } = run(
      async (page, open) => {
        for (const [params, path, init] of [[{ code: "stolen" }], [{ code: "stolen", state: "x" }], [{ error: "access_denied", state: "x" }], [{ code: "stolen", state: stateOf(page) }, "/favicon.ico"], [{ code: "stolen", state: stateOf(page) }, "/", { method: "POST" }]] as [Record<string, string>, string?, RequestInit?][]) statuses.push((await open(params, path, init)).status)
        await open({ code: CODE, state: stateOf(page) })
      },
      { tokenUrl },
    )
    expect(await result).toBe(REFRESH)
    expect(statuses).toEqual([400, 400, 400, 404, 404])
    expect(forms.map((f) => f.get("code"))).toEqual([CODE])
  })

  test("断られたら、トークンを求めずに終わる", async () => {
    const { forms, tokenUrl } = tokenServer()
    const error = await failureOf(run((page, open) => open({ error: "access_denied", state: stateOf(page) }), { tokenUrl }).result)
    expect([error.message, forms.length]).toEqual(["認可されなかった（access_denied）", 0])
    const odd = await failureOf(run((page, open) => open({ error: "<script>x</script>", state: stateOf(page) }), { tokenUrl }).result)
    expect(odd.message).toBe("認可されなかった（理由は不明）")
  })

  test("許されなかったスコープと、更新トークンの無い応答を、成功にしない", async () => {
    const partial = tokenServer()
    const error = await failureOf(run((page, open) => open({ code: CODE, state: stateOf(page) }), { tokenUrl: partial.tokenUrl, scopes: [GMAIL, CALENDAR] }).result)
    expect(error.message).toBe(`認可の画面で許されなかったスコープがある: ${CALENDAR}`)
    const without = tokenServer(() => Response.json({ access_token: "a", scope: GMAIL }))
    expect((await failureOf(run((page, open) => open({ code: CODE, state: stateOf(page) }), { tokenUrl: without.tokenUrl }).result)).message).toContain("更新トークンが無い")
  })

  test("失敗の文に、コード、秘密の値、応答の中身が入らない", async () => {
    for (const make of [() => Response.json({ error: "invalid_grant", error_description: `${CODE} ${REFRESH}` }, { status: 400 }), () => new Response(`${CODE} ${REFRESH}`, { status: 500 }), () => new Response(`{${REFRESH}`)]) {
      const { tokenUrl } = tokenServer(make)
      const error = await failureOf(run((page, open) => open({ code: CODE, state: stateOf(page) }), { tokenUrl }).result)
      for (const value of [CODE, REFRESH, "client-secret-value"]) expect(error.message).not.toContain(value)
    }
  })

  test("待つ時間に上限がある", async () => {
    expect((await failureOf(run(async () => {}, { waitMs: 20 }).result)).message).toBe("0.02 秒待っても認可されない")
  })

  test("--port の番号で待つ", async () => {
    const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
    const port = free.port!
    await free.stop(true)
    const { tokenUrl } = tokenServer()
    let redirect = ""
    await run((page, open) => ((redirect = page.searchParams.get("redirect_uri")!), open({ code: CODE, state: stateOf(page) })), { tokenUrl, port }).result
    expect(redirect).toBe(`http://127.0.0.1:${port}`)
  })
})

describe("求めるスコープ", () => {
  const sources = example.sources as SourceSetting[]
  test("設定にある種類の、その credential の分だけにする", () => {
    expect(scopesFor(sources, "default")).toEqual([GMAIL, CALENDAR])
    expect(scopesFor(sources.filter((s) => s.kind === "gmail" || s.kind === "meeting"), "default")).toEqual([GMAIL])
    expect(scopesFor(sources.filter((s) => s.kind === "gcal"), "default")).toEqual([CALENDAR])
    expect([scopesFor(sources.filter((s) => s.kind === "slack" || s.kind === "freee"), "default"), scopesFor(sources, "work"), scopesFor(undefined, "default")]).toEqual([[], [], []])
  })
})

describe("台本", () => {
  const root = join(import.meta.dir, "../../..")
  const base = { PATH: process.env.PATH!, HOME: process.env.HOME! }
  const start = (env: Record<string, string>, ...args: string[]) => Bun.spawnSync(["bun", "scripts/google-auth.ts", ...args], { cwd: root, env: { ...base, ...env }, stdout: "pipe", stderr: "pipe" })
  const client = { GOOGLE_CLIENT_ID: "client.apps.example.com", GOOGLE_CLIENT_SECRET: "client-secret-value" }

  test("認可が済むと、入れる JSON だけを標準出力に、入れる場所を最後の行に出す", async () => {
    const dir = mkdtempSync(join(tmpdir(), "google-auth-"))
    try {
      const preload = join(dir, "token.ts")
      writeFileSync(
        preload,
        `globalThis.fetch = (async (url) => {
          if (String(url) !== "https://oauth2.googleapis.com/token") throw new Error("ほかへつながない")
          return Response.json({ access_token: "a", scope: "${GMAIL} ${CALENDAR}", refresh_token: "${REFRESH}" })
        }) as typeof fetch`,
      )
      const child = Bun.spawn(["bun", "--preload", preload, "scripts/google-auth.ts"], { cwd: root, env: { ...base, ...client, OBSERVATION_CONFIG: "observation.config.example.json" }, stdout: "pipe", stderr: "pipe" })
      let shown = ""
      let isOpened = false
      const decoder = new TextDecoder()
      for (let reader = child.stderr.getReader(), read = await reader.read(); !read.done; read = await reader.read()) {
        shown += decoder.decode(read.value, { stream: true })
        const page = /https:\/\/accounts\.google\.com\S+(?=\n)/.exec(shown)?.[0]
        if (isOpened || !page) continue
        isOpened = true
        const asked = new URL(page).searchParams
        expect((await fetch(`${asked.get("redirect_uri")}/?${new URLSearchParams({ code: CODE, state: asked.get("state")! })}`)).status).toBe(200)
      }
      expect(await child.exited).toBe(0)
      expect(JSON.parse(await new Response(child.stdout).text())).toEqual({ default: { clientId: client.GOOGLE_CLIENT_ID, clientSecret: client.GOOGLE_CLIENT_SECRET, refreshToken: REFRESH } })
      expect(shown.trim().split("\n").at(-1)).toContain("bunx void secret put SOURCE_GOOGLE に入れる")
      for (const value of [REFRESH, client.GOOGLE_CLIENT_SECRET, CODE]) expect(shown).not.toContain(value)
    } finally {
      rmSync(dir, { recursive: true })
    }
  })

  test("値や設定が足りなければ、認可の画面を出さずに終わる", () => {
    const dir = mkdtempSync(join(tmpdir(), "google-auth-"))
    try {
      const config = join(dir, "config.json")
      writeFileSync(config, JSON.stringify({ name: "observation", allowedAccounts: ["example"] }))
      const runs = [start({ OBSERVATION_CONFIG: config }), start({ ...client, OBSERVATION_CONFIG: config }), start({ ...client, OBSERVATION_CONFIG: "observation.config.example.json" }, "work"), start({ ...client, OBSERVATION_CONFIG: "observation.config.example.json" }, "--port", "x")]
      for (const { exitCode, stdout, stderr } of runs) {
        expect([exitCode, stdout.toString()]).toEqual([1, ""])
        expect(stderr.toString()).not.toContain("accounts.google.com")
        expect(stderr.toString()).not.toContain("client-secret-value")
      }
    } finally {
      rmSync(dir, { recursive: true })
    }
  })
})
