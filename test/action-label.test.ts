import { afterAll, expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

const root = join(import.meta.dir, "..")
const script = join(root, "scripts/action-label.ts")
const preload = join(import.meta.dir, "helpers/fake-github.ts")
const dirs: string[] = []
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

// 本物の gh は GitHub にラベルを作る。偽物が PATH の先頭にあると確かめてから台本を流す
function run(label: string | undefined, args: string[], env: Record<string, string> = {}, section: "action" | "yonabe" = "action") {
  const dir = mkdtempSync(join(tmpdir(), "observation-label-"))
  dirs.push(dir)
  const gh = join(dir, "gh")
  const ghLog = join(dir, "gh.log")
  const fetchLog = join(dir, "fetch.log")
  writeFileSync(gh, `#!/bin/sh\nprintf '%s\\t' "$@" >> "${ghLog}"\nprintf '\\n' >> "${ghLog}"\n[ "$1" = api ] && exit 1\nexit 0\n`)
  chmodSync(gh, 0o755)
  const PATH = `${dir}${delimiter}${process.env.PATH}`
  expect(Bun.which("gh", { PATH })).toBe(gh)
  const config = join(dir, "config.json")
  writeFileSync(config, JSON.stringify({ name: "observation", allowedAccounts: ["example"], [section]: { url: "https://action.example.com", senders: ["example"], ...(label === undefined ? {} : { label }) } }))
  const done = Bun.spawnSync([process.execPath, "--preload", preload, script, ...args], { cwd: dir, env: { ...process.env, PATH, OBSERVATION_CONFIG: config, FAKE_GITHUB_LOG: fetchLog, FAKE_GITHUB_LABEL: "acme-bot", ...env } })
  const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [])
  return { exitCode: done.exitCode, out: done.stdout.toString(), err: done.stderr.toString(), gh: lines(ghLog).map((line) => line.split("\t").slice(0, -1)), fetched: lines(fetchLog) }
}

const created = (name: string) => ["label", "create", name, "-R", "example/app", "--color", "5319e7", "--description", "付けると action が PR を出す（observation）"]

test("設定したラベル名で、ラベルがあるかを見て、無ければ作る", () => {
  const r = run("acme-bot", ["example/app"])
  expect({ exitCode: r.exitCode, err: r.err }).toEqual({ exitCode: 0, err: "" })
  expect(r.gh).toEqual([["api", "repos/example/app/labels/acme-bot", "--silent"], created("acme-bot")])
  expect(r.out).toContain("example/app: acme-bot を作った")
  expect(r.fetched).toEqual([])
})

test("空白のあるラベル名は、URL の所だけ符号にして渡す", () => {
  const r = run("help wanted", ["example/app"])
  expect(r.gh).toEqual([["api", "repos/example/app/labels/help%20wanted", "--silent"], created("help wanted")])
})

test("設定の節を前の名前の yonabe で書いた導入先でも、その節のラベル名で作る。既定に戻さない", () => {
  const r = run("acme-bot", ["example/app"], {}, "yonabe")
  expect({ exitCode: r.exitCode, err: r.err }).toEqual({ exitCode: 0, err: "" })
  expect(r.gh).toEqual([["api", "repos/example/app/labels/acme-bot", "--silent"], created("acme-bot")])
})

test("設定に action.label が無ければ、既定の action を作る。前の名前の節 yonabe で書いた導入先でも、既定は action", () => {
  const r = run(undefined, ["example/app"])
  expect(r.gh).toEqual([["api", "repos/example/app/labels/action", "--silent"], created("action")])
  expect(r.out).toContain("example/app: action を作った")
  expect(run(undefined, ["example/app"], {}, "yonabe").gh).toEqual(r.gh)
})

test("--list は、設定したラベル名があるかを repo ごとに出す。何も作らない", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const key = { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }).toString(), GITHUB_APP_PRIVATE_KEY_PATH: "" }
  const custom = run("acme-bot", ["--list"], key)
  expect({ exitCode: custom.exitCode, err: custom.err }).toEqual({ exitCode: 0, err: "" })
  expect(custom.fetched.at(-1)).toBe("GET https://api.github.com/repos/example/app/labels/acme-bot")
  expect(custom.out.trim().split("\n").slice(1).map((line) => line.split("\t"))).toEqual([
    ["repo", "公開", "最後の push", "open の issue と PR", "acme-bot ラベル"],
    ["example/app", "public", "2026-12-01T00:00:00Z", "3", "あり"],
  ])
  expect(custom.gh).toEqual([])
  const former = run("acme-bot", ["--list"], key, "yonabe")
  expect([former.exitCode, former.fetched.at(-1), former.out]).toEqual([0, "GET https://api.github.com/repos/example/app/labels/acme-bot", custom.out])
  const standard = run(undefined, ["--list"], key)
  expect(standard.fetched.at(-1)).toBe("GET https://api.github.com/repos/example/app/labels/action")
  expect(standard.out).toContain("action ラベル")
  expect(standard.out.trim().split("\n").at(-1)).toBe(["example/app", "public", "2026-12-01T00:00:00Z", "3", "なし"].join("\t"))
})

test("引数が無ければ、設定を読む前に使い方を出して終わる", () => {
  const r = run("acme-bot", [], { OBSERVATION_CONFIG: join(tmpdir(), "observation-label-no-such-file.json") })
  expect([r.exitCode, r.gh, r.fetched]).toEqual([2, [], []])
  expect(r.err).toContain("usage: bun scripts/action-label.ts")
})
