// README.md と README.ja.md の JSON の例を、設定の検査（parseSettings）、Hook の定義の検査（parseDefinition）、HOOK_SECRETS の読み取り（hookDeps）に通す。
// API の応答の例は行番号だけを出し、どれにも当たらない例は FAIL にする。英日で、例の数とキーの並びが同じかも見る。
// 使い方: bun readme-check.ts <版の dir>
import { jsonExamples, type Example } from "./readme-json"

const app = process.argv[2]
if (!app) {
  console.error("usage: bun readme-check.ts <版の dir>")
  process.exit(2)
}
const { parseSettings } = await import(`${app}/lib/settings.ts`)
const { parseDefinition } = await import(`${app}/src/core/hooks/definition.ts`)
const { hookDeps } = await import(`${app}/src/server/hook-env.ts`)

const root = `${import.meta.dir}/../../../..`
const REQUIRED = { name: "observation", allowedAccounts: ["example"] }
const SETTINGS = ["name", "accountId", "domain", "workersSubdomain", "database", "access", "allowedAccounts", "action", "yonabe", "repoAliases", "links", "targets", "notify", "watches", "sources", "ai"]
const RESPONSES = ["items", "prs"]
// 「手順2のトークンのClient ID」のような説明の文が入っている所だけ、形の合う値にして検査する
const filled = (value: Record<string, any>) => (value.access?.hookClientIds ? { ...value, access: { ...value.access, hookClientIds: value.access.hookClientIds.map(() => `${"0".repeat(32)}.access`) } } : value)
const problems: string[] = []
const shapes: string[][] = []

const keysOf = (value: unknown): unknown => (Array.isArray(value) ? value.map(keysOf) : value !== null && typeof value === "object" ? Object.entries(value).map(([key, child]) => [key, keysOf(child)]) : typeof value)

for (const name of ["README.md", "README.ja.md"]) {
  const examples = jsonExamples(`${root}/${name}`)
  // HOOK_SECRETS の例も、宛先の名前に notify を使う。設定の notify には kind がある
  const isSettings = ({ value }: Example) => Object.keys(value).length > 0 && Object.keys(value).every((key) => SETTINGS.includes(key)) && (value.notify === undefined || Object.hasOwn(value.notify, "kind"))
  const targets: Record<string, { origin: string; approval?: boolean }> = Object.assign({}, ...examples.filter(isSettings).map((e) => e.value.targets ?? {}))
  const notify = examples.filter(isSettings).map((e) => e.value.notify).find((n) => n !== undefined) ?? null
  const isSecrets = ({ value }: Example) => Object.keys(value).every((key) => Object.hasOwn(targets, key))
  const kinds = { 設定: 0, 定義: 0, track: 0, 秘密の値: 0, 応答: 0 }
  const attempt = (kind: keyof typeof kinds, example: Example, run: () => string[]) => {
    kinds[kind]++
    let found: string[]
    try {
      found = run()
    } catch (error) {
      found = [error instanceof Error ? error.message : String(error)]
    }
    problems.push(...found.map((text) => `${name}:${example.line}（${kind}）: ${text}`))
  }
  const definitionProblems = (definition: unknown): string[] => {
    const parsed = parseDefinition(definition, targets, notify)
    return parsed.ok ? [] : parsed.errors.map((e: { path: string; message: string }) => `${e.path}: ${e.message}`)
  }
  const replies: number[] = []
  for (const example of examples) {
    const { value } = example
    if (value.definition) attempt("定義", example, () => definitionProblems(value.definition))
    else if (value.track)
      attempt("track", example, () => definitionProblems({ name: "例", trigger: { event: "github.issue.created" }, conditions: [], action: { type: "http", target: Object.keys(targets)[0], method: "POST", path: "/jobs", track: value.track } }))
    else if (isSettings(example)) attempt("設定", example, () => (parseSettings({ ...REQUIRED, ...filled(value) }), []))
    else if (isSecrets(example)) attempt("秘密の値", example, () => (hookDeps({ HOOK_TARGETS: JSON.stringify(targets), HOOK_SECRETS: JSON.stringify(value).replaceAll(/[^\x20-\x7e]/g, "x") }, {}), []))
    else if (RESPONSES.some((key) => Object.hasOwn(value, key))) {
      kinds.応答++
      replies.push(example.line)
    } else problems.push(`${name}:${example.line}: どの検査に通すか分からない例（${Object.keys(value).join("、")}）`)
  }
  shapes.push(examples.map((e) => JSON.stringify(keysOf(e.value))))
  console.log(`${name}: ${examples.length} 個（${Object.entries(kinds).map(([kind, n]) => `${kind} ${n}`).join("、")}）。応答とみなした行: ${replies.join(", ")}`)
}
const [en, ja] = shapes
if (en.length !== ja.length) problems.push(`例の数が違う: 英 ${en.length}、日 ${ja.length}`)
else en.forEach((shape, i) => shape !== ja[i] && problems.push(`上から ${i + 1} 個目の例のキーの並びが、英日で違う`))
console.log(problems.length ? ["FAIL", ...problems].join("\n") : "PASS README の JSON の例は、全部が検査を通る")
process.exit(problems.length ? 1 : 0)
