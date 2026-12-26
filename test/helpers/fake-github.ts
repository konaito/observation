// scripts/yonabe-label.ts の --list を、GitHub につながずに動かす preload。知らない URL は投げる
import { appendFileSync } from "node:fs"

const log = process.env.FAKE_GITHUB_LOG
const existing = process.env.FAKE_GITHUB_LABEL
if (!log || !existing) throw new Error("FAKE_GITHUB_LOG と FAKE_GITHUB_LABEL が要る")

const REPO = { full_name: "example/app", private: false, archived: false, has_issues: true, pushed_at: "2026-12-01T00:00:00Z", open_issues_count: 3 }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input)
  appendFileSync(log, `${init?.method ?? "GET"} ${url}\n`)
  if (url === "https://api.github.com/app/installations?per_page=100") return json([{ id: 1, account: { login: "example", type: "User" } }])
  if (url === "https://api.github.com/app/installations/1/access_tokens") return json({ token: "fake-token" }, 201)
  if (url === "https://api.github.com/installation/repositories?per_page=100") return json({ repositories: [REPO] })
  if (url === `https://api.github.com/repos/example/app/labels/${encodeURIComponent(existing)}`) return json({ name: existing })
  if (url.startsWith("https://api.github.com/repos/example/app/labels/")) return json({ message: "Not Found" }, 404)
  throw new Error(`偽の GitHub が知らない URL: ${url}`)
}) as typeof fetch
