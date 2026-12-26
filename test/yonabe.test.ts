import { describe, expect, test } from "bun:test"
import { ATTEMPT_TIMEOUT_MS, MAX_ATTEMPTS, RETRY_DELAYS_MS, callYonabe, classify, configOf, decide, parseSenders, readRun, runInfoOf, yonabeBranchOf, type FetchLike } from "../src/server/yonabe"

const senders = parseSenders("example")
function labeled(over: { label?: string; sender?: string; state?: string; action?: string; pr?: boolean; repo?: string } = {}) {
  return {
    action: over.action ?? "labeled",
    label: { name: over.label ?? "yonabe" },
    repository: { full_name: over.repo ?? "example/sandbox", owner: { login: "example" } },
    sender: { login: over.sender ?? "example" },
    issue: { number: 7, title: "t", state: over.state ?? "open", labels: [{ name: "yonabe" }], ...(over.pr ? { pull_request: { url: "x" } } : {}) },
  }
}

describe("decide", () => {
  test("本人が open の issue に yonabe を付けたら頼む", () => {
    expect(decide("issues", labeled(), senders)).toEqual({ kind: "run", target: { repo: "example/sandbox", issue: 7, sender: "example" } })
  })
  test("ラベル名と sender は大文字小文字を問わない", () => {
    expect(decide("issues", labeled({ label: "Yonabe", sender: "Example" }), senders)?.kind).toBe("run")
  })
  test("他人が付けたラベルは頼まず、理由を残す", () => {
    const d = decide("issues", labeled({ sender: "someone" }), senders)
    expect(d?.kind).toBe("skip")
    expect(d && "reason" in d && d.reason).toContain("someone")
  })
  test("別のラベルは関係なし（issue に yonabe が既に付いていても）", () => {
    expect(decide("issues", labeled({ label: "bug" }), senders)).toBeNull()
  })
  test("ラベル名を渡すと、その名前のラベルで頼み、yonabe ラベルは関係なしになる", () => {
    expect(decide("issues", labeled({ label: "acme-bot" }), senders, "acme-bot")).toEqual({ kind: "run", target: { repo: "example/sandbox", issue: 7, sender: "example" } })
    expect(decide("issues", labeled({ label: "yonabe" }), senders, "acme-bot")).toBeNull()
  })
  test("渡したラベル名も、届いたラベル名も、大文字小文字を問わない", () => {
    expect(decide("issues", labeled({ label: "ACME-Bot" }), senders, "acme-bot")?.kind).toBe("run")
    expect(decide("issues", labeled({ label: "acme-bot" }), senders, "Acme-Bot")?.kind).toBe("run")
  })
  test("渡したラベル名でも、他人のラベルと閉じた issue は理由を残す", () => {
    expect(decide("issues", labeled({ label: "acme-bot", sender: "someone" }), senders, "acme-bot")?.kind).toBe("skip")
    expect(decide("issues", labeled({ label: "acme-bot", state: "closed" }), senders, "acme-bot")?.kind).toBe("skip")
  })
  test("閉じた issue は頼まない", () => {
    const d = decide("issues", labeled({ state: "closed" }), senders)
    expect(d?.kind).toBe("skip")
  })
  test("labeled 以外と issues 以外は関係なし", () => {
    expect(decide("issues", labeled({ action: "unlabeled" }), senders)).toBeNull()
    expect(decide("issues", labeled({ action: "opened" }), senders)).toBeNull()
    expect(decide("pull_request", labeled(), senders)).toBeNull()
  })
  test("PR は頼まない", () => {
    expect(decide("issues", labeled({ pr: true }), senders)?.kind).toBe("skip")
  })
  test("送る repo は届いたままの名前（example/new-name を保存名にしない）", () => {
    const d = decide("issues", labeled({ repo: "example/new-name" }), senders)
    expect(d?.target.repo).toBe("example/new-name")
  })
  test("YONABE_SENDERS が無ければ誰も頼めない、複数も書ける", () => {
    expect(parseSenders(undefined).size).toBe(0)
    expect(parseSenders("a, B").has("b")).toBe(true)
  })
})

describe("classify", () => {
  const run = { id: "r_abc", state: "queued", branch: "yonabe/issue-7-abc123", threadUrl: null }
  test("202 と 200 は受け付け", () => {
    expect(classify(202, JSON.stringify({ run }), null)).toMatchObject({ outcome: "accepted", retry: false, run: { id: "r_abc", branch: "yonabe/issue-7-abc123" } })
    expect(classify(200, JSON.stringify({ run }), null).outcome).toBe("accepted")
  })
  test("409 で動いている run が返れば active、run が無ければ rejected", () => {
    expect(classify(409, JSON.stringify({ error: "もう動いています", run }), null)).toMatchObject({ outcome: "active", retry: false, run: { id: "r_abc" } })
    expect(classify(409, JSON.stringify({ error: "#7 は閉じた issue です" }), null)).toMatchObject({ outcome: "rejected", retry: false, reason: "#7 は閉じた issue です" })
  })
  test("401、403、404、422 はやり直さず理由を残す", () => {
    for (const status of [400, 401, 403, 404, 422]) {
      const c = classify(status, JSON.stringify({ error: `e${status}` }), null)
      expect(c).toMatchObject({ outcome: "rejected", retry: false, reason: `e${status}` })
    }
  })
  test("429 はやり直さず上限として残す", () => {
    expect(classify(429, JSON.stringify({ error: "順番待ちが上限" }), null)).toMatchObject({ outcome: "limited", retry: false, reason: "順番待ちが上限" })
  })
  test("5xx は一時的な失敗としてやり直す", () => {
    expect(classify(503, JSON.stringify({ error: "止めている途中" }), null)).toMatchObject({ outcome: "failed", retry: true })
    expect(classify(500, "oops", null)).toMatchObject({ outcome: "failed", retry: true })
  })
  test("Access のログインへの 302 はやり直さない", () => {
    const c = classify(302, "", "https://example.cloudflareaccess.com/cdn-cgi/access/login/x")
    expect(c).toMatchObject({ outcome: "failed", retry: false })
    expect(c.reason).toContain("Access")
  })
  test("応答に code があれば理由の後に添える。長い文を切り詰めても code は残る", () => {
    expect(classify(409, JSON.stringify({ error: "#7 は閉じた issue です", code: "issue_closed" }), null).reason).toBe("#7 は閉じた issue です（issue_closed）")
    expect(classify(503, JSON.stringify({ error: "止めている途中", code: "container_stopping" }), null).reason).toBe("HTTP 503: 止めている途中（container_stopping）")
    expect(classify(422, JSON.stringify({ error: "x".repeat(2000), code: "github_token_missing" }), null).reason).toEndWith("…（github_token_missing）")
  })
  test("JSON でない長い本文は切り詰める", () => {
    const c = classify(403, "<html>" + "x".repeat(2000), null)
    expect(c.reason!.length).toBeLessThan(600)
  })
})

describe("callYonabe", () => {
  const cfg = { baseUrl: "https://y.example/", clientId: "cid", clientSecret: "csec", token: "yon_x" }
  const target = { repo: "example/sandbox", issue: 7, sender: "example" }
  function fake(statuses: (number | "throw")[]) {
    const calls: { url: string; init: RequestInit }[] = []
    const slept: number[] = []
    const f: FetchLike = async (url, init) => {
      calls.push({ url, init })
      const s = statuses[Math.min(calls.length - 1, statuses.length - 1)]
      if (s === "throw") throw new TypeError("fetch failed")
      const body = s === 202 || s === 200 ? { run: { id: "r_1", state: "queued", branch: "yonabe/issue-7-xxxxxx" } } : { error: `status ${s}` }
      return new Response(JSON.stringify(body), { status: s })
    }
    return { calls, slept, deps: { fetch: f, sleep: async (ms: number) => void slept.push(ms) } }
  }

  test("送る中身: 道、ヘッダ、Idempotency-Key、source", async () => {
    const t = fake([202])
    const r = await callYonabe(cfg, target, "delivery-1", t.deps)
    expect(r).toMatchObject({ outcome: "accepted", httpStatus: 202, attempts: 1, run: { id: "r_1" } })
    expect(t.calls[0].url).toBe("https://y.example/api/runs")
    const h = t.calls[0].init.headers as Record<string, string>
    expect(h["idempotency-key"]).toBe("delivery-1")
    expect(h["cf-access-client-id"]).toBe("cid")
    expect(h["cf-access-client-secret"]).toBe("csec")
    expect(h.authorization).toBe("Bearer yon_x")
    expect(h["accept-language"]).toBe("ja")
    expect(JSON.parse(String(t.calls[0].init.body))).toEqual({ repo: "example/sandbox", issue: 7, source: "observation" })
    expect(t.calls[0].init.redirect).toBe("manual")
    expect(t.calls[0].init.signal).toBeDefined()
  })

  for (const status of [401, 403, 404, 409, 422, 429]) {
    test(`${status} は1回で止める`, async () => {
      const t = fake([status])
      const r = await callYonabe(cfg, target, "d", t.deps)
      expect(t.calls.length).toBe(1)
      expect(r.attempts).toBe(1)
      expect(r.outcome).toBe(status === 429 ? "limited" : "rejected")
      expect(r.reason).toBe(`status ${status}`)
    })
  }

  test("5xx が続けば、間隔を伸ばして3回で止める（Yonabe の停止中）", async () => {
    const t = fake([503])
    const r = await callYonabe(cfg, target, "d", t.deps)
    expect(t.calls.length).toBe(MAX_ATTEMPTS)
    expect(t.slept).toEqual(RETRY_DELAYS_MS)
    expect(r).toMatchObject({ outcome: "failed", httpStatus: 503, attempts: 3 })
    expect(r.reason).toContain("3回")
  })

  test("つながらないときも3回で止め、同じ Idempotency-Key で送り直す", async () => {
    const t = fake(["throw"])
    const r = await callYonabe(cfg, target, "d-net", t.deps)
    expect(t.calls.length).toBe(3)
    expect(r).toMatchObject({ outcome: "failed", httpStatus: null, attempts: 3 })
    expect(t.calls.map((c) => (c.init.headers as Record<string, string>)["idempotency-key"])).toEqual(["d-net", "d-net", "d-net"])
  })

  test("5xx の後に受け付けられたらそこで止める", async () => {
    const t = fake([502, 202])
    const r = await callYonabe(cfg, target, "d", t.deps)
    expect(t.calls.length).toBe(2)
    expect(r).toMatchObject({ outcome: "accepted", attempts: 2 })
  })

  test("1回ごとに onAttempt を呼ぶ", async () => {
    const t = fake([500, 500, 500])
    const seen: number[] = []
    await callYonabe(cfg, target, "d", { ...t.deps, onAttempt: async (a) => void seen.push(a) })
    expect(seen).toEqual([1, 2, 3])
  })

  describe("応答に秘密の値があれば伏せて残す", () => {
    const secretCfg = { baseUrl: "https://y.example", clientId: "cid-0123.access", clientSecret: "csec-very-secret-value", token: "yon_secret_token_value" }
    const answer = (status: number, text: string, headers: Record<string, string> = {}) => ({ fetch: (async () => new Response(text, { status, headers })) as FetchLike, sleep: async () => {} })
    const leaks = (text: string | null) => [secretCfg.clientId, secretCfg.clientSecret, secretCfg.token].filter((v) => (text ?? "").includes(v))

    test("401 の本文が authorization の値を返しても、reason に値を残さない", async () => {
      const text = JSON.stringify({ error: `bad header: authorization=Bearer ${secretCfg.token} id=${secretCfg.clientId}`, code: "api_token_malformed" })
      const seen: (string | null)[] = []
      const r = await callYonabe(secretCfg, target, "d", { ...answer(401, text), onAttempt: async (_a, _o, reason) => void seen.push(reason) })
      expect(r.reason).toBe("bad header: authorization=Bearer *** id=***（api_token_malformed）")
      expect(seen).toEqual([r.reason])
    })
    test("JSON でない本文、409 の run つき、5xx、Access の転送先も伏せる", async () => {
      for (const [status, text, headers] of [
        [403, `<html>${secretCfg.clientSecret}</html>`, {}],
        [409, JSON.stringify({ error: `token ${secretCfg.token}`, run: { id: "r_1", state: "running" } }), {}],
        [500, JSON.stringify({ error: encodeURIComponent(secretCfg.clientSecret) }), {}],
        [302, "", { location: `https://example.cloudflareaccess.com/login?id=${secretCfg.clientId}` }],
      ] as const) {
        const r = await callYonabe(secretCfg, target, "d", answer(status, text, headers))
        expect(r.reason).toContain("***")
        expect(leaks(r.reason)).toEqual([])
      }
    })
    test("500文字の境目にかかる値も、前半を残さない", async () => {
      const text = JSON.stringify({ error: `${"x".repeat(495)}${secretCfg.clientSecret}` })
      const r = await callYonabe(secretCfg, target, "d", answer(422, text))
      expect(r.reason).not.toContain(secretCfg.clientSecret.slice(0, 5))
      expect(r.reason).toEndWith("***")
    })
    test("秘密の値が無い応答の reason は、伏せる前と1文字も変わらない", async () => {
      for (const [status, text] of [
        [401, JSON.stringify({ error: "API トークンの形が違います", code: "api_token_malformed" })],
        [422, JSON.stringify({ error: "y".repeat(2000), code: "github_token_missing" })],
        [403, "<html>" + "z".repeat(2000)],
        [409, JSON.stringify({ error: "もう動いています", run: { id: "r_1", state: "running" } })],
      ] as const) {
        const r = await callYonabe(secretCfg, target, "d", answer(status, text))
        expect(r.reason).toBe(classify(status, text, null).reason)
      }
    })
    test("受け付けた run は、秘密の値の一部に当たる文字があっても元の値で読む", async () => {
      const r = await callYonabe({ ...secretCfg, clientId: "run" }, target, "d", answer(202, JSON.stringify({ run: { id: "r_1", state: "queued" } })))
      expect(r).toMatchObject({ outcome: "accepted", run: { id: "r_1", state: "queued" } })
    })
    test("画面を開いたときに読み直す run の error も伏せる", async () => {
      const f: FetchLike = async () => new Response(JSON.stringify({ run: { id: "r_1", state: "failed", error: { kind: "failed", message: `token ${secretCfg.token}` } } }), { status: 200 })
      const run = await readRun(secretCfg, "r_1", f)
      expect(run?.error).toBe("failed: token ***")
    })
  })

  test("3回の時間切れと待ちの合計は waitUntil の30秒より短い", () => {
    expect(ATTEMPT_TIMEOUT_MS * MAX_ATTEMPTS + RETRY_DELAYS_MS.reduce((a, b) => a + b, 0)).toBeLessThan(30_000)
  })
})

describe("readRun", () => {
  test("GET でも日本語の文を頼む", async () => {
    const inits: RequestInit[] = []
    const f: FetchLike = async (_u, init) => {
      inits.push(init)
      return new Response(JSON.stringify({ run: { id: "r_1", state: "running" } }), { status: 200 })
    }
    await readRun({ baseUrl: "https://y.example", clientId: "cid", clientSecret: "csec", token: "yon_x" }, "r_1", f)
    expect((inits[0].headers as Record<string, string>)["accept-language"]).toBe("ja")
  })
})

describe("runInfoOf", () => {
  test("失敗した run の code を理由の後に添える。古い run の null は添えない", () => {
    expect(runInfoOf({ id: "r_1", error: { kind: "boot", message: "起動に失敗しました", code: "boot_failed" } })?.error).toBe("boot: 起動に失敗しました（boot_failed）")
    expect(runInfoOf({ id: "r_1", error: { kind: "boot", message: "起動に失敗しました", code: null } })?.error).toBe("boot: 起動に失敗しました")
  })
})

describe("yonabeBranchOf", () => {
  test("yonabe/ のブランチの PR だけ拾う", () => {
    expect(yonabeBranchOf("pull_request", { pull_request: { number: 9, html_url: "u", head: { ref: "yonabe/issue-7-abc123" } } })).toEqual({ branch: "yonabe/issue-7-abc123", number: 9, url: "u" })
    expect(yonabeBranchOf("pull_request", { pull_request: { number: 9, head: { ref: "feature/x" } } })).toBeNull()
    expect(yonabeBranchOf("issues", { pull_request: { number: 9, head: { ref: "yonabe/x" } } })).toBeNull()
  })
})

describe("configOf", () => {
  const full = { YONABE_URL: "https://y", YONABE_ACCESS_CLIENT_ID: "a", YONABE_ACCESS_CLIENT_SECRET: "b", YONABE_API_TOKEN: "yon_c" }
  test("4つそろえば使う", () => {
    expect(configOf(full)).toEqual({ baseUrl: "https://y", clientId: "a", clientSecret: "b", token: "yon_c" })
  })
  test("YONABE_MODEL があれば model を送り、無ければ送らない", async () => {
    const bodies: any[] = []
    const f: FetchLike = async (_u, init) => {
      bodies.push(JSON.parse(String(init.body)))
      return new Response(JSON.stringify({ run: { id: "r_1" } }), { status: 202 })
    }
    const deps = { fetch: f, sleep: async () => {} }
    const t = { repo: "o/r", issue: 1, sender: "example" }
    await callYonabe(configOf({ ...full, YONABE_MODEL: "claude-haiku-5-5" })!, t, "d1", deps)
    await callYonabe(configOf({ ...full, YONABE_MODEL: " " })!, t, "d2", deps)
    expect(bodies[0].model).toBe("claude-haiku-5-5")
    expect("model" in bodies[1]).toBe(false)
  })
  test("1つでも欠ければ null（未設定として記録し、呼ばない）", () => {
    for (const k of Object.keys(full)) expect(configOf({ ...full, [k]: undefined })).toBeNull()
  })
})
