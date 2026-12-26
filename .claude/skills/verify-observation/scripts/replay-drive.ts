import { mkdirSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { RENAMED_HTML, maskHtml, removeAdded, renameCounts, renameIn, renameReport, type Window } from "./replay-mask"
import { GETS, SECRET, TABLES, buildSteps, fixtureBase, type Step } from "./replay-seq"

const [oldBase, newBase, oldDir, newDir, out, startArg] = process.argv.slice(2)
if (!oldBase || !newBase || !oldDir || !newDir || !out || !startArg) {
  console.error("usage: bun replay-drive.ts <元の版の URL> <新しい版の URL> <元の版の dir> <新しい版の dir> <証拠の dir> <始めた時刻 ms>")
  process.exit(2)
}
const startMs = Number(startArg)
const sides = [
  { label: "old", base: oldBase, dir: oldDir },
  { label: "new", base: newBase, dir: newDir },
] as const
const configOf = (dir: string) => `${out}/${sides.find((side) => side.dir === dir)!.label}-observation.config.json`

const encoder = new TextEncoder()
async function hmac(secret: string, raw: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(raw)))].map((b) => b.toString(16).padStart(2, "0")).join("")
}

async function headersOf(s: Step): Promise<Record<string, string>> {
  const h: Record<string, string> = { "content-type": "application/json", "user-agent": "GitHub-Hookshot/observation-replay" }
  if (s.event !== undefined) h["x-github-event"] = s.event
  if (s.delivery !== undefined) h["x-github-delivery"] = s.delivery
  if (s.sign === "ok") h["x-hub-signature-256"] = `sha256=${await hmac(SECRET, s.body)}`
  if (s.sign === "bad") h["x-hub-signature-256"] = `sha256=${await hmac(`${SECRET}x`, s.body)}`
  if (s.sign === "no-prefix") h["x-hub-signature-256"] = await hmac(SECRET, s.body)
  return h
}

function bodyOf(s: Step): BodyInit {
  if (!s.chunked) return s.body
  const bytes = encoder.encode(s.body)
  return new ReadableStream({
    start(c) {
      for (let i = 0; i < bytes.length; i += 65_536) c.enqueue(bytes.slice(i, i + 65_536))
      c.close()
    },
  })
}

type Res = { status: number; type: string; body: string }

async function post(base: string, s: Step): Promise<Res> {
  const res = await fetch(`${base}/webhook/github`, { method: "POST", headers: await headersOf(s), body: bodyOf(s), duplex: "half", redirect: "manual" } as RequestInit)
  return { status: res.status, type: res.headers.get("content-type") ?? "", body: await res.text() }
}

async function execute(dir: string, sql: string): Promise<{ rows: Record<string, unknown>[] | undefined; text: string }> {
  const p = Bun.spawn(["bunx", "void", "db", "execute", "--json", sql], { cwd: dir, env: { ...process.env, OBSERVATION_CONFIG: configOf(dir) }, stdout: "pipe", stderr: "pipe" })
  const text = await new Response(p.stdout).text()
  await p.exited
  let rows: Record<string, unknown>[] | undefined
  try {
    rows = JSON.parse(text)?.[0]?.results
  } catch {}
  return { rows, text }
}

const REQUESTS = TABLES.find((t) => t.name === "action_requests")!
const requestsTables = new Map<string, string>()

// 元の版の D1 では、表は前の名前のまま。版ごとに、ある名前を1回だけ調べる
async function requestsTable(dir: string): Promise<string> {
  const known = requestsTables.get(dir)
  if (known) return known
  const { rows, text } = await execute(dir, `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('${REQUESTS.name}', '${REQUESTS.formerName}')`)
  if (rows?.length !== 1 || typeof rows[0].name !== "string") throw new Error(`${REQUESTS.name} の表が1つでない（${dir}）: ${text.slice(0, 200)}`)
  requestsTables.set(dir, rows[0].name)
  return rows[0].name
}

async function pendingAction(dir: string): Promise<number> {
  const table = await requestsTable(dir)
  const { rows, text } = await execute(dir, `SELECT count(*) AS n FROM ${table} WHERE outcome = 'pending'`)
  const n = rows?.[0]?.n
  if (typeof n !== "number") throw new Error(`${table} を読めない（${dir}）: ${text.slice(0, 200)}`)
  return n
}

async function waitAction(dir: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    if ((await pendingAction(dir)) === 0) return
    await Bun.sleep(500)
  }
  throw new Error(`${await requestsTable(dir)} の pending が30秒で消えない（${dir}）`)
}

const jstDay = (ms: number) => new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10)
const steps = buildSteps(fixtureBase(startMs))
const deliveries = steps.map((s) => s.delivery).filter((d): d is string => d !== undefined)

mkdirSync(`${out}/payloads`, { recursive: true })
const seqLines = steps.map((s, i) => {
  const bytes = Buffer.byteLength(s.body)
  const n = String(i + 1).padStart(2, "0")
  if (bytes <= 100_000) writeFileSync(`${out}/payloads/${n}-${s.name}.json`, s.body)
  const sha = createHash("sha256").update(s.body).digest("hex")
  return `${n} ${s.name} event=${s.event ?? "-"} delivery=${s.delivery ?? "-"} sign=${s.sign}${s.chunked ? " chunked" : ""} bytes=${bytes} sha256=${sha} expect=${s.expect.status}`
})
writeFileSync(`${out}/seq.txt`, seqLines.join("\n") + "\n")

const blocks: Record<string, string[]> = { old: [], new: [] }
const expectFailures: string[] = []
for (const [i, s] of steps.entries()) {
  const n = String(i + 1).padStart(2, "0")
  const [o, nw] = await Promise.all(sides.map((side) => post(side.base, s)))
  for (const [label, r] of [["old", o], ["new", nw]] as const) {
    blocks[label].push(`## ${n} ${s.name}\nstatus ${r.status}\ncontent-type ${r.type}\n${r.body}\n`)
  }
  if (o.status !== s.expect.status || (s.expect.body && !o.body.includes(s.expect.body))) {
    expectFailures.push(`${n} ${s.name}: 期待 ${s.expect.status} ${s.expect.body ?? ""}、元の版 ${o.status} ${o.body.slice(0, 200)}`)
  }
  if (s.waitAction) await Promise.all(sides.map((side) => waitAction(side.dir)))
}

const masks: Record<string, string[]> = { old: [], new: [] }
const getIndex: Record<string, string[]> = { old: [], new: [] }
const addedHtml: Record<string, { removed: number; lines: string[] }> = { old: { removed: 0, lines: [] }, new: { removed: 0, lines: [] } }
const renamedHtml = { old: renameCounts(RENAMED_HTML), new: renameCounts(RENAMED_HTML) }
for (const side of sides) mkdirSync(`${out}/${side.label}/get`, { recursive: true })
for (const [i, path] of GETS.entries()) {
  const n = String(i + 1).padStart(2, "0")
  const results = await Promise.all(
    sides.map(async (side) => {
      const res = await fetch(side.base + path, { redirect: "manual" })
      const type = res.headers.get("content-type") ?? ""
      let body = await res.text()
      if (type.startsWith("text/html")) {
        const w: Window = { sinceMs: startMs, untilMs: Date.now() }
        const added = removeAdded(body, path)
        addedHtml[side.label].removed += added.removed.length
        for (const line of [...added.removed.map((id) => `外した: ${id}`), ...added.refused.map((why) => `外さなかった: ${why}`)]) addedHtml[side.label].lines.push(`  ${n} ${path} ${line}`)
        const m = await maskHtml(renameIn(added.html, RENAMED_HTML, renamedHtml[side.label]), w)
        body = m.html
        masks[side.label].push(`${n} ${path} masked=${m.count.masked}${m.count.refused.map((r) => `\n  伏せなかった: ${r}`).join("")}`)
      }
      return { side, status: res.status, type, location: res.headers.get("location") ?? "", body }
    }),
  )
  for (const r of results) {
    writeFileSync(`${out}/${r.side.label}/get/${n}.txt`, `GET ${path}\nstatus ${r.status}\ncontent-type ${r.type}\nlocation ${r.location}\n\n${r.body}`)
    getIndex[r.side.label].push(`${n} ${r.status} ${r.type} ${path}`)
  }
}

for (const side of sides) {
  writeFileSync(`${out}/${side.label}/webhooks.txt`, blocks[side.label].join("\n"))
  writeFileSync(`${out}/${side.label}/gets.txt`, getIndex[side.label].join("\n") + "\n")
  writeFileSync(`${out}/${side.label}/masked-html.txt`, masks[side.label].join("\n") + "\n")
}
// old/ と new/ の下に書くと、足した要素の数の違いだけで FAIL になる
writeFileSync(`${out}/added-html.txt`, `${sides.map(({ label }) => [`${label} ${addedHtml[label].removed}`, ...addedHtml[label].lines].join("\n")).join("\n")}\n`)
const renameProblems = sides.flatMap(({ label }) => {
  const report = renameReport(RENAMED_HTML, renamedHtml[label])
  writeFileSync(`${out}/${label}-renamed-html.txt`, report.lines.map((line) => `${line}\n`).join(""))
  return report.problems.map((problem) => `${label}: ${problem}`)
})
writeFileSync(`${out}/expect.txt`, expectFailures.length === 0 ? `元の版の応答は ${steps.length} 件とも期待どおり\n` : expectFailures.join("\n") + "\n")
const endMs = Date.now()
writeFileSync(`${out}/days.txt`, `start ${jstDay(startMs)}\nend ${jstDay(endMs)}\n`)
console.log(`webhook ${steps.length} 件（delivery ${new Set(deliveries).size} 種）、GET ${GETS.length} 件`)
if (expectFailures.length > 0) {
  console.error(expectFailures.join("\n"))
  process.exit(4)
}
if (renameProblems.length > 0) {
  console.error(`名前の対応が、前の名前と今の名前のどちらか一方に決まらない:\n${renameProblems.join("\n")}`)
  process.exit(5)
}
if (jstDay(startMs) !== jstDay(endMs)) process.exit(3)
