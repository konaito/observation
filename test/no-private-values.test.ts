import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { KEPT, gitFiles, ownValues, scan } from "../scripts/private-values"

const root = join(import.meta.dir, "..")
const made: string[] = []
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  made.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
})

test("コード、台本、テスト、スキル、文書に、特定の人の値と秘密が無い", () => {
  // git の無い版では、gitignore した observation.config.json などとコードの区別がつかない。そのときは scripts/private-values.ts で調べる
  const files = gitFiles(root)
  if (!files) return
  expect(files.length).toBeGreaterThan(20)
  expect(scan(root, files, ownValues(root))).toEqual([])
}, 20_000)
test("検査は、入っていれば見つけ、例の値は通す", () => {
  const dir = tempDir("observation-scan-")
  const hex = "9f".repeat(16)
  const uuid = ["9f9f9f9f", "9f9f", "9f9f", "9f9f", "9f9f9f9f9f9f"].join("-")
  const bad = [hex, hex + hex, uuid, `https://app.my-team.${"workers"}.dev`, `https://acme.${"cloudflareaccess"}.com`, `someone@${"mail"}.com`, `/${"Users"}/someone/x`, `~/${"Documents"}/x`, `sk-ant-${"api03"}-${"A".repeat(40)}`, `ghp_${"a".repeat(36)}`, "own.example"]
  writeFileSync(join(dir, "bad"), bad.join("\n"))
  expect(new Set(scan(dir, ["bad"], ["own.example"], []).map((x) => x.split(" ")[0])).size).toBe(bad.length)
  writeFileSync(join(dir, "good"), ["0".repeat(32), "0".repeat(64), "1".repeat(64), `${"0".repeat(32)}.access`, "https://example.workers.dev", "https://example.cloudflareaccess.com", "me@example.com", `sha256=${hex}${hex}`].join("\n"))
  expect(scan(dir, ["good"], ["own.example"], [])).toEqual([])
})
test("同じ1文字だけが並ぶ32桁と64桁は例の値として通し、違う文字が1つでも混ざれば見つける", () => {
  const dir = tempDir("observation-id-")
  const found = (value: string) => {
    writeFileSync(join(dir, "f"), value)
    return scan(dir, ["f"], [], []).length
  }
  for (const length of [32, 64]) {
    for (const char of "0123456789abcdef") expect([char, found(char.repeat(length))]).toEqual([char, 0])
    for (const char of "01f") {
      for (let at = 0; at < length; at += 1) expect([length, char, at, found(`${char.repeat(at)}2${char.repeat(length - at - 1)}`)]).toEqual([length, char, at, 1])
    }
  }
})
test("名前を残すと決めた行だけを通し、行が無くなれば知らせる", () => {
  const dir = tempDir("observation-kept-")
  const kept: [string, string][] = [["LICENSE", "Copyright (c) 2026 {name}"]]
  const run = (files: Record<string, string>) => {
    for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), body)
    return scan(dir, Object.keys(files), ["someone", "other"], kept)
  }
  expect(run({ LICENSE: "MIT\nCopyright (c) 2026 someone\n" })).toEqual([])
  expect(run({ LICENSE: "Copyright (c) 2026 someone\nby someone" })).toEqual(["LICENSE:2 .private-values の 1 番目"])
  expect(run({ LICENSE: "Copyright (c) 2026 someone", NOTICE: "Copyright (c) 2026 someone" })).toEqual(["NOTICE:1 .private-values の 1 番目"])
  expect(run({ LICENSE: "Copyright (c) 2026 someone other" })).toEqual(["LICENSE:1 .private-values の 1 番目", "LICENSE:1 .private-values の 2 番目", "LICENSE 名前を残すと決めた行が無い: Copyright (c) 2026 {name}"])
  expect(run({ LICENSE: "MIT" })).toEqual(["LICENSE 名前を残すと決めた行が無い: Copyright (c) 2026 {name}"])
})
test.each(["yonabe", "action"])("頼む先の repo への URL（repo の名前は %s）は README の中だけで通す", (name) => {
  const dir = tempDir("observation-url-")
  const run = (file: string, body: string) => {
    writeFileSync(join(dir, file), body)
    return scan(dir, [file], ["someone"], []).length
  }
  const url = `https://github.com/someone/${name}`
  expect(run("README.md", `[action](${url}) and [setup](${url}#setup)`)).toBe(0)
  expect(run("README.md", `${url} by someone`)).toBe(1)
  expect(run("README.md", `${url}-private`)).toBe(1)
  expect(run("AGENTS.md", url)).toBe(1)
})
test("名前を残すと決めた行は、いまもある", () => {
  for (const [file] of KEPT) expect(scan(root, [file], [], KEPT.filter(([f]) => f === file))).toEqual([])
})
