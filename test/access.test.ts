import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { Hono } from "hono"
import { SignJWT, type JWK } from "jose"
import { readFileSync } from "node:fs"
import now from "../middleware/01.access"
import { authorizeAgent, isApiClient, sourceWebhookId, type AccessRequest, type Caller } from "../src/server/access"
import before from "./fixtures/access-before"

describe("isApiClient", () => {
  test("許可リストにある client id だけ通す", () => {
    expect(isApiClient("a.access", "a.access, b.access")).toBe(true)
    expect(isApiClient("b.access", "a.access, b.access")).toBe(true)
    expect(isApiClient("c.access", "a.access, b.access")).toBe(false)
  })
  test("common_name が無い、空、リストが無いときは通さない", () => {
    expect(isApiClient(undefined, "a.access")).toBe(false)
    expect(isApiClient("", "a.access,")).toBe(false)
    expect(isApiClient("a.access", undefined)).toBe(false)
    expect(isApiClient("a.access", "")).toBe(false)
  })
})

const ORIGIN = "https://observation.example.com"
const AUD = "0".repeat(64)
const MCP_AUD = "1".repeat(64)
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
const JSON_BODY = { "content-type": "application/json" }

const ROUTES: [method: string, path: string][] = [
  ["GET", "/"],
  ["GET", "/item"],
  ["GET", "/stats"],
  ["GET", "/api/items"],
  ["GET", "/api/links"],
  ["POST", "/webhook/github"],
  ["POST", "/webhook/:source"],
  ["GET", "/webhook/:source"],
  ["GET", "/api/sources"],
  ["GET", "/api/hooks"],
  ["POST", "/api/hooks"],
  ["GET", "/api/hooks/:id"],
  ["PATCH", "/api/hooks/:id"],
  ["DELETE", "/api/hooks/:id"],
  ["POST", "/api/hooks/:id/test"],
  ["POST", "/api/hooks/:id/run"],
  ["GET", "/api/executions"],
  ["GET", "/api/executions/:id"],
  ["POST", "/api/executions/:id/retry"],
  ["POST", "/api/events"],
  ["GET", "/api/interventions"],
  ["POST", "/api/interventions"],
  ["GET", "/api/interventions/:id"],
  ["POST", "/api/interventions/:id/respond"],
  ["POST", "/mcp"],
  ["GET", "/mcp"],
  ["DELETE", "/mcp"],
  ["GET", "/inbox/:id"],
  ["POST", "/inbox/:id"],
]

type Answer = { status: number; text: string; passed: boolean; route: string | null; caller: Caller | undefined; path: string }
type Who = "person" | "api" | "hook" | "event" | "unlisted" | "nameless" | "other-key" | "broken" | "none"

const warn = spyOn(console, "warn").mockImplementation(() => {})
let jwksServer: ReturnType<typeof Bun.serve>
let env: Record<string, string>
const headers = {} as Record<Who, Record<string, string>>
type McpWho = "oauth" | "proposer" | "token" | "proposer-token" | "nameless"
const mcpHeaders = {} as Record<McpWho, Record<string, string>>

// この試験のためだけに作った鍵で、外では使わない。その場で作ると、負荷の高い機械で beforeAll の上限の5秒を超える（#146）
const GOOD = {
  kty: "RSA",
  n: "sUESXRx8qJQrOJwN1qUrkz_MsuAA1eu7-xloUOOM5UV1eFBTBeNfxSA0X3pFsGZFLHGzKJ0CCBj0uTRf0kT4n9meS1zl5DPBcf5z-3ivZQFvZevNgtmSBj_8OxQrQIsvxdl6LJ2qdCaoUgDYnVIdfMNzvXH34e1wOGI-CnPBbnBRJXTKdJRaZ4gO-cqYCrho-0QTK-h_EiUZ7AkWaAT0rZ9KJCWA0KT7-blF6Ph5f1Q-ovlaV1k-sgkeK_euXizS3enGmyaI7msd9rZvUKfzQNK5K8s7r7cuHuLTjiaMh_D3tsGW1NgRU8OjCuuF1cD6XuSVXLRBA-69DQj6Ixe_rQ",
  e: "AQAB",
  d: "QoDMD4QrHyKsTqp6JLDGtxHmTqxtk9VEq5KeSU7-o1yalL_qTli_K1oIXFQnRmYwiNrF4bR6uSgH1V7Znq4C7BJ9agAaPrLOXuMdh9mBUO-naIF-kxvnRhIGo_HOwoIWM_CC_q9O7xI777xiiS_wYUmBqK_UVX88reLqLQi-J507bFFwIcey5KcT_1KrmktYM6cMtWbxrzkOXttGfQ3dymuuTmdGIASGBXDf-ivxm6VeHrZO48iIW8FeFnk8A_Yrrce_16Z52sFEf4BxHTcbrNa7W8vYHaElMGzhK5JUJlcIL3Upz7wxwFM1qZg65MWQhD-Vlo1NxgZFIDkaJCv7rw",
  p: "2UcYsl5PF5wFmYh9iROE_76OfmwSOr0-9Jth5t51-rbgH3bY6Xbea-6vP9BFk2v8IJHGEtjXMBweleXHhXfD0nGQ_9MNoiHlDkCodNg-E_D4n86dmjs5kcBfy4OwUAlCtB7lTKhSWJd0-ryGVW3EBRhvXZToZDyagtCeC1ki8Js",
  q: "0Nf5S8BLktgmOQ1tnZdkBuraPFjPRlgxE086-1941-0UgEtCeezUWiTRnFOuGJ8wo9TnUnIr3sNgArqqzPXb08OgRSU-lzZFTM1hxJWteCLC4obo_UtE8uW5Pg-O6LEkisqeFY5Po9BQKCTwNQC32YE9S3-IOgz5tZ8Je9bcIVc",
  dp: "MUQZqXgQ3v2Vl3aHYGl4orSGgsvmZkM63yPMUxjmD28f6oJ8NJOrYzW_rux-mirGBGyJSQS55kK5_KsZTn4VfMYbZqZoVPbyhQTMLZJKoSLmfPXQboQ3TYEdN3wooj03TrgirfsMkOHmuGO-4ef9plogBkwZVYEYV8kNzOztKzk",
  dq: "O09aqTyvOcDQ-hrqKns4GQ7Rc5n1I5EgPs-dfI4cj5Xw4I5_DolHtWIHdVH-e1eaRKzOFQf_lX_-4EeLAjJAf99qwLhXEjKDc9BQF7g6T4fvuM1_lY-uwRykgw-AEm1cZ14rjwufanJakUwMO8E8dTTS54IMeg_9Sqsj0luuoHk",
  qi: "ECHWR1YQxyPOHc1q2gV87qt33FdK8XJxOXFyNitKQ6mbK6gWE7G1EFGEu7TYyqDUB4UvWXKnYrVF5QZfWFAiys9WDQuTL9oiabcKQ9lwf0xU9K7Vd6r7qEwTkCL4Hb-hHdmhqn7ANTKaRs9OXfDP9ztNpyiBqvqsSdFeGQa5Pls",
}
const OTHER = {
  kty: "RSA",
  n: "r3iD3izpFxKCDXgGGgi7Cf_gAIcIBHoWTL3BJ6HuuboZN8EOQBSKiyg6B9UWQBVQPZO0F5Os5CyiqiybEx8ingRdB-P2XM3xVh46PeRafEzXwkJMQR6_8Y_xr9TQeCm4rccaaowxiiObfNQyJmjI-HwIAvJKhubI8YXrclxM_TIzAdAhERraUt4oxCtnOU1q_KG7_-q1v1B2PvX-8fRollEqhXaduT4qyX4X7yipW3u8mkIjS-xOUZTbh2toifthMvQF0-YBUIJx5vsLZg2K_nfY6poK4xJxGaWGlqXasI2HgdJDuvmheKSCrOObi0zq3k__rN0rFjxUgQsV_1-plw",
  e: "AQAB",
  d: "IL2veVLO8VeqPaIiHVR4te5xGRgZBmDTbWFQu7jq5uvTDcSviIRsr3eDkHeRrcZsUPkQ9v8-mNq9RVyKWQCLwIlW5ISEMR_aQrPkMS09NwlNjvk46kO3E_dEZQckGO_L_lzy0GO1UK3BMwMTEnil2zulcQtNnatNXkebPZz8Xpfir1iAhAaV1k8mYg2Dejd6kjgWaqWSwlodemi4Ij09kHBiX9LW-8r64N__sGVIFFdwnY7R89SgJ69yGygmJYP76ThQf6bUnriEOiT50xcprP9pnPOKozZ65qeh8hBfVFnePBTo5M-GanzAyKMfuxxRYwxpj5H1D7jGPTLLxn75QQ",
  p: "2TVIhQWyD2_VqznXRVQ8GixMm9rgy25BJG0t6DHqVbkBaPlMQff0MhxLppb6HxjCICdK_5jp1M48CXnseSnui4Th8OURlD_sFw2PVjvAojXC47frNfwufK-bfAIW24Fb6bhBTB4ALeoIHBgkuWVmt1J3-pAevzUwZYr-Du_VjVc",
  q: "zs8BrsUj0Mg8rTRUv9Ty5ulV8G35trwvcozkTtXIXSBoiUKeDDCe1ktZzyJWnr4fzgXCyBNMFNTisLulctTKLh1FY12RRbTb7AcwsYK_80zjAFk7H6o1cNDb-55MChYu5J74uwi0wohxL5Ei5tUfJM-fxs-cCzr0QdI9yPkE3cE",
  dp: "HAnwzpspnSyGnI_e5ig1iftl-EiM9DXLWvRtFKg848v6Dp7_5RQpBb75VQvwRctgY94upEgNB1eIEIEYsZtkG8aPlBU967FEvMUXV75m44mlGthHGLTxG09f9uYeJT_RqZ4Lb9P_me24FkhXlUctt0SCEGpCTdSD5tfGbA8xtgk",
  dq: "KBklB2D7_8hDU4X5BLTiX_lQC20XZOH6BSjiP5Ld5YiaHDsJb-2hboVvpWTQDLlqa0TcrnRnZQad6YyImMo_ZU-Rm6GRwEU_-vSt8U0bsK3wuamTeCFFeVlVveTEc5Q3hWZ5bbJTcgCIiaOHc-BQyI9lOGQaqmbE41pDVotJ8UE",
  qi: "hEd7gAF0H0SIOSE_NGO3oQN_6nzEn0CPOY0I779Hs0lBDegEgxl5AkI0aLHYT-fuSCBsIzJ5uOC50F8hJFreNVOXGyoX4sfvBfvXHAHqbb6fzGMHSiYRkbcxzuY3UMMa-HI-xAi70tOhnibXWx5KF22xS24eaHXQWpZuAaLLOmU",
}

beforeAll(async () => {
  const jwk = { kty: GOOD.kty, n: GOOD.n, e: GOOD.e, kid: "k", alg: "RS256" }
  jwksServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ keys: [jwk] }) })
  const team = `http://127.0.0.1:${jwksServer.port}`
  const sign = async (claims: Record<string, unknown>, key: JWK = GOOD, audience = AUD) => ({
    "cf-access-jwt-assertion": await new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(team).setAudience(audience).setExpirationTime("1h").sign(key),
  })
  Object.assign(headers, {
    person: await sign({ email: "person@example.com" }),
    api: await sign({ common_name: "api.access" }),
    hook: await sign({ common_name: "hook.access" }),
    event: await sign({ common_name: "event.access" }),
    unlisted: await sign({ common_name: "deploy.access" }),
    nameless: await sign({}),
    "other-key": await sign({ email: "person@example.com" }, OTHER),
    broken: { "cf-access-jwt-assertion": "x" },
    none: {},
  } satisfies Record<Who, Record<string, string>>)
  Object.assign(mcpHeaders, {
    oauth: await sign({ email: "person@example.com" }, GOOD, MCP_AUD),
    proposer: await sign({ email: "owner@example.com" }, GOOD, MCP_AUD),
    token: await sign({ common_name: "mcp.access" }, GOOD, MCP_AUD),
    "proposer-token": await sign({ common_name: "drafter.access" }, GOOD, MCP_AUD),
    nameless: await sign({}, GOOD, MCP_AUD),
  } satisfies Record<McpWho, Record<string, string>>)
  env = {
    CF_ACCESS_TEAM_DOMAIN: team,
    CF_ACCESS_AUD: AUD,
    ACCESS_API_CLIENT_IDS: "api.access",
    ACCESS_HOOK_CLIENT_IDS: "hook.access",
    ACCESS_EVENT_CLIENTS: "event.access=ci",
  }
})
afterAll(() => {
  warn.mockRestore()
  return jwksServer.stop(true)
})

const BEFORE_VARS = ["CF_ACCESS_TEAM_DOMAIN", "CF_ACCESS_AUD", "ACCESS_API_CLIENT_IDS"]
const withoutNewKeys = () => ({ ...Object.fromEntries(BEFORE_VARS.map((k) => [k, env[k]])), ACCESS_HOOK_CLIENT_IDS: "", ACCESS_EVENT_CLIENTS: "" })

type Middleware = typeof now
function mount(middleware: Middleware) {
  let answer: Answer
  const app = new Hono<{ Variables: { caller: Caller } }>()
  app.use(async (c, next) => {
    answer.path = c.req.path
    await next()
  })
  app.use(middleware as never)
  app.use(async (c, next) => {
    answer.passed = true
    answer.caller = c.get("caller")
    await next()
  })
  for (const [method, route] of ROUTES)
    app.on(method, route, (c) => {
      answer.route = `${method} ${route}`
      return c.text(answer.route)
    })
  return async (method: string, url: string, extra: Record<string, string>, vars: Record<string, string>) => {
    answer = { status: 0, text: "", passed: false, route: null, caller: undefined, path: "" }
    const res = await app.request(url, { method, headers: extra }, vars)
    return { ...answer, status: res.status, text: await res.text() }
  }
}
const apps = new Map<Middleware, ReturnType<typeof mount>>([
  [now, mount(now)],
  [before, mount(before)],
])
const ask = (middleware: Middleware, method: string, path: string, extra: Record<string, string>, vars = env, origin = ORIGIN) => apps.get(middleware)!(method, `${origin}${path}`, extra, vars)
const as = (who: Who, method: string, path: string, extra: Record<string, string> = {}) => ask(now, method, path, { ...headers[who], ...extra })

const seen = ({ status, text, passed, route }: Answer) => ({ status, text, passed, route })

const reads = (method: string) => method === "GET" || method === "HEAD"
// 画面の書き込みの決まり（docs/design/phase-6-dashboard.md の6.2）がかかる要求。path は router が route と合わせる値
const screenWrite = (method: string, path: string) => !reads(method) && !/^\/(?:api|webhook|__void)\//.test(path)
const NOT_FORM = "forbidden: writes need content-type: application/x-www-form-urlencoded"

describe("10.2 の表", () => {
  const isRead = (m: string) => m === "GET" || m === "HEAD"
  const HOOK_PATHS = ["/api/hooks", "/api/hooks/h_1", "/api/hooks/h_1/test", "/api/hooks/h_1/run", "/api/executions", "/api/executions/h_1:12", "/api/executions/h_1:12/retry"]
  const READ_PATHS = ["/api/events/1", "/api/resources", "/api/resources/mail:t1", "/api/relations", "/api/ai"]
  const INTERVENTION_PATHS = ["/api/interventions", "/api/interventions/h_1:12:approval", "/api/interventions/h_1:12:approval/respond"]
  const rows: [paths: string[], passes: (who: Who, method: string) => boolean][] = [
    [["/api/items", "/api/links"], (who) => who === "person" || who === "api"],
    [HOOK_PATHS, (who, m) => who === "person" || who === "hook" || (who === "api" && isRead(m))],
    [["/api/events"], (who, m) => who === "person" || (who === "event" && m === "POST") || ((who === "api" || who === "hook") && isRead(m))],
    [READ_PATHS, (who, m) => who === "person" || ((who === "api" || who === "hook") && isRead(m))],
    [INTERVENTION_PATHS, (who, m) => who === "person" || ((who === "api" || who === "hook") && isRead(m))],
    [["/api/sources"], (who, m) => who === "person" || ((who === "api" || who === "hook") && isRead(m))],
  ]
  for (const [paths, passes] of rows)
    test(`${paths.join("、")} の全部の組み合わせ`, async () => {
      for (const path of paths)
        for (const method of METHODS)
          for (const who of ["person", "api", "hook", "event", "unlisted", "nameless", "other-key", "broken", "none"] as Who[]) {
            const { passed, status } = await as(who, method, path, JSON_BODY)
            expect({ who, method, path, passed }).toEqual({ who, method, path, passed: passes(who, method) })
            if (!passed) expect(status).toBe(403)
          }
    })

  test("2つの一覧に入れたトークンは、どちらの口も呼べる", async () => {
    const both = { ...env, ACCESS_HOOK_CLIENT_IDS: "api.access, hook.access" }
    expect((await ask(now, "POST", "/api/hooks", headers.api, both)).route).toBe("POST /api/hooks")
    expect((await ask(now, "GET", "/api/items", headers.api, both)).route).toBe("GET /api/items")
    expect((await ask(now, "POST", "/api/interventions/h_1:12:approval/respond", { ...headers.api, ...JSON_BODY }, both)).status).toBe(403)
  })

  test("一覧に無い /api/ の path は、どのトークンも断り、人は通す", async () => {
    for (const path of ["/api/interventionsx", "/api/sourcesx", "/api/sources/slack", "/api/resourcesx", "/api/relations/1", "/api/aix", "/api/mcp", "/api/", "/api/items/1", "/api/hooksx", "/api/hook", "/api/eventsx"])
      for (const method of METHODS) {
        for (const who of ["api", "hook", "event", "unlisted"] as Who[]) expect({ who, method, path, ...seen(await as(who, method, path, JSON_BODY)) }).toMatchObject({ who, method, path, status: 403, passed: false })
        expect((await as("person", method, path, JSON_BODY)).passed).toBe(true)
      }
  })
})

// /api/items と /api/links は、読むトークンのどのメソッドも通し、人の書き込みも確かめない。ここに書く口を足すと、配り済みのトークンで書ける
test("メソッドを問わず通す口は、GET の route しか持たない", () => {
  for (const name of ["items", "links"]) {
    const source = readFileSync(new URL(`../routes/api/${name}.ts`, import.meta.url), "utf8")
    expect([...source.matchAll(/^export (?:(?:async )?function|const|let|default|\{) ?(\w*)/gm)].map((m) => m[1])).toEqual(["GET"])
  }
})

describe("書き方を変えた path", () => {
  const WRITES = [
    "/api/%68ooks",
    "/api/%68%6F%6f%6b%73",
    "/api/hooks/",
    "/api/hooks/h_1/%74est",
    "/api/hooks/h_1%2Frun",
    "/api/hooks/%zz",
    "/api/%zz/hooks",
    "/api/items/../hooks",
    "/api/items/%2e%2e/hooks",
    "/api/items/%2e%2e%2fhooks",
    "/api/items%2f..%2fhooks",
    "/api/items/..;/hooks",
    "/api/items%00",
    "/api/items;/../hooks",
    "/api\\hooks",
    "/api/%2568ooks",
    "/api/%252568ooks",
    "/api/hooks%23",
    "/api/hooks%3Fx=/api/items",
    "/api/hooks?x=/api/items",
    "/api/Hooks",
    "/API/hooks",
    "/api//hooks",
    "//api/hooks",
    "/%61pi/hooks",
    "/%61%70%69/%68ooks",
    "/__void/../api/hooks",
    "/__void/%2e%2e/api/hooks",
    "/api/execution%73/h_1:12/retry",
    "/api/event%73",
  ]
  test("読むトークンは、どの書き方でも書けない", async () => {
    for (const path of WRITES)
      for (const method of METHODS.filter((m) => m !== "GET" && m !== "HEAD")) {
        const { passed, route, status } = await as("api", method, path, JSON_BODY)
        expect({ method, path, passed, route, status }).toEqual({ method, path, passed: false, route: null, status: 403 })
      }
  })
  test("どのトークンも、どの書き方でも介入に答えられない", async () => {
    const answers = [
      "/api/interventions/h_1:12:approval/respond",
      "/api/interventions/h_1:12:approval/respon%64",
      "/api/%69nterventions/h_1:12:approval/respond",
      "/api/interventions/h_1%3A12%3Aapproval/respond",
      "/api/hooks/../interventions/h_1:12:approval/respond",
      "/api/hooks/%2e%2e/interventions/h_1:12:approval/respond",
      "/api//interventions/h_1:12:approval/respond",
      "/api/interventions/h_1:12:approval/respond/",
    ]
    const both = { ...env, ACCESS_API_CLIENT_IDS: "api.access, hook.access", ACCESS_HOOK_CLIENT_IDS: "api.access, hook.access", ACCESS_EVENT_CLIENTS: "api.access=ci, hook.access=ci, event.access=ci" }
    for (const path of answers)
      for (const method of METHODS.filter((m) => m !== "GET" && m !== "HEAD"))
        for (const who of ["api", "hook", "event", "unlisted"] as Who[])
          for (const vars of [env, both]) {
            const { passed, status } = await ask(now, method, path, { ...headers[who], ...JSON_BODY }, vars)
            expect({ who, method, path, passed, status }).toEqual({ who, method, path, passed: false, status: 403 })
          }
  })
  test("route に届く書き方は、書けるトークンなら届く。復号できない path は断る", async () => {
    expect((await as("hook", "POST", "/api/%68ooks")).route).toBe("POST /api/hooks")
    expect((await as("hook", "POST", "/api/items/%2e%2e/hooks")).route).toBe("POST /api/hooks")
    expect((await as("hook", "POST", "/api/hooks/h_1/%74est")).route).toBe("POST /api/hooks/:id/test")
    expect((await as("hook", "GET", "/api/hooks/%zz")).status).toBe(403)
    expect((await as("hook", "GET", "/api/hooks/%E3%81")).status).toBe(403)
    expect((await as("api", "GET", "/api/%69tems")).route).toBe("GET /api/items")
  })
})

describe("人が書く要求", () => {
  const writes: [string, string][] = [
    ["POST", "/api/hooks"],
    ["PATCH", "/api/hooks/h_1"],
    ["DELETE", "/api/hooks/h_1"],
    ["POST", "/api/executions/h_1:12/retry"],
    ["POST", "/api/events"],
    ["POST", "/api/interventions"],
    ["POST", "/api/interventions/h_1:12:approval/respond"],
    ["POST", "/api/%68ooks"],
    ["POST", "/%61pi/hooks"],
  ]
  test("application/json で、同じサイトか、Sec-Fetch-Site の無い要求だけ通す", async () => {
    for (const [method, path] of writes) {
      for (const type of ["application/json", "application/json; charset=utf-8", "Application/JSON"])
        for (const site of [undefined, "same-origin", "none"])
          expect((await as("person", method, path, { "content-type": type, ...(site && { "sec-fetch-site": site }) })).route).not.toBeNull()
      for (const site of ["cross-site", "same-site", "", "Same-Origin", "same-origin, cross-site"]) expect((await as("person", method, path, { ...JSON_BODY, "sec-fetch-site": site })).status).toBe(403)
      for (const type of [undefined, "text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "text/plain; application/json", "text/plain, application/json", "application/jsonp"])
        expect((await as("person", method, path, type === undefined ? {} : { "content-type": type })).status).toBe(403)
    }
  })
  test("読む要求には掛けない。別のサイトのリンクから開ける", async () => {
    for (const path of ["/api/hooks", "/api/executions", "/api/items", "/"]) for (const method of ["GET", "HEAD"]) expect((await as("person", method, path, { "sec-fetch-site": "cross-site" })).status).toBe(200)
  })
  test("手元で確認を飛ばしたときも、人として確かめる", async () => {
    const dev = { DEV_NO_AUTH: "1" }
    const local = (extra: Record<string, string>) => ask(now, "POST", "/api/hooks", extra, dev, "http://127.0.0.1:5317")
    expect(await local(JSON_BODY)).toMatchObject({ route: "POST /api/hooks", caller: { kind: "person", id: null, source: "manual" } })
    expect((await local({ ...JSON_BODY, "sec-fetch-site": "cross-site" })).status).toBe(403)
    expect((await local({})).status).toBe(403)
    expect((await ask(now, "POST", "/api/hooks", JSON_BODY, dev)).status).toBe(403)
  })
})

describe("画面の書き込み（docs/design/phase-6-dashboard.md の6.2）", () => {
  const FORM = { "content-type": "application/x-www-form-urlencoded" }
  const SCREEN = "/inbox/h_1%3A12%3Aapproval"
  const post = (extra: Record<string, string>, path = SCREEN, method = "POST") => as("person", method, path, extra)

  test("決めた組。通るのは、フォームの content-type で、Sec-Fetch-Site が same-origin か、それが無くて Origin が自分の origin のときだけ", async () => {
    const cases: [name: string, extra: Record<string, string>, passes: boolean][] = [
      ["same-origin", { ...FORM, "sec-fetch-site": "same-origin" }, true],
      ["same-site", { ...FORM, "sec-fetch-site": "same-site" }, false],
      ["cross-site", { ...FORM, "sec-fetch-site": "cross-site" }, false],
      ["none", { ...FORM, "sec-fetch-site": "none" }, false],
      ["Origin だけ", { ...FORM, origin: ORIGIN }, true],
      ["どちらも無い", FORM, false],
      ["Origin が null", { ...FORM, origin: "null" }, false],
      ["ポートだけ違う Origin", { ...FORM, origin: `${ORIGIN}:8443` }, false],
      ["scheme だけ違う Origin", { ...FORM, origin: ORIGIN.replace("https:", "http:") }, false],
      ["別のサブドメインの Origin", { ...FORM, origin: ORIGIN.replace("observation.", "other.") }, false],
      ["Origin の後ろに /", { ...FORM, origin: `${ORIGIN}/` }, false],
      ["same-origin で content-type が JSON", { ...JSON_BODY, "sec-fetch-site": "same-origin" }, false],
      ["same-origin で content-type が無い", { "sec-fetch-site": "same-origin" }, false],
      ["same-origin で content-type が multipart", { "content-type": "multipart/form-data; boundary=x", "sec-fetch-site": "same-origin" }, false],
      ["same-origin で content-type が text/plain", { "content-type": "text/plain", "sec-fetch-site": "same-origin" }, false],
      ["Origin が自分でも Sec-Fetch-Site が cross-site", { ...FORM, "sec-fetch-site": "cross-site", origin: ORIGIN }, false],
      ["Sec-Fetch-Site が空", { ...FORM, "sec-fetch-site": "", origin: ORIGIN }, false],
      ["Sec-Fetch-Site が大文字", { ...FORM, "sec-fetch-site": "Same-Origin" }, false],
      ["charset の付いたフォーム", { "content-type": "application/x-www-form-urlencoded; charset=UTF-8", "sec-fetch-site": "same-origin" }, true],
      ["大文字のフォーム", { "content-type": "Application/X-WWW-Form-Urlencoded", origin: ORIGIN }, true],
    ]
    for (const [name, extra, passes] of cases) {
      const answer = await post(extra)
      expect({ name, passed: answer.passed, status: answer.status, route: answer.route }).toEqual(
        passes ? { name, passed: true, status: 200, route: "POST /inbox/:id" } : { name, passed: false, status: 403, route: null },
      )
    }
  })

  test("全部の組。Sec-Fetch-Site、Origin、content-type、メソッドの値を掛け合わせる", async () => {
    const sites = [undefined, "same-origin", "same-site", "cross-site", "none", "", "Same-Origin"]
    const origins = [undefined, ORIGIN, "null", `${ORIGIN}:8443`, ORIGIN.replace("https:", "http:"), "https://evil.example.net", `${ORIGIN}/`]
    const types = [undefined, "application/x-www-form-urlencoded", "application/x-www-form-urlencoded;charset=utf-8", "application/json", "text/plain", "multipart/form-data; boundary=x", "application/x-www-form-urlencodedx"]
    let passed = 0
    for (const method of METHODS.filter((m) => !reads(m)))
      for (const site of sites)
        for (const origin of origins)
          for (const type of types) {
            const extra = { ...(site !== undefined && { "sec-fetch-site": site }), ...(origin !== undefined && { origin }), ...(type !== undefined && { "content-type": type }) }
            const form = type !== undefined && type.split(";")[0] === "application/x-www-form-urlencoded"
            const fromHere = site !== undefined ? site === "same-origin" : origin === ORIGIN
            const answer = await post(extra, SCREEN, method)
            expect({ method, site, origin, type, passed: answer.passed }).toEqual({ method, site, origin, type, passed: form && fromHere })
            if (!answer.passed) expect(answer.status).toBe(403)
            else passed++
          }
    expect(passed).toBeGreaterThan(0)
  })

  test("読む要求には掛けない。別のサイトのリンクから開ける", async () => {
    for (const method of ["GET", "HEAD"]) expect((await post({ "sec-fetch-site": "cross-site", origin: "https://evil.example.net" }, SCREEN, method)).status).toBe(200)
  })

  test("/api/ の書き込みの判定は変わらない。フォームの content-type と same-origin でも断り、JSON は前と同じに通す", async () => {
    for (const path of ["/api/hooks", "/api/interventions/h_1:12:approval/respond", "/api/events"]) {
      expect((await post({ ...FORM, "sec-fetch-site": "same-origin", origin: ORIGIN }, path)).status).toBe(403)
      for (const site of [undefined, "same-origin", "none"]) expect((await post({ ...JSON_BODY, ...(site && { "sec-fetch-site": site }) }, path)).passed).toBe(true)
    }
    for (const path of ["/api/items", "/api/links"]) expect((await post({ "sec-fetch-site": "cross-site" }, path)).passed).toBe(true)
  })

  test("/webhook/ と /__void/ の下は、それぞれの決まりのまま", async () => {
    expect(await post({}, "/webhook/slack")).toMatchObject({ passed: true, route: "POST /webhook/:source" })
    const dev = (path: string) => ask(now, "POST", path, {}, { DEV_NO_AUTH: "1" }, "http://127.0.0.1:5317")
    // 手元の tick は header を付けない POST で動く（docs/design/phase-6-dashboard.md の付録 B-6）
    expect((await dev("/__void/scheduled")).passed).toBe(true)
    expect((await dev(SCREEN)).status).toBe(403)
    const local = await ask(now, "POST", SCREEN, { ...FORM, origin: "http://127.0.0.1:5317" }, { DEV_NO_AUTH: "1" }, "http://127.0.0.1:5317")
    expect(local).toMatchObject({ passed: true, route: "POST /inbox/:id", caller: { kind: "person", id: null } })
    expect((await ask(now, "POST", SCREEN, { ...FORM, origin: "http://localhost:5317" }, { DEV_NO_AUTH: "1" }, "http://127.0.0.1:5317")).status).toBe(403)
  })

  test("書き方を変えた path でも、別のサイトからのフォームは /webhook/ の外の route に届かない", async () => {
    const paths = [
      SCREEN,
      "/inbox/x",
      "/%69nbox/x",
      "/inbox/x/",
      "/INBOX/x",
      "//inbox/x",
      "/inbox//x",
      "/x/../inbox/x",
      "/x/%2e%2e/inbox/x",
      "/__void/../inbox/x",
      "/__void/%2e%2e/inbox/x",
      "/__void/..%2finbox/x",
      "/__void%2f../inbox/x",
      "/webhook/../inbox/x",
      "/webhook/%2e%2e/inbox/x",
      "/webhook/..%2finbox/x",
      "/api/../inbox/x",
      "/api/%2e%2e/inbox/x",
      "/api/..%2finbox/x",
      "/api%2f../inbox/x",
      "/inbox/x?x=/api/hooks",
      "/inbox/x%3Fx=/api/hooks",
      "/inbox\\x",
    ]
    for (const path of paths)
      for (const method of METHODS.filter((m) => !reads(m)))
        for (const extra of [
          { ...FORM, "sec-fetch-site": "cross-site", origin: "https://evil.example.net" },
          { ...FORM, origin: "https://evil.example.net" },
          { ...FORM, "sec-fetch-site": "same-site" },
          FORM,
        ]) {
          const { route } = await post(extra, path, method)
          expect({ method, path, route: route !== null && !route.startsWith("POST /webhook/") ? route : null }).toEqual({ method, path, route: null })
        }
    // 同じ画面からのフォームなら届く書き方。上の断りが、届かない path だけを見ていたのではないことを確かめる
    const reached: string[] = []
    for (const path of paths) if ((await post({ ...FORM, "sec-fetch-site": "same-origin" }, path)).route === "POST /inbox/:id") reached.push(path)
    expect(reached).toEqual([SCREEN, "/inbox/x", "/%69nbox/x", "/x/../inbox/x", "/x/%2e%2e/inbox/x", "/__void/../inbox/x", "/__void/%2e%2e/inbox/x", "/webhook/../inbox/x", "/webhook/%2e%2e/inbox/x", "/api/../inbox/x", "/api/%2e%2e/inbox/x", "/inbox/x?x=/api/hooks", "/inbox\\x"])
  })

  test("サービストークンは、新しい画面を開けず、送れない", async () => {
    const both = { ...env, ACCESS_API_CLIENT_IDS: "api.access, hook.access", ACCESS_HOOK_CLIENT_IDS: "api.access, hook.access", ACCESS_EVENT_CLIENTS: "api.access=ci, hook.access=ci, event.access=ci" }
    for (const who of ["api", "hook", "event", "unlisted", "nameless"] as Who[])
      for (const method of METHODS)
        for (const vars of [env, both]) {
          const answer = await ask(now, method, SCREEN, { ...headers[who], ...FORM, "sec-fetch-site": "same-origin", origin: ORIGIN }, vars)
          expect({ who, method, passed: answer.passed, status: answer.status }).toEqual({ who, method, passed: false, status: 403 })
        }
  })
})

test("route は、誰が呼んだかを caller で読む", async () => {
  expect((await as("person", "POST", "/api/events", JSON_BODY)).caller).toEqual({ kind: "person", id: "person@example.com", source: "manual" })
  expect((await as("event", "POST", "/api/events")).caller).toEqual({ kind: "token", id: "event.access", source: "ci" })
  expect((await as("hook", "POST", "/api/hooks")).caller).toEqual({ kind: "token", id: "hook.access", source: null })
})
test("source の無い行は、書けるトークンにしない", async () => {
  for (const list of ["event.access", "event.access=", "xevent.access=ci", "event.accessx=ci"]) expect((await ask(now, "POST", "/api/events", headers.event, { ...env, ACCESS_EVENT_CLIENTS: list })).status).toBe(403)
})

// 凍結した前の middleware（test/fixtures/access-before.ts）と、同じ要求を送って並べる
describe("前の middleware との違い", () => {
  const WHO: Who[] = ["person", "api", "hook", "event", "unlisted", "nameless", "other-key", "broken", "none"]
  const EXTRA: Record<string, string>[] = [{}, { "content-type": "text/plain", "sec-fetch-site": "cross-site" }]
  // 数万の要求を送るので、bun の既定の5秒では遅い機械で足りない
  const MANY = 60_000
  const EXISTING = ["/", "/item", "/stats", "/api/items", "/api/links", "/webhook/github", "/__void/ping", "/__void/migrate/app", "/nothing"]

  const respell = (path: string) => {
    const last = path.length - 1
    const escape = (i: number) => `${path.slice(0, i)}%${path.charCodeAt(i).toString(16)}${path.slice(i + 1)}`
    return [
      path,
      `${path}?repo=example/app&number=1`,
      `${path}/`,
      `${path}//`,
      `/${path}`,
      path.toUpperCase(),
      path.replace(/[^/]*$/, (name) => name.toUpperCase()),
      path.replace(/\/(?=[^/]*$)/, "//"),
      ...(last > 0 ? [escape(1), escape(2), escape(last)] : []),
      `/x/..${path}`,
      `/x/%2e%2e${path}`,
      `/__void/..${path}`,
    ]
  }

  async function differences(paths: string[], methods = METHODS, look: (a: Answer) => unknown = seen) {
    const found: string[] = []
    const screenWrites: string[] = []
    let asked = 0
    for (const path of paths)
      for (const method of methods)
        for (const who of WHO)
          for (const extra of EXTRA) {
            const sent = { ...headers[who], ...extra }
            const [a, b] = [await ask(before, method, path, sent, withoutNewKeys()), await ask(now, method, path, sent, withoutNewKeys())]
            asked++
            if (!Bun.deepEquals(look(a), look(b))) found.push(`${who} ${method} ${path}: ${a.status} -> ${b.status}`)
            if (who === "person" && screenWrite(method, b.path)) {
              screenWrites.push(`${who} ${method} ${path}: 404 -> 403`)
              expect({ method, path, text: b.text }).toEqual({ method, path, text: NOT_FORM })
            }
          }
    return { found, asked, screenWrites }
  }

  // 画面の書き込みの決まりが足した違い。人が /api/、/webhook/、/__void/ の外へ送る GET と HEAD のほかは、どの route も無く 404 だった
  test("いまある口は、人が /api/、/webhook/、/__void/ の外へ送る GET と HEAD のほかが 404 から 403 になるだけで、ほかの組み合わせの応答は同じ", async () => {
    const { found, asked, screenWrites } = await differences([...new Set(EXISTING.flatMap(respell))])
    expect(found).toEqual(screenWrites)
    expect(screenWrites).toContain("person POST /: 404 -> 403")
    expect(screenWrites).toContain("person DELETE /item: 404 -> 403")
    expect(screenWrites.filter((line) => / \/(?:webhook\/github|__void\/ping|__void\/migrate\/app)(?:\?|\/|:)/.test(line))).toEqual([])
    expect(screenWrites.length).toBeGreaterThan(500)
    expect(asked).toBeGreaterThan(10_000)
  }, MANY)
  test("Access の値が無い Worker と、手元で確認を飛ばしたときも、変わるのは人が /api/、/webhook/、/__void/ の外へ送る GET と HEAD のほかだけ", async () => {
    let changed = 0
    for (const path of EXISTING.flatMap(respell))
      for (const method of METHODS)
        for (const [vars, origin] of [
          [{}, ORIGIN],
          [{ DEV_NO_AUTH: "1" }, ORIGIN],
          [{ DEV_NO_AUTH: "1" }, "http://127.0.0.1:5317"],
          [{ DEV_NO_AUTH: "1" }, "http://localhost:5317"],
          [{ DEV_NO_AUTH: "0" }, "http://localhost:5317"],
        ] as [Record<string, string>, string][]) {
          const send = (m: Middleware) => ask(m, method, path, { "sec-fetch-site": "cross-site" }, vars, origin)
          const [b, a] = [await send(now), await send(before)]
          if (vars.DEV_NO_AUTH === "1" && origin !== ORIGIN && screenWrite(method, b.path)) {
            expect({ method, path, ...seen(a) }).toMatchObject({ method, path, status: 404, passed: true })
            expect({ method, path, ...seen(b) }).toEqual({ method, path, status: 403, passed: false, route: null, text: NOT_FORM })
            changed++
          } else expect({ method, path, ...seen(b) }).toEqual({ method, path, ...seen(a) })
        }
    expect(changed).toBeGreaterThan(100)
  }, MANY)
  test("一覧に無い /api/ の path だけが変わる。読むトークンと、人の確かめの無い書き込みが 404 から 403 になる", async () => {
    const unlisted = ["/api/unknown", "/api/", "/api/items/1", "/api/%2569tems", "/api/items%zz", "/api/items%2F"]
    const { found } = await differences(unlisted, ["GET", "POST"], (a) => a.status)
    const changed = unlisted.flatMap((p) => [
      ...["GET", "POST"].flatMap((m) => EXTRA.map(() => `api ${m} ${p}: 404 -> 403`)),
      ...["content-type の無い要求", "text/plain"].map(() => `person POST ${p}: 404 -> 403`),
    ])
    expect(found.sort()).toEqual(changed.sort())
  })
  test("前に断っていた要求が通るのは、新しい一覧のトークンが新しい口を呼んだときだけ", async () => {
    const opened = new Set<string>()
    for (const path of [...EXISTING, "/api/hooks", "/api/hooks/h_1", "/api/executions", "/api/events", "/api/unknown"].flatMap(respell))
      for (const method of METHODS)
        for (const who of WHO) {
          const sent = { ...headers[who], ...JSON_BODY }
          if (!(await ask(before, method, path, sent)).passed && (await ask(now, method, path, sent)).passed) opened.add(`${who} ${new URL(ORIGIN + path).pathname.split("/")[1]}`)
        }
    expect([...opened].sort()).toEqual(["event api", "hook api"])
  }, MANY)
})

describe("/mcp（docs/design/phase-5-ai.md の9.2）", () => {
  const MCP_WHO: McpWho[] = ["oauth", "proposer", "token", "proposer-token", "nameless"]
  const ALL_WHO: Who[] = ["person", "api", "hook", "event", "unlisted", "nameless", "other-key", "broken", "none"]
  const withMcp = () => ({ ...env, CF_ACCESS_MCP_AUD: MCP_AUD, ACCESS_MCP_PROPOSERS: "owner@example.com,drafter.access" })
  const mcp = (who: McpWho, method: string, path: string, vars: Record<string, string> = withMcp()) => ask(now, method, path, { ...mcpHeaders[who], ...JSON_BODY }, vars)

  test("/mcp の aud の JWT は、email があっても無くても agent にし、proposers にある呼び手だけに提案の権限を付ける", async () => {
    const callers: [McpWho, string | null, "read" | "propose"][] = [
      ["oauth", "person@example.com", "read"],
      ["proposer", "owner@example.com", "propose"],
      ["token", "mcp.access", "read"],
      ["proposer-token", "drafter.access", "propose"],
      ["nameless", null, "read"],
    ]
    for (const [who, id, role] of callers)
      for (const method of ["POST", "GET", "DELETE"]) expect(await mcp(who, method, "/mcp")).toMatchObject({ route: `${method} /mcp`, caller: { kind: "agent", id, source: null, role } })
    expect((await mcp("proposer", "POST", "/mcp?x=1")).caller).toMatchObject({ kind: "agent", role: "propose" })
  })

  test("/mcp は、画面と API の aud の JWT を受けない", async () => {
    for (const who of ALL_WHO)
      for (const method of METHODS) {
        const { passed, status } = await ask(now, method, "/mcp", { ...headers[who], ...JSON_BODY }, withMcp())
        expect({ who, method, passed, status }).toEqual({ who, method, passed: false, status: 403 })
      }
  })

  test("/mcp の JWT は、/mcp の外のどの口にも、どの書き方でも届かない", async () => {
    const paths = [
      ...new Set(ROUTES.map(([, route]) => route.replace(":id", "h_1"))),
      ...["/mcp/", "/mcp//", "//mcp", "/MCP", "/Mcp", "/%6dcp", "/%6Dcp", "/mcp%2f", "/mcp%00", "/mcp/x", "/x/%2e%2e/mcp", "/api/mcp", "/mcp/../api/hooks", "/mcp/%2e%2e/api/hooks"],
      ...["/__void/ping", "/__void/../mcp", "/api/hooks?x=/mcp", "/webhook/github", "/nothing"],
    ]
    let reached = 0
    for (const path of paths)
      for (const method of METHODS)
        for (const who of MCP_WHO)
          for (const vars of [withMcp(), env]) {
            // GitHub の webhook は Access の外で、署名で確かめる
            if (path === "/webhook/github" && method === "POST") continue
            const answer = await ask(now, method, path, { ...mcpHeaders[who], ...JSON_BODY }, vars)
            const atMcp = vars !== env && new URL(ORIGIN + path).pathname === "/mcp"
            if (answer.passed) {
              reached++
              expect({ path, method, who, atMcp, kind: answer.caller?.kind, route: answer.route ?? `${method} /mcp` }).toEqual({ path, method, who, atMcp: true, kind: "agent", route: `${method === "HEAD" ? "GET" : method} /mcp` })
            } else expect({ path, method, who, status: answer.status }).toEqual({ path, method, who, status: 403 })
          }
    expect(reached).toBeGreaterThan(0)
  })

  test("access.mcp が無ければ、/mcp は人と手元の開発サーバーには route の無い path の GET と同じ 404 を返し、ほかの呼び手は route の無い path と同じに判定する", async () => {
    const gate = ({ passed, status, caller }: Answer) => ({ passed, caller, status: passed ? "passed" : status })
    const LOCAL = "http://127.0.0.1:5317"
    for (const method of METHODS)
      for (const who of ALL_WHO)
        for (const [vars, origin] of [
          [env, ORIGIN],
          [{ ...env, DEV_NO_AUTH: "1" }, ORIGIN],
          [{ ...env, DEV_NO_AUTH: "1" }, LOCAL],
        ] as [Record<string, string>, string][]) {
          const sent = { ...headers[who], ...JSON_BODY }
          const answer = await ask(now, method, "/mcp", sent, vars, origin)
          if (who === "person" || origin === LOCAL) {
            const missing = await ask(now, reads(method) ? method : "GET", "/nothing", sent, vars, origin)
            expect({ method, who, origin, ...seen(answer) }).toEqual({ method, who, origin, status: 404, text: missing.text, passed: false, route: null })
          } else expect({ method, who, origin, ...gate(answer) }).toEqual({ method, who, origin, ...gate(await ask(now, method, "/nothing", sent, vars, origin)) })
        }
    for (const who of MCP_WHO) expect({ who, ...gate(await mcp(who, "POST", "/mcp", env)) }).toEqual({ who, ...gate(await mcp(who, "POST", "/nothing", env)) })
  })

  test("access.mcp を足しても、/mcp の外の口の応答は変わらない", async () => {
    const paths = ["/", "/item", "/stats", "/api/items", "/api/links", "/api/hooks", "/api/hooks/h_1", "/api/events", "/api/interventions/h_1:12:approval/respond", "/__void/ping", "/nothing", "/mcp/", "/%6dcp"]
    for (const path of paths)
      for (const method of METHODS)
        for (const who of ALL_WHO) {
          const sent = { ...headers[who], ...JSON_BODY }
          expect({ path, method, who, ...seen(await ask(now, method, path, sent, withMcp())) }).toEqual({ path, method, who, ...seen(await ask(now, method, path, sent, env)) })
        }
  })

  test("手元で確認を飛ばしたとき、/mcp だけを提案の権限を持つ agent にする", async () => {
    const local = (path: string, vars: Record<string, string>) => ask(now, "POST", path, JSON_BODY, { DEV_NO_AUTH: "1", ...vars }, "http://127.0.0.1:5317")
    expect((await local("/mcp", { CF_ACCESS_MCP_AUD: MCP_AUD })).caller).toEqual({ kind: "agent", id: null, source: null, role: "propose" })
    expect((await local("/api/hooks", { CF_ACCESS_MCP_AUD: MCP_AUD })).caller).toEqual({ kind: "person", id: null, source: "manual" })
    const missing = await ask(now, "GET", "/nothing", {}, { DEV_NO_AUTH: "1" }, "http://127.0.0.1:5317")
    expect(seen(await local("/mcp", {}))).toEqual({ status: 404, text: missing.text, passed: false, route: null })
    expect((await ask(now, "POST", "/mcp", JSON_BODY, { DEV_NO_AUTH: "1", CF_ACCESS_MCP_AUD: MCP_AUD })).status).toBe(403)
  })

  test("/mcp への JSON の POST は、人の書き込みの決まり（phase-6 の6.2）より先に、/mcp の決まりで判定する", async () => {
    const sent = (who: McpWho | Who, aud: "mcp" | "root") => ({ ...(aud === "mcp" ? mcpHeaders[who as McpWho] : headers[who as Who]), ...JSON_BODY, "sec-fetch-site": "cross-site", origin: "https://evil.example.com" })
    expect(await ask(now, "POST", "/mcp", sent("oauth", "mcp"), withMcp())).toMatchObject({ passed: true, caller: { kind: "agent", id: "person@example.com", role: "read" } })
    expect(await ask(now, "POST", "/mcp", sent("person", "root"), withMcp())).toMatchObject({ passed: false, status: 403, text: "forbidden: invalid access token" })
    const local = await ask(now, "POST", "/mcp", { ...JSON_BODY, "sec-fetch-site": "cross-site" }, { DEV_NO_AUTH: "1", CF_ACCESS_MCP_AUD: MCP_AUD }, "http://127.0.0.1:5317")
    expect(local).toMatchObject({ passed: true, caller: { kind: "agent", id: null, role: "propose" } })
  })

  test("authorizeAgent は、届いた path と router の path の両方が /mcp のときだけ通す", () => {
    const request = (pathname: string, path: string) => ({ method: "POST", pathname, path, contentType: "application/json", fetchSite: undefined }) as AccessRequest
    expect(authorizeAgent(request("/mcp", "/mcp"), { email: "a@example.com" }, {}).ok).toBe(true)
    for (const [pathname, path] of [
      ["/%6dcp", "/mcp"],
      ["/mcp", "/api/hooks"],
      ["/mcp/", "/mcp"],
      ["/api/hooks", "/api/hooks"],
    ])
      expect(authorizeAgent(request(pathname, path), { email: "a@example.com" }, {})).toEqual({ ok: false, reason: "forbidden: an MCP token is limited to /mcp" })
  })
})

describe("Source の Webhook の受け口", () => {
  const SOURCES = JSON.stringify([
    { id: "slack", kind: "slack", credential: "default", workspace: "example", channels: ["C0123456789"], includeBots: false, retentionDays: 90, expose: [] },
    { id: "slack-ops", kind: "slack", credential: "default", workspace: "example", channels: ["C0123456789"], includeBots: false, retentionDays: 90, expose: [] },
    { id: "gmail", kind: "gmail", credential: "default", labels: ["INBOX"], everyMinutes: 5, retentionDays: 90, expose: [] },
  ])
  const send = (method: string, path: string, vars: Record<string, string> = { ...env, SOURCES }) => ask(now, method, path, JSON_BODY, vars)

  test("sources にある Webhook の種類の実体への POST だけを、トークン無しで通す", async () => {
    for (const path of ["/webhook/slack", "/webhook/slack-ops", "/webhook/slack?x=1"]) expect({ path, ...seen(await send("POST", path)) }).toMatchObject({ path, status: 200, passed: true, route: "POST /webhook/:source" })
    for (const method of METHODS.filter((m) => m !== "POST")) expect({ method, ...seen(await send(method, "/webhook/slack")) }).toMatchObject({ method, status: 403, passed: false })
  })

  test("Polling の種類、sources に無い id、書き方を変えた path は、Access の確かめを通る", async () => {
    const paths = ["/webhook/gmail", "/webhook/nothing", "/webhook/sl%61ck", "/webhook/%73lack", "/webhook/SLACK", "/webhook/slack/", "/webhook//slack", "//webhook/slack", "/webhook/slack/x", "/webhooks/slack", "/webhook/slack%00", "/webhook/slack;"]
    for (const path of paths) expect({ path, ...seen(await send("POST", path)) }).toMatchObject({ path, status: 403, passed: false })
  })

  test("sources を書かない導入先では、どの /webhook/<id> も前と同じく Access の確かめを通る", async () => {
    for (const vars of [env, { ...env, SOURCES: "" }, { ...env, SOURCES: "[]" }])
      for (const path of ["/webhook/slack", "/webhook/gmail"]) expect({ path, ...seen(await send("POST", path, vars)) }).toMatchObject({ path, status: 403, passed: false })
  })

  test("sourceWebhookId は、POST と、届いたままの path の id の形だけを見る", () => {
    expect(sourceWebhookId("POST", "/webhook/slack-ops")).toBe("slack-ops")
    for (const [method, path] of [["GET", "/webhook/slack"], ["post", "/webhook/slack"], ["POST", "/webhook/s"], ["POST", "/webhook/1slack"], ["POST", `/webhook/${"a".repeat(33)}`], ["POST", "/webhook/sl%61ck"], ["POST", "/webhook/slack/"]])
      expect({ method, path, id: sourceWebhookId(method, path) }).toEqual({ method, path, id: null })
  })
})
