import { afterEach, expect, spyOn, test } from "bun:test"
import { Hono, type Handler } from "hono"
import * as executionPage from "../routes/(screen)/executions/[id]"
import * as executionsPage from "../routes/(screen)/executions/index"
import * as hookPage from "../routes/(screen)/hooks/[id]"
import * as hooksPage from "../routes/(screen)/hooks/index"
import * as overviewPage from "../routes/(screen)/overview"
import * as settingsPage from "../routes/(screen)/settings"
import * as executionApi from "../routes/api/executions/[id]"
import * as executionsApi from "../routes/api/executions/index"
import * as hookApi from "../routes/api/hooks/[id]"
import * as hookTestApi from "../routes/api/hooks/[id]/test"
import * as hooksApi from "../routes/api/hooks/index"
import { tick } from "../src/server/tick"
import { migratedDatabase, sqliteD1 } from "./helpers/sqlite"
import { PERSON, screenApp } from "./screen/helpers"

const ROOM = "998877665544332211"
const TOKEN = "tok_PATH-S3CRET_0123456789"
const ORIGIN = "https://notify.example.com"
const PATH = "/api/webhooks/{{secret.room}}/{{secret.token}}?wait=true"
const MARKED = `${ORIGIN}${PATH}`
const ENV = { HOOK_TARGETS: JSON.stringify({ notify: { origin: ORIGIN } }), HOOK_SECRETS: JSON.stringify({ notify: { room: ROOM, token: TOKEN } }) }

const spies: { mockRestore: () => void }[] = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

const pages = {
  "/hooks": hooksPage,
  "/hooks/:id": hookPage,
  "/executions": executionsPage,
  "/executions/:id": executionPage,
  "/overview": overviewPage,
  "/settings": settingsPage,
}
const apis = { "/api/hooks": hooksApi, "/api/hooks/:id": hookApi, "/api/hooks/:id/test": hookTestApi, "/api/executions": executionsApi, "/api/executions/:id": executionApi }

test.each([
  ["届いて、相手が URL を返す", "sent", (url: string) => new Response(JSON.stringify({ received: url }), { status: 200 })],
  ["相手が URL を入れて断る", "failed", (url: string) => new Response(`Cannot POST ${url}`, { status: 404 })],
  [
    "例外の文に URL が入る",
    "pending",
    (url: string): Response => {
      throw new TypeError(`Unable to connect to ${url}`)
    },
  ],
] as [string, string, (url: string) => Response][])("path の秘密の値は宛先にだけ届く。D1 の全部の表、API、画面、ログには出ない: %s", async (_, status, respond) => {
  const db = migratedDatabase()
  const { binding } = sqliteD1(db)
  const sent: string[] = []
  const logs: string[] = []
  const record = (...parts: unknown[]) => void logs.push(parts.map(String).join(" "))
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation((async (input: string) => (sent.push(input), respond(input))) as unknown as typeof fetch),
    ...(["log", "info", "warn", "error", "debug"] as const).map((name) => spyOn(console, name).mockImplementation(record)),
  )

  const app = new Hono()
  app.use(async (c, next) => {
    c.set("caller" as never, PERSON as never)
    await next()
  })
  for (const [path, handlers] of Object.entries(apis)) for (const [method, handler] of Object.entries(handlers)) app.on(method, path, handler as unknown as Handler)
  const shown: string[] = []
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await app.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body) }, { DB: binding, ...ENV })
    const text = await response.text()
    shown.push(text)
    return { status: response.status, body: JSON.parse(text) }
  }

  const definition = { name: "example", trigger: { event: "test.thing.updated" }, conditions: [], action: { type: "http", target: "notify", method: "POST", path: PATH, body: { content: "{{event.after.title}}" } } }
  const made = await call("POST", "/api/hooks", { definition, enabled: true })
  expect(made).toMatchObject({ status: 201, body: { hook: { definition } } })
  const hook: string = made.body.hook.id
  db.prepare("INSERT INTO observation_events (source, type, dedup_key, occurred_at, received_at, after) VALUES ('manual', 'test.thing.updated', 'd1', ?1, ?1, '{\"title\":\"題\"}')").run(Date.now())
  await tick({ DB: binding, ...ENV }, Date.now())
  expect(sent).toEqual([`${ORIGIN}/api/webhooks/${ROOM}/${TOKEN}?wait=true`])

  const [execution] = (await call("GET", `/api/executions?hook=${hook}`)).body.executions
  const read = (await call("GET", `/api/executions/${encodeURIComponent(execution.id)}`)).body.execution
  expect(read).toMatchObject({ status, request: { path: PATH } })
  expect(`${read.error} ${read.responseExcerpt}`).toContain(MARKED)
  expect((await call("GET", "/api/hooks")).body.hooks).toMatchObject([{ definition: { action: { path: PATH } } }])
  await call("GET", `/api/hooks/${hook}`)
  expect((await call("POST", `/api/hooks/${hook}/test`, {})).body.results).toMatchObject([{ request: { path: PATH } }])

  const screens = screenApp(pages as never, { env: ENV, db })
  for (const path of ["/hooks", `/hooks/${hook}`, "/executions", `/executions/${encodeURIComponent(execution.id)}`, "/overview", "/settings"]) {
    const response = await screens.get(path)
    expect([path, response.status]).toEqual([path, 200])
    shown.push(await response.text())
  }
  expect(shown.at(-3)).toContain(PATH)

  const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(({ name }) => name)
  expect(tables.length).toBeGreaterThan(5)
  const everything = [...tables.map((name) => JSON.stringify(db.query(`SELECT * FROM "${name}"`).all())), ...shown, ...logs].join("\n")
  expect([ROOM, TOKEN, TOKEN.slice(0, 10), TOKEN.slice(-10)].filter((value) => everything.includes(value))).toEqual([])
})
