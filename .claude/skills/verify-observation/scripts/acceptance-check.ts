// acceptance-local.sh の判定。受け入れ条件ごとに、使う台本の証拠を判定し直し、PASS か FAIL を1行で出す。証拠のファイルは acceptance.txt に書く。
// 使い方: bun acceptance-check.ts <acceptance-local の証拠の dir>、bun acceptance-check.ts --scenes <台本>
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"

/** scenes のある台本は、その場面だけを <台本>-check.ts で判定し直す。無い台本は result.txt を見る */
type Use = { script: string; scenes?: string[]; files?: string[] }
const CONDITIONS: { name: string; uses: Use[] }[] = [
  { name: "既存のGitHub観測機能がそのまま動作する", uses: [{ script: "replay-compare", files: ["diff.txt", "expect.txt", "added-html.txt"] }, { script: "local", files: ["webhook.txt", "links.txt", "items.txt"] }] },
  { name: "yonabeラベルによる起動が汎用Hookとして動作する", uses: [{ script: "executions-local", scenes: ["move"] }] },
  { name: "任意の外部イベントをAPIから登録できる", uses: [{ script: "hooks-local", scenes: ["chain"] }] },
  { name: "Webhook以外にPolling・Cronで観測できる", uses: [{ script: "hooks-local", scenes: ["watch", "schedule"] }, { script: "sources-local", scenes: ["gmail", "gcal", "meeting", "freee"] }] },
  { name: "再デプロイせずにHookを追加・変更できる", uses: [{ script: "screens-local", scenes: ["make"] }] },
  { name: "Yonabe以外の任意のHTTP APIをActionとして呼び出せる", uses: [{ script: "hooks-local", scenes: ["basic"] }] },
  { name: "実行結果を新たなEventとして受信できる", uses: [{ script: "executions-local", scenes: ["result"] }] },
  { name: "複数のHookを連鎖させられる", uses: [{ script: "executions-local", scenes: ["chain"] }, { script: "hooks-local", scenes: ["chain"] }] },
  { name: "人間の介入要求と実行状態をAPIから取得できる", uses: [{ script: "executions-local", scenes: ["question", "review", "access"] }] },
  { name: "重複イベント・無限ループ・権限外実行を防止できる", uses: [{ script: "hooks-local", scenes: ["overlap", "chain", "approval"] }, { script: "screens-local", scenes: ["forge", "token"] }] },
]
// どの場面を流しても、初めに1回流れる場面
const ALWAYS: Record<string, string[]> = { "sources-local": ["setup"] }

const args = process.argv.slice(2)
if (args[0] === "--scenes" && args[1]) {
  console.log([...new Set(CONDITIONS.flatMap(({ uses }) => uses.filter((u) => u.script === args[1]).flatMap((u) => u.scenes ?? [])))].join(","))
  process.exit(0)
}
const [out] = args
if (!out || !existsSync(`${out}/runs.tsv`)) {
  console.error("usage: bun acceptance-check.ts <acceptance-local の証拠の dir>")
  process.exit(2)
}

const requirements = readFileSync(`${import.meta.dir}/../../../../docs/requirements.md`, "utf8")
const listed = [...(requirements.split("### 受け入れテスト")[1]?.split("\n## ")[0] ?? "").matchAll(/^- \[[ x]\] (.+)$/gm)].map((m) => m[1])
if (JSON.stringify(listed) !== JSON.stringify(CONDITIONS.map((c) => c.name))) {
  console.error(`docs/requirements.md の14章の条件と、この台本の条件が違う:\n${listed.join("\n")}`)
  process.exit(2)
}

type Run = { code: number; dir: string }
const runs = new Map<string, Run>(
  readFileSync(`${out}/runs.tsv`, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t"))
    .map(([script, code, dir]) => [script, { code: Number(code), dir }]),
)

type Outcome = { ok: boolean; why: string; evidence: string[] }
function judged(number: number, { script, scenes, files = [] }: Use): Outcome {
  const ran = runs.get(script)
  if (!ran?.dir) return { ok: false, why: `${script}.sh の証拠が無い（${out}/logs/${script}.log）`, evidence: [`${out}/logs/${script}.log`] }
  const log = `${ran.dir}/result.txt`
  if (!scenes) {
    const result = existsSync(log) ? readFileSync(log, "utf8").trim() : "result.txt が無い"
    return { ok: ran.code === 0 && result.startsWith("PASS"), why: result, evidence: [log, ...files.map((f) => `${ran.dir}/${f}`)] }
  }
  const facts = `${ran.dir}/facts.json`
  if (!existsSync(facts)) return { ok: false, why: `${script}.sh が場面を流す前に止まった（${log}）`, evidence: [log] }
  const wanted = [...(ALWAYS[script] ?? []), ...scenes]
  const check = (...mode: string[]) => Bun.spawnSync(["bun", `${import.meta.dir}/${script.replace("-local", "-check")}.ts`, ...mode, facts, ...wanted])
  const [judge, self] = [check(), check("--self-test")]
  const text = judge.stdout.toString() + judge.stderr.toString()
  const file = `${out}/judged/${String(number).padStart(2, "0")}-${script}.txt`
  writeFileSync(file, `${text}\n== 証拠の値を1つずつ変えて、判定が外れるか\n${self.stdout}${self.stderr}`)
  const failed = text.split("\n").filter((line) => line.startsWith("FAIL "))
  const ok = judge.exitCode === 0 && self.exitCode === 0
  const passed = text.split("\n").filter((line) => line.startsWith("PASS ")).length
  return { ok, why: ok ? `${scenes.join("、")} の判定 ${passed} 件` : (failed[0] ?? (judge.exitCode === 0 ? "どの証拠を変えても外れない判定がある" : "判定の台本が止まった")), evidence: [file, facts] }
}

mkdirSync(`${out}/judged`, { recursive: true })
const lines = [readFileSync(`${out}/version.txt`, "utf8").trim(), ""]
let passed = 0
for (const [i, { name, uses }] of CONDITIONS.entries()) {
  const outcomes = uses.map((use) => ({ use, ...judged(i + 1, use) }))
  const ok = outcomes.every((o) => o.ok)
  if (ok) passed++
  const bad = outcomes.filter((o) => !o.ok).map((o) => `${o.use.script}: ${o.why}`)
  const line = `${ok ? "PASS" : "FAIL"} ${i + 1} ${name}${ok ? "" : `（${bad.join("、").slice(0, 300)}）`}`
  console.log(line)
  lines.push(line, ...outcomes.flatMap((o) => [`  ${o.ok ? "ok" : "NG"} ${o.use.script}: ${o.why.split("\n")[0]}`, ...o.evidence.map((file) => `    ${file}`)]))
}
const total = `${passed === CONDITIONS.length ? "PASS" : "FAIL"} acceptance-local（${passed} / ${CONDITIONS.length}）`
console.log(total)
writeFileSync(`${out}/acceptance.txt`, `${[...lines, "", total].join("\n")}\n`)
writeFileSync(`${out}/result.txt`, `${total}\n`)
process.exit(passed === CONDITIONS.length ? 0 : 1)
