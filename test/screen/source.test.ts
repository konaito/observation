import { expect, test } from "bun:test"
import { Glob } from "bun"
import { readFileSync } from "node:fs"
import { dirname, join, normalize } from "node:path"
import ts from "typescript"

const root = join(import.meta.dir, "../..")
const SCREEN_DIRS = ["src/server/screen", "routes/(screen)"]
const files = SCREEN_DIRS.flatMap((dir) => [...new Glob("**/*.{ts,tsx}").scanSync(join(root, dir))].map((file) => `${dir}/${file}`)).sort()
const sources = files.map((file): [string, string] => [file, readFileSync(join(root, file), "utf8")])

const WRITES = ["createHook", "updateHook", "deleteHook", "runHook", "retryExecution", "respond"]

/** src/core/ から読み込んだ、書く関数の名前。全部をまとめて読み込む書き方は、何を使うかが分からないので * として返す */
function coreWrites(file: string, text: string): string[] {
  const found: string[] = []
  const fromCore = (specifier: ts.Expression | undefined) =>
    specifier !== undefined && ts.isStringLiteralLike(specifier) && specifier.text.startsWith(".") && `${normalize(join(dirname(file), specifier.text))}/`.startsWith("src/core/")
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && fromCore(node.moduleSpecifier)) {
      const bindings = node.importClause?.namedBindings
      if (bindings && ts.isNamespaceImport(bindings)) found.push("*")
      if (bindings && ts.isNamedImports(bindings)) found.push(...bindings.elements.map((e) => (e.propertyName ?? e.name).text).filter((name) => WRITES.includes(name)))
    }
    if (ts.isExportDeclaration(node) && fromCore(node.moduleSpecifier)) {
      if (node.exportClause && ts.isNamedExports(node.exportClause)) found.push(...node.exportClause.elements.map((e) => (e.propertyName ?? e.name).text).filter((name) => WRITES.includes(name)))
      else found.push("*")
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && fromCore(node.arguments[0])) found.push("*")
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX))
  return found
}

const RAW = /\braw\(|\bdangerouslySetInnerHTML\b/g
const HTML_OUT = /\.html\(/g
const STYLE_ATTRIBUTE = /\bstyle=|\bstyle:\s*\{/g
const count = (re: RegExp) => sources.flatMap(([file, text]) => (text.match(re) ?? []).map(() => file))

test("画面のファイルを読めている", () => {
  expect(files).toContain("src/server/screen/page.tsx")
  expect(files).toContain("routes/(screen)/_middleware.ts")
})
test("エスケープしない HTML を作るのは、page.tsx の1か所だけ", () => {
  expect(count(RAW)).toEqual(["src/server/screen/page.tsx"])
  expect(count(HTML_OUT)).toEqual(["src/server/screen/page.tsx"])
  expect(count(/from "hono\/html"/g)).toEqual(["src/server/screen/page.tsx"])
})
test("style 属性を書かない。CSP が捨てる", () => {
  expect(count(STYLE_ATTRIBUTE)).toEqual([])
})
test("画面は、src/core/ の書く関数を読み込まない。書くときは src/server/ の、API と同じ関数を呼ぶ", () => {
  expect(sources.flatMap(([file, text]) => coreWrites(file, text).map((name) => `${file}: ${name}`))).toEqual([])
})
test("この調べは、書き方を変えても見つけ、API の関数と読む関数は通す", () => {
  const at = "routes/(screen)/hooks/[id].tsx"
  const core = "../../../src/core"
  expect(coreWrites(at, `import {\n  readHook,\n  updateHook as save,\n} from "${core}/hooks/store"`)).toEqual(["updateHook"])
  expect(coreWrites(at, `import * as store from "${core}/hooks/store"`)).toEqual(["*"])
  expect(coreWrites(at, `const { runHook } = await import("${core}/hooks/store")`)).toEqual(["*"])
  expect(coreWrites(at, `export { respond } from "${core}/interventions"\nexport * from "${core}/hooks/store"`)).toEqual(["respond", "*"])
  expect(coreWrites("src/server/screen/inbox.ts", 'import { respond } from "../../core/interventions"')).toEqual(["respond"])
  expect(coreWrites(at, `import { readHook } from "${core}/hooks/store"\nimport { respond, changeHook } from "../../../src/server/hook-api"`)).toEqual([])
})
test("数える正規表現は、書いてあれば見つけ、似た語は数えない", () => {
  const hits = (re: RegExp, text: string) => (text.match(re) ?? []).length
  expect([hits(RAW, "<p>{raw(x)}</p>"), hits(RAW, "<p dangerouslySetInnerHTML={{ __html: x }} />"), hits(RAW, 'c.req.raw; import { raw } from "hono/html"')]).toEqual([1, 1, 0])
  expect([hits(STYLE_ATTRIBUTE, "<p style={x}>"), hits(STYLE_ATTRIBUTE, '<p style="x">'), hits(STYLE_ATTRIBUTE, "<style nonce={n}>")]).toEqual([1, 1, 0])
})
