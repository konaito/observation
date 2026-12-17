import type { Database } from "bun:sqlite"
import { Hono, type Context, type Handler } from "hono"
import middleware from "../../routes/(screen)/_middleware"
import type { Executor, Statement } from "../../src/core/types"
import type { Caller } from "../../src/server/access"
import { migratedDatabase, sqliteD1 } from "../helpers/sqlite"

export const PERSON: Caller = { kind: "person", id: "me@example.com", source: "manual" }

export type Counts = { batches: number; statements: number }

export const countsIn = (batches: Statement[][]): Counts => ({ batches: batches.length, statements: batches.flat().length })

/** 関数が D1 を読む量を数える。画面の全体は screenApp の counts で数える */
export function countingExecutor(exec: Executor): { exec: Executor; counts: () => Counts } {
  const batches: Statement[][] = []
  return {
    counts: () => countsIn(batches),
    exec: {
      batch(statements) {
        batches.push(statements)
        return exec.batch(statements)
      },
    },
  }
}

type Route = { GET?(c: Context): unknown; POST?(c: Context): unknown }

/** 本物の _middleware.ts の下に、route のファイルか { GET, POST } を置く。住所は /inbox/:id の形で渡す */
export function screenApp(routes: Record<string, Route>, { caller = PERSON, env = {}, db = migratedDatabase() }: { caller?: Caller | null; env?: Record<string, unknown>; db?: Database } = {}) {
  const { binding, batches } = sqliteD1(db)
  const app = new Hono()
  app.use(async (c, next) => {
    c.set("caller" as never, caller as never)
    await next()
  })
  app.use(middleware as never)
  for (const [path, { GET, POST }] of Object.entries(routes)) {
    if (GET) app.get(path, GET as Handler)
    if (POST) app.post(path, POST as Handler)
  }
  const send = async (path: string, init?: RequestInit) => app.request(path, init, { DB: binding, ...env })
  return {
    db,
    /** 最後に送った要求が D1 を読み書きした量 */
    counts: () => countsIn(batches),
    get: (path: string) => {
      batches.length = 0
      return send(path)
    },
    post: (path: string, fields: Record<string, string>) => {
      batches.length = 0
      return send(path, { method: "POST", body: new URLSearchParams(fields) })
    },
  }
}

export type Element = { tag: string; attributes: Record<string, string> }

/** HTML を読み、出た順に要素を並べる */
export function elementsIn(html: string): Element[] {
  const found: Element[] = []
  // 型は workerd のもの。Bun の transform は文字列も受けて、その場で読み終える
  new HTMLRewriter()
    .on("*", { element: ({ tagName, attributes }) => void found.push({ tag: tagName, attributes: Object.fromEntries(attributes as unknown as Iterable<[string, string]>) }) })
    .transform(html as never)
  return found
}

/** 当たる要素の中の文字。実体参照は戻さないので、値が字のまま出ていれば &lt;b&gt; の形で入る */
export function textsIn(html: string, selector: string): string[] {
  const found: string[] = []
  let depth = 0
  new HTMLRewriter()
    .on(selector, {
      element(e) {
        if (depth++ === 0) found.push("")
        e.onEndTag(() => void (depth -= 1))
      },
      text: (chunk) => void (found[found.length - 1] += chunk.text),
    })
    .transform(html as never)
  return found
}

/** 要素と属性の名前。差し込んだ値が違っても同じになれば、値は HTML として働いていない */
export const shapeOf = (html: string): string[] => elementsIn(html).map(({ tag, attributes }) => [tag, ...Object.keys(attributes)].join(" "))

const URLS = ["href", "src", "action", "formaction", "data", "poster"]

/** http と https のほかの scheme の URL */
export const otherSchemes = (html: string): string[] =>
  elementsIn(html)
    .flatMap(({ attributes }) => URLS.flatMap((name) => attributes[name] ?? []))
    .filter((url) => !["http:", "https:"].includes(new URL(url, "https://observation.example.com").protocol))

/** docs/design/phase-6-dashboard.md の7.3の文字が、替わらずに残った所。CR は改行として残す */
export const hiddenIn = (html: string): string[] =>
  Array.from(html).flatMap((char) => {
    const at = char.codePointAt(0)!
    const listed =
      (at <= 0x1f && ![0x09, 0x0a, 0x0d].includes(at)) ||
      (at >= 0x7f && at <= 0x9f) ||
      [0x061c, 0x200e, 0x200f, 0x00ad, 0x200b, 0xfeff].includes(at) ||
      (at >= 0x202a && at <= 0x202e) ||
      (at >= 0x2066 && at <= 0x2069) ||
      (at >= 0x2060 && at <= 0x2064) ||
      (at >= 0xe0000 && at <= 0xe007f)
    return listed ? [at.toString(16)] : []
  })
