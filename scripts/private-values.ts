// 特定の人の値と秘密が、公開する中身に入っていないかを調べる。test/no-private-values.test.ts が毎回流す。
//   bun scripts/private-values.ts <ディレクトリ>   git の repo の根なら、追跡しているファイルと無視していない新しいファイル。それ以外は全部のファイル
//
// 形で分かるもの（ID、トークン、メール、手元のパス）は下の表で見る。形で分からないもの（自分のドメインや org など）は、
// gitignore した .private-values か環境変数 PRIVATE_VALUES に1行1つ書くと一緒に見る
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { join, relative } from "node:path"

type Shape = { what: string; re: RegExp; except?: RegExp }

const SHAPES: Shape[] = [
  // sha256=<値> は X-Hub-Signature-256 の形。テストに GitHub の文書の例がある
  { what: "32 桁か 64 桁の ID", re: /(?<!sha256=)(?<![0-9a-f])(?!([0-9a-f])\1+(?![0-9a-f]))(?:[0-9a-f]{64}|[0-9a-f]{32})(?![0-9a-f])/ },
  // マイグレーションの記録の id は drizzle が作る乱数で、後から変えられない
  { what: "UUID", re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/, except: /^db\/migrations\/meta\// },
  { what: "workers.dev の名前", re: /(?<![a-z0-9-])(?!example\.)[a-z0-9-]+\.workers\.dev/ },
  { what: "Access のチーム名", re: /(?<![a-z0-9-])(?!example\.)[a-z0-9-]+\.cloudflareaccess\.com/ },
  { what: "メールアドレス", re: /[A-Za-z0-9._%+-]+@(?!example\.)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:com|net|org|jp|dev|io|ac|me)\b/ },
  { what: "手元のパス", re: /\/Users\/[A-Za-z0-9._-]+|\/home\/[a-z0-9._-]+|~\/Documents/ },
  { what: "秘密の値", re: /sk-ant-[a-z]+\d*-[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
]

export const ownValues = (root: string): string[] =>
  [process.env.PRIVATE_VALUES ?? "", existsSync(join(root, ".private-values")) ? readFileSync(join(root, ".private-values"), "utf8") : ""]
    .join("\n")
    .split("\n")
    .map((x) => x.trim())
    .filter((x) => x && !x.startsWith("#"))

/**
 * 持ち主の名前を残すと決めた行。MIT の著作権者と、公開する repo の clone の URL。
 * この表も検査されるので名前は書かず、{name} の位置を空ける。.private-values の照合から外すのは {name} の語だけ
 */
export const KEPT: [file: string, line: string][] = [
  ["LICENSE", "Copyright (c) 2026 {name}"],
  ["README.md", "git clone https://github.com/{name}/observation.git"],
  ["README.ja.md", "git clone https://github.com/{name}/observation.git"],
]

/** 行のどこにあってもよい URL。README から action と issue-observatory（どちらも公開の repo）へのリンクと、要件定義から issue-observatory へのリンク。action の repo の名前は、改名の前が yonabe */
const KEPT_URLS: [file: string, url: string][] = [
  ["README.md", "https://github.com/{name}/yonabe"],
  ["README.ja.md", "https://github.com/{name}/yonabe"],
  ["README.md", "https://github.com/{name}/action"],
  ["README.ja.md", "https://github.com/{name}/action"],
  ["README.md", "https://github.com/{name}/issue-observatory"],
  ["README.ja.md", "https://github.com/{name}/issue-observatory"],
  ["docs/requirements.md", "https://github.com/{name}/issue-observatory"],
]

const withName = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("\\{name\\}", "[A-Za-z0-9-]+")

/** 見つけた値そのものは返さない（CI のログに出さないため） */
export function scan(root: string, files: string[], own: string[], kept = KEPT): string[] {
  const found: string[] = []
  const lines = kept.map(([file, line]) => ({ file, rest: line.replace("{name}", ""), re: new RegExp(`^${withName(line)}$`) }))
  const urls = KEPT_URLS.map(([file, url]) => ({ file, rest: url.replace("{name}", ""), re: new RegExp(`${withName(url)}(?![\\w.-])`, "g") }))
  const seen = new Set<number>()
  for (const f of files) {
    readFileSync(join(root, f), "utf8")
      .split("\n")
      .forEach((line, i) => {
        for (const s of SHAPES) if (!s.except?.test(f) && s.re.test(line)) found.push(`${f}:${i + 1} ${s.what}`)
        const k = lines.findIndex((p) => p.file === f && p.re.test(line))
        if (k >= 0) seen.add(k)
        const checked = urls.filter((u) => u.file === f).reduce((t, u) => t.replace(u.re, u.rest), k >= 0 ? lines[k].rest : line).toLowerCase()
        own.forEach((v, n) => checked.includes(v.toLowerCase()) && found.push(`${f}:${i + 1} .private-values の ${n + 1} 番目`))
      })
    for (const v of own) if (f.toLowerCase().includes(v.toLowerCase())) found.push(`${f} ファイル名`)
  }
  kept.forEach(([file, line], k) => seen.has(k) || found.push(`${file} 名前を残すと決めた行が無い: ${line}`))
  return found
}

/** root が git の repo の根のときだけ返す。ZIP で落とした版と、別の repo の中に書き出した版では null */
export function gitFiles(root: string): string[] | null {
  const top = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd: root })
  if (top.exitCode !== 0 || realpathSync(top.stdout.toString().trim()) !== realpathSync(root)) return null
  const ls = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root })
  return ls.stdout.toString().split("\0").filter((f) => f && existsSync(join(root, f)))
}

if (import.meta.main) {
  const root = process.argv[2]
  if (!root) throw new Error("ディレクトリを渡す")
  const all = () =>
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => relative(root, join(d.parentPath, d.name)))
      .filter((f) => !/^(node_modules|\.git)\//.test(f))
  const files = gitFiles(root) ?? all()
  const own = ownValues(join(import.meta.dir, ".."))
  const found = scan(root, files, own)
  for (const x of found) console.error(`NG ${x}`)
  console.log(`${files.length} files, ${own.length} own values, ${found.length} found`)
  process.exit(found.length ? 1 : 0)
}
