import { expect, test } from "bun:test"
import { parseSettings, voidConfig } from "../../lib/settings"
import { sourceBoundaries } from "../../src/sources/boundaries"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { SCHEDULE_SOURCE } from "../../src/core/hooks/schedule"
import { authorizePerson, authorizeToken } from "../../src/server/access"
import { KINDS } from "../../src/sources/kinds"
import { pushAdapter } from "../../src/sources/push/adapter"
import { pollers, readers } from "../../src/sources/registry"
import { exposeScope } from "../../src/core/boundary"
import type { Json } from "../../src/core/types"
import opened from "../fixtures/issues-opened.json"
import closed from "../fixtures/issues-closed.json"
import transferred from "../fixtures/issues-transferred.json"
import example from "../../observation.config.example.json"

const vars = (settings: unknown) => voidConfig(parseSettings(settings)).worker?.vars as Record<string, string>
const BEFORE = ["github", "schedule", "hook", "source", "watch", "manual", "execution", "intervention", "judgment"]

test("sources の実体ごとに、種類の決まりと、設定の expose を合わせる", () => {
  const made = sourceBoundaries(vars(example))
  expect(Object.keys(made).sort()).toEqual([...BEFORE, "ci", ...example.sources.map((s) => s.id)].sort())
  for (const { id, kind, expose } of example.sources) expect(made[id]).toEqual({ rules: KINDS[kind as keyof typeof KINDS].rules, expose: expose ?? [] })
  expect(made.meeting.expose).toEqual(["event.payload.text"])
})

test("同じ種類の2つの実体は、別の expose を持てる", () => {
  const gmail = { kind: "gmail", credential: "default", labels: ["INBOX"] }
  const made = sourceBoundaries(vars({ name: "observation", allowedAccounts: ["example"], sources: [{ ...gmail, id: "gmail" }, { ...gmail, id: "gmail-work", expose: ["resource.title"] }] }))
  expect([made.gmail.expose, made["gmail-work"].expose]).toEqual([[], ["resource.title"]])
})

test("前からある source は全部を出し、外の人が書ける値に未信頼の印を付ける", () => {
  const made = sourceBoundaries({ ACCESS_EVENT_CLIENTS: "a.access=ci, b.access=deploy" })
  expect(Object.keys(made).sort()).toEqual([...BEFORE, "ci", "deploy"].sort())
  for (const { rules, expose } of Object.values(made)) {
    expect(rules[0]).toMatchObject({ path: "**", exposed: true })
    expect(rules.filter((r) => !r.exposed)).toEqual([])
    expect(expose).toEqual([])
  }
  for (const source of ["watch", "manual", "ci", "deploy"]) expect(made[source].rules).toEqual([{ path: "**", exposed: true, untrusted: true }])
  for (const source of ["schedule", "hook", "source", "judgment"]) expect(made[source].rules).toEqual([{ path: "**", exposed: true, untrusted: false }])
  const untrustedIn = (source: string) => made[source].rules.filter((r) => r.untrusted).map((r) => r.path)
  expect(untrustedIn("github")).toEqual(["event.payload", "event.before.title", "event.after.title", "resource.title", "resource.detail.labels"])
  expect(untrustedIn("execution")).toEqual(["event.payload", "event.after.error", "event.after.url", "event.after.artifactUrls.**"])
  expect(untrustedIn("intervention")).toEqual(["event.after.question", "event.after.url", "event.after.artifactUrls.**"])
})

test("vars の無い Worker でも、前からある source の決まりはできる", () => {
  expect(Object.keys(sourceBoundaries({})).sort()).toEqual([...BEFORE].sort())
  expect(sourceBoundaries({ SOURCES: "[]", ACCESS_EVENT_CLIENTS: "" })).toEqual(sourceBoundaries({}))
})

const core = join(import.meta.dir, "../../src/core")
const coreFiles = (readdirSync(core, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts")).map((f) => readFileSync(join(core, f), "utf8"))

test("Event を書く今の source に、決まりの漏れが無い。漏れた source の値は Hook の要求から消える", async () => {
  const env = vars(example)
  const made = sourceBoundaries(env)
  const request = { method: "POST", path: "/api/events", pathname: "/api/events", contentType: "application/json", fetchSite: undefined, origin: undefined, ownOrigin: "https://observation.example.com" }
  const callers = [authorizePerson(request, "owner@example.com"), ...example.access.eventClients.map((c) => authorizeToken(request, c.clientId, env))]
  const pushed = callers.map((v) => (v.ok && v.caller.source !== null ? pushAdapter(v.caller.source).id : ""))
  // Core が SQL の中で書く source は、INSERT INTO observation_events の次の SELECT の最初の値
  const writtenInSql = coreFiles.flatMap((text) => [...text.matchAll(/INSERT (?:OR IGNORE )?INTO observation_events[^)]*\)[\s"+`]*SELECT '([a-z-]+)'/g)].map((m) => m[1]))
  const deps = { targets: { notify: { origin: "https://notify.example.com" } }, secrets: {}, fetch: async () => new Response() }
  const polled = (await pollers({ WATCHES: env.WATCHES }, deps)).map((p) => p.adapter.id)

  expect(pushed).toEqual(["manual", "ci"])
  expect([...new Set(writtenInSql)].sort()).toEqual(["execution", "hook", "intervention", "source"])
  expect(polled.length).toBeGreaterThan(0)
  const sources = [...Object.keys(readers), SCHEDULE_SOURCE, ...writtenInSql, ...polled, ...pushed]
  expect(sources.filter((source) => !Object.hasOwn(made, source))).toEqual([])
})

const githubScope = (payload: Json) => ({
  event: { id: 1, type: "github.issue.created", source: "github", deduplicationKey: "d", resourceId: "github:example/app#1", actor: "someone", occurredAt: "O", receivedAt: "R", before: { title: "前の題" }, after: { title: "題", state: "open" }, payload },
  resource: { id: "github:example/app#1", source: "github", type: "issue", externalId: "example/app#1", title: "題", url: "https://github.com/example/app/issues/1", state: "open", data: { repo: "example/app", number: 1, author: "someone" }, createdAt: null, updatedAt: "U", detail: { labels: ["bug"], assignees: [] } },
  hook: { id: "h_1", name: "example" },
  execution: { id: "h_1:1" },
})

/** 下に信頼できる例外の無い、値ごとの path */
const leaves = (value: Json, path: string): string[] => (value !== null && typeof value === "object" && Object.keys(value).length > 0 ? Object.entries(value).flatMap(([k, v]) => leaves(v, `${path}.${k}`)) : [path])

test("GitHub の payload は、値を1つも消さず、外の人が決められない値のほかの全部に未信頼の印を付ける", () => {
  const extra = {
    action: "opened",
    number: 2,
    issue: { id: 8, number: 1, title: "題" },
    repository: { id: 9, full_name: "example/app", description: "外" },
    pull_request: { id: 1, number: 2, title: "題", body: null, head: { ref: "外の人の付けた名前", label: "x:外" }, user: { login: "a" } },
    comment: { id: 3, body: "本文" },
    review: { id: 4, body: "本文", state: "approved" },
    thread: { comments: [{ id: 5, body: "本文" }] },
    sender: { id: 6, login: "someone", bio: "外" },
    installation: { id: 7 },
    added_later: "GitHub が足した項目",
    "issue.number": "外",
  }
  const trusted = new Set<string>()
  for (const payload of [opened, closed, transferred, extra] as unknown as Json[]) {
    const scope = githubScope(payload)
    const { scope: shown, untrusted } = exposeScope(scope, sourceBoundaries({}))
    expect(JSON.stringify(shown)).toBe(JSON.stringify(scope))
    expect(untrusted.filter((p) => !p.startsWith("event.payload.")).sort()).toEqual(["event.after.title", "event.before.title", "resource.detail.labels", "resource.title"])
    for (const path of leaves(payload, "event.payload")) if (!untrusted.some((u) => path === u || path.startsWith(`${u}.`))) trusted.add(path.slice("event.payload.".length))
  }
  expect([...trusted].sort()).toEqual(
    ["action", "comment.id", "installation.id", "issue.id", "issue.number", "number", "pull_request.id", "pull_request.number", "repository.full_name", "repository.id", "review.id", "sender.id", "sender.login"],
  )
})
