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
import example from "../../observation.config.example.json"

const vars = (settings: unknown) => voidConfig(parseSettings(settings)).worker?.vars as Record<string, string>
const BEFORE = ["github", "schedule", "hook", "source", "watch", "manual", "execution", "intervention"]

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
  for (const source of ["schedule", "hook", "source"]) expect(made[source].rules).toEqual([{ path: "**", exposed: true, untrusted: false }])
  const untrustedIn = (source: string) => made[source].rules.filter((r) => r.untrusted).map((r) => r.path)
  expect(untrustedIn("github")).toEqual(["event.payload.*.title", "event.payload.*.body", "event.before.title", "event.after.title", "resource.title"])
  expect(untrustedIn("execution")).toEqual(["event.payload.**", "event.after.error", "event.after.url", "event.after.artifactUrls.**"])
  expect(untrustedIn("intervention")).toEqual(["event.after.question", "event.after.url", "event.after.artifactUrls.**"])
})

test("vars の無い Worker でも、前からある source の決まりはできる", () => {
  expect(Object.keys(sourceBoundaries({})).sort()).toEqual([...BEFORE].sort())
  expect(sourceBoundaries({ SOURCES: "[]", ACCESS_EVENT_CLIENTS: "" })).toEqual(sourceBoundaries({}))
})

const core = join(import.meta.dir, "../../src/core")
const coreFiles = (readdirSync(core, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts")).map((f) => readFileSync(join(core, f), "utf8"))

test("Event を書く今の source に、決まりの漏れが無い。漏れた source の値は Hook の要求から消える", () => {
  const env = vars(example)
  const made = sourceBoundaries(env)
  const request = { method: "POST", path: "/api/events", pathname: "/api/events", contentType: "application/json", fetchSite: undefined }
  const callers = [authorizePerson(request, "owner@example.com"), ...example.access.eventClients.map((c) => authorizeToken(request, c.clientId, env))]
  const pushed = callers.map((v) => (v.ok && v.caller.source !== null ? pushAdapter(v.caller.source).id : ""))
  // Core が SQL の中で書く source は、INSERT INTO observation_events の次の SELECT の最初の値
  const writtenInSql = coreFiles.flatMap((text) => [...text.matchAll(/INSERT (?:OR IGNORE )?INTO observation_events[^)]*\)[\s"+`]*SELECT '([a-z-]+)'/g)].map((m) => m[1]))
  const deps = { targets: { notify: { origin: "https://notify.example.com" } }, secrets: {}, fetch: async () => new Response() }
  const polled = pollers({ WATCHES: env.WATCHES }, deps).map((p) => p.adapter.id)

  expect(pushed).toEqual(["manual", "ci"])
  expect([...new Set(writtenInSql)].sort()).toEqual(["hook", "intervention", "source"])
  expect(polled.length).toBeGreaterThan(0)
  const sources = [...Object.keys(readers), SCHEDULE_SOURCE, ...writtenInSql, ...polled, ...pushed]
  expect(sources.filter((source) => !Object.hasOwn(made, source))).toEqual([])
})
