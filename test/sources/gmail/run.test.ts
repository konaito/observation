import type { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { runPollers, type Poller } from "../../../src/core/poll"
import { fingerprint, readCredential } from "../../../src/sources/credentials"
import { gmailPoller } from "../../../src/sources/gmail/adapter"
import { googleAccessToken, GOOGLE_SECRET } from "../../../src/sources/google/oauth"
import { meetingPoller } from "../../../src/sources/meeting/adapter"
import { migratedExecutor } from "../../helpers/sqlite"
import { DAY, FakeGmail, HOUR, MINUTE, T0 } from "./fake"

const base = { credential: "default", retentionDays: 90, expose: [] }
const gmailSource = { ...base, id: "gmail", kind: "gmail" as const, everyMinutes: 5, labels: ["INBOX"] }
const meetingSource = { ...base, id: "meeting", kind: "meeting" as const, everyMinutes: 10, senders: ["notes@example.com"] }
const secretOf = (refreshToken: string) => JSON.stringify({ default: { clientId: "client.apps.example.com", clientSecret: "example-client-secret", refreshToken } })

async function pollers(secret: string): Promise<Poller[]> {
  const credential = readCredential({ SOURCE_GOOGLE: secret }, GOOGLE_SECRET, "default")
  const deps = { accessToken: googleAccessToken(credential), resourceIdFromUrl: () => null }
  const value = credential.ok ? credential.value : null
  return [
    { ...gmailPoller(gmailSource, deps), fingerprint: await fingerprint(gmailSource, value) },
    { ...meetingPoller(meetingSource, deps), fingerprint: await fingerprint(meetingSource, value) },
  ]
}

const rows = (db: Database, sql: string) => db.query(sql).all() as Record<string, unknown>[]
const keys = (db: Database) => rows(db, "SELECT source || ' ' || dedup_key AS k FROM observation_events ORDER BY id").map((r) => r.k as string)
const jobs = (db: Database) => rows(db, "SELECT name, position, failures, last_error, stopped_reason FROM jobs ORDER BY name")

test("runPollers を通して、初めて、受信、返信、404 の取り直し、失効、入れ直しを続けて流す", async () => {
  const { db, exec } = migratedExecutor()
  const gmail = new FakeGmail()
  let revoked = false
  gmail.before = (url) => (revoked && url.pathname === "/token" ? Response.json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, { status: 400 }) : undefined)
  let secret = secretOf("1//first-refresh-token")
  let now = T0
  const ticks = async (minutes: number) => {
    for (const end = now + minutes * MINUTE; now < end; now += MINUTE) {
      gmail.now = now
      await runPollers(exec, await pollers(secret), now, gmail.fetch)
    }
  }

  gmail.deliver({ at: T0 - HOUR, from: "notes@example.com" })
  await ticks(11)
  expect([keys(db), rows(db, "SELECT * FROM resources")]).toEqual([[], []])
  expect(jobs(db)).toMatchObject([{ name: "poll:gmail", failures: 0, last_error: null }, { name: "poll:meeting", failures: 0, last_error: null }])

  const received = gmail.deliver({ at: now, thread: "18c0aaaa", from: "notes@example.com", part: { mimeType: "text/plain", body: { data: "5pys5paH" } } })
  await ticks(15)
  const first = [`gmail ${received.id}:received`, `meeting ${received.id}`]
  expect(keys(db).sort()).toEqual(first)

  const reply = gmail.deliver({ at: now, thread: "18c0aaaa", labels: ["SENT"], from: "owner@example.com" })
  gmail.deliver({ at: now, labels: ["SENT"], from: "owner@example.com" })
  await ticks(10)
  const second = [...first, `gmail ${reply.id}:sent`]
  expect(keys(db).sort()).toEqual([...second].sort())
  expect(rows(db, "SELECT state FROM resources WHERE id = 'gmail:18c0aaaa'")).toEqual([{ state: "sent" }])

  const missed = Array.from({ length: 25 }, (_, i) => gmail.deliver({ at: now + i }))
  const old = JSON.parse(jobs(db)[0].position as string).historyId
  gmail.historyId += 100
  gmail.oldest = gmail.historyId
  await ticks(20)
  const third = [...second, `gmail reset:${old}`, ...missed.map((m) => `gmail ${m.id}:received`)]
  expect(keys(db).sort()).toEqual([...third].sort())

  revoked = true
  await ticks(20)
  expect(jobs(db)).toMatchObject(["poll:gmail", "poll:meeting"].map((name) => ({ name, stopped_reason: "auth", last_error: expect.stringContaining("invalid_grant") })))
  expect(rows(db, "SELECT type, json_extract(after, '$.reason') AS reason FROM observation_events WHERE source = 'source'")).toEqual([{ type: "source.stopped", reason: "auth" }, { type: "source.stopped", reason: "auth" }])
  const stopped = gmail.calls.length
  const during = gmail.deliver({ at: now, from: "notes@example.com" })
  now += 3 * DAY
  await ticks(10)
  expect(gmail.calls.length).toBe(stopped)

  revoked = false
  secret = secretOf("1//second-refresh-token")
  await ticks(10)
  expect(keys(db).filter((k) => !k.startsWith("source ")).sort()).toEqual([...third, `gmail ${during.id}:received`, `meeting ${during.id}`].sort())
  expect(jobs(db)).toMatchObject([{ failures: 0, last_error: null, stopped_reason: null }, { failures: 0, last_error: null, stopped_reason: null }])

  const everything = JSON.stringify(["jobs", "observation_events", "resources"].map((table) => rows(db, `SELECT * FROM ${table}`)))
  for (const value of ["refresh-token", "example-client-secret", "ya29."]) expect(everything).not.toContain(value)
  for (const address of ["notes@", "owner@"]) expect(JSON.stringify(jobs(db))).not.toContain(address)
})

test("cost を超えたときは、Core の文が last_error に残る", async () => {
  const { db, exec } = migratedExecutor()
  const [gmail] = await pollers(secretOf("1//refresh-token"))
  await runPollers(exec, [{ ...gmail, cost: { queries: 1, requests: 1 } }], T0, new FakeGmail().fetch)
  expect(jobs(db)).toMatchObject([{ failures: 1, last_error: "gmail が cost.requests の 1 回を超えた" }])
})
