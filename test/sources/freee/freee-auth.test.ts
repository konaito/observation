import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { authorize, type Authorization } from "../../../scripts/freee-auth"
import example from "../../../observation.config.example.json"

const CODE = "example-authorization-code"
const REFRESH = "example-refresh-token"
const COMPANY = (example.sources.find((s) => s.kind === "freee") as unknown as { companyId: number }).companyId

const servers: ReturnType<typeof Bun.serve>[] = []
afterEach(() => servers.splice(0).forEach((s) => s.stop(true)))

async function freePort(): Promise<number> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = server.port!
  await server.stop(true)
  return port
}

// 応答の項目は https://developer.freee.co.jp/startguide/getting-access-token の例から作った
const granted = (changed: Record<string, unknown> = {}) => ({ access_token: "example-access-token", token_type: "bearer", expires_in: 21600, refresh_token: REFRESH, scope: "read write default_read", created_at: 1582521384, company_id: String(COMPANY), ...changed })

function tokenServer(make: () => Response = () => Response.json(granted())) {
  const forms: URLSearchParams[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      forms.push(new URLSearchParams(await request.text()))
      return make()
    },
  })
  servers.push(server)
  return { forms, tokenUrl: `http://127.0.0.1:${server.port}/token` }
}

type Open = (params: Record<string, string>, path?: string, init?: RequestInit) => Promise<Response>
/** 人がブラウザで認可する代わりに、画面の URL を受けて、リダイレクト先を開く */
async function run(act: (page: URL, open: Open) => Promise<unknown>, over: Partial<Authorization> = {}) {
  const port = await freePort()
  return authorize({
    clientId: "example-client-id",
    clientSecret: "client-secret-value",
    companyIds: [COMPANY],
    port,
    show(url) {
      void act(new URL(url), (params, path = "/callback", init) => fetch(`http://127.0.0.1:${port}${path}?${new URLSearchParams(params)}`, init))
    },
    ...over,
  })
}
const stateOf = (page: URL) => page.searchParams.get("state")!
const approve = (page: URL, open: Open) => open({ code: CODE, state: stateOf(page) })
const failureOf = (result: Promise<string>) => result.then(() => Promise.reject(new Error("失敗しなかった")), (e: Error) => e)

describe("authorize", () => {
  test("PKCE と state と事業所の選択を付けて認可し、更新トークンを返す。終わったら待つのをやめる", async () => {
    const { forms, tokenUrl } = tokenServer()
    let page!: URL
    expect(await run((url, open) => ((page = url), approve(url, open)), { tokenUrl })).toBe(REFRESH)
    const asked = Object.fromEntries(page.searchParams)
    expect(page.origin + page.pathname).toBe("https://accounts.secure.freee.co.jp/public_api/authorize")
    expect(asked).toMatchObject({ client_id: "example-client-id", response_type: "code", prompt: "select_company", code_challenge_method: "S256" })
    expect(asked.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
    expect(page.href).not.toContain("client-secret-value")

    const form = Object.fromEntries(forms[0])
    expect(forms).toHaveLength(1)
    expect(form).toMatchObject({ grant_type: "authorization_code", code: CODE, redirect_uri: asked.redirect_uri, client_id: "example-client-id", client_secret: "client-secret-value" })
    expect(new Bun.CryptoHasher("sha256").update(form.code_verifier).digest("base64url")).toBe(asked.code_challenge)
    expect(page.href).not.toContain(form.code_verifier)
    await expect(fetch(asked.redirect_uri)).rejects.toThrow()
  })

  test("state の合わない要求、別の path、別の method は断り、正しい要求を待ち続ける", async () => {
    const { forms, tokenUrl } = tokenServer()
    const statuses: number[] = []
    const result = await run(
      async (page, open) => {
        for (const [params, path, init] of [[{ code: "stolen" }], [{ error: "access_denied", state: "x" }], [{ code: "stolen", state: stateOf(page) }, "/"], [{ code: "stolen", state: stateOf(page) }, "/callback", { method: "POST" }]] as [Record<string, string>, string?, RequestInit?][]) statuses.push((await open(params, path, init)).status)
        await approve(page, open)
      },
      { tokenUrl },
    )
    expect([result, statuses, forms.map((f) => f.get("code"))]).toEqual([REFRESH, [400, 400, 404, 404], [CODE]])
  })

  test("設定と違う事業所を認可したら、トークンを出さずに、id を並べて断る", async () => {
    const { tokenUrl } = tokenServer(() => Response.json(granted({ company_id: "999" })))
    const error = await failureOf(run(approve, { tokenUrl }))
    expect(error.message).toContain(`認可した事業所の id は 999 で、設定の companyId（${COMPANY}）と違う`)
    expect(error.message).not.toContain(REFRESH)
    for (const company_id of [undefined, `x ${REFRESH}`]) expect((await failureOf(run(approve, { tokenUrl: tokenServer(() => Response.json(granted({ company_id }))).tokenUrl }))).message).toBe("応答に、認可した事業所の id が無い")
  })

  test("断られたとき、待ち過ぎたとき、トークンに換えられないときの文に、コードと秘密の値が入らない", async () => {
    const { forms, tokenUrl } = tokenServer()
    expect((await failureOf(run((page, open) => open({ error: "access_denied", state: stateOf(page) }), { tokenUrl }))).message).toBe("認可されなかった（access_denied）")
    expect((await failureOf(run(async () => {}, { tokenUrl, waitMs: 20 }))).message).toBe("0.02 秒待っても認可されない")
    expect(forms).toEqual([])
    for (const make of [() => Response.json({ error: "invalid_grant", error_description: `${CODE} ${REFRESH}` }, { status: 401 }), () => new Response(`${CODE} ${REFRESH}`, { status: 500 }), () => new Response(`{${REFRESH}`), () => Response.json(granted({ refresh_token: "" }))]) {
      const error = await failureOf(run(approve, { tokenUrl: tokenServer(make).tokenUrl }))
      for (const value of [CODE, REFRESH, "client-secret-value"]) expect(error.message).not.toContain(value)
    }
  })
})

describe("台本", () => {
  const root = join(import.meta.dir, "../../..")
  const base = { PATH: process.env.PATH!, HOME: process.env.HOME! }
  const client = { FREEE_CLIENT_ID: "example-client-id", FREEE_CLIENT_SECRET: "client-secret-value" }

  async function withConfig(sources: unknown[] | null, check: (env: Record<string, string>, dir: string) => Promise<void>) {
    const dir = mkdtempSync(join(tmpdir(), "freee-auth-"))
    try {
      const config = join(dir, "config.json")
      writeFileSync(config, JSON.stringify({ name: "observation", allowedAccounts: ["example"], ...(sources && { sources }) }))
      await check({ ...base, OBSERVATION_CONFIG: config }, dir)
    } finally {
      rmSync(dir, { recursive: true })
    }
  }
  const freee = (id: string, credential: string, companyId: number) => ({ id, kind: "freee", credential, companyId })

  test("認可が済むと、入れる JSON だけを標準出力に、ほかの credential と入れる場所を標準エラーに出す", async () => {
    await withConfig([freee("freee", "default", 1), freee("freee-second", "second", 2)], async (env, dir) => {
      const preload = join(dir, "token.ts")
      writeFileSync(
        preload,
        `globalThis.fetch = (async (url) => {
          if (String(url) !== "https://accounts.secure.freee.co.jp/public_api/token") throw new Error("ほかへつながない")
          return Response.json(${JSON.stringify(granted({ company_id: "1" }))})
        }) as typeof fetch`,
      )
      const child = Bun.spawn(["bun", "--preload", preload, "scripts/freee-auth.ts", "--port", String(await freePort())], { cwd: root, env: { ...env, ...client }, stdout: "pipe", stderr: "pipe" })
      let shown = ""
      let isOpened = false
      const decoder = new TextDecoder()
      for (let reader = child.stderr.getReader(), read = await reader.read(); !read.done; read = await reader.read()) {
        shown += decoder.decode(read.value, { stream: true })
        const page = /https:\/\/accounts\.secure\.freee\.co\.jp\S+(?=\n)/.exec(shown)?.[0]
        if (isOpened || !page) continue
        isOpened = true
        const asked = new URL(page).searchParams
        expect((await fetch(`${asked.get("redirect_uri")}?${new URLSearchParams({ code: CODE, state: asked.get("state")! })}`)).status).toBe(200)
      }
      expect(await child.exited).toBe(0)
      expect(JSON.parse(await new Response(child.stdout).text())).toEqual({ default: { clientId: client.FREEE_CLIENT_ID, clientSecret: client.FREEE_CLIENT_SECRET, refreshToken: REFRESH } })
      expect(shown).toContain("SOURCE_FREEE は全体が置き換わる。second の値も")
      expect(shown.trim().split("\n").at(-1)).toContain("bunx void secret put SOURCE_FREEE に入れる")
      for (const value of [REFRESH, client.FREEE_CLIENT_SECRET, CODE]) expect(shown).not.toContain(value)
    })
  })

  test("値や設定が足りなければ、認可の画面を出さずに終わる", async () => {
    const start = (env: Record<string, string>, ...args: string[]) => Bun.spawnSync(["bun", "scripts/freee-auth.ts", ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" })
    const refuse = ({ exitCode, stdout, stderr }: ReturnType<typeof start>, hint: string) => {
      expect([exitCode, stdout.toString()]).toEqual([1, ""])
      expect(stderr.toString()).toContain(hint)
      for (const value of ["accounts.secure.freee.co.jp", "client-secret-value"]) expect(stderr.toString()).not.toContain(value)
    }
    await withConfig(null, async (env) => {
      refuse(start(env), "FREEE_CLIENT_ID")
      refuse(start({ ...env, ...client }), "credential が default の freee が無い")
      refuse(start({ ...env, ...client }, "--port", "x"), "--port")
    })
    await withConfig([freee("freee", "default", 1), freee("freee-second", "default", 2)], async (env) => refuse(start({ ...env, ...client }), "credential を分ける"))
  })
})
