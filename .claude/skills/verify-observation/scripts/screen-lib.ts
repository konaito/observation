// screens-drive.ts が使う、画面を HTTP で開いて操作する道具。フォームは、HTML に書いてある action、method、name、value のとおりに送る。
import { appendFileSync } from "node:fs"
import { base, out, scene } from "./drive-lib"

export type Element = { tag: string; attributes: Record<string, string>; text: string }
export type Page = { status: number; path: string; location: string | null; html: string }

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" }
const decoded = (text: string) => text.replaceAll(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity])

type Parsed = { tagName: string; attributes: Iterable<[string, string]>; canHaveContent: boolean; onEndTag(done: () => void): void }
// 型は workerd のもの。Bun の transform は文字列も受けて、その場で読み終える
const parse = (rewriter: HTMLRewriter, html: string) => void rewriter.transform(html as never)

/** 当たる要素を出た順に並べる。text は、中の全部の文字 */
export function elementsIn(html: string, selector = "*"): Element[] {
  const found: Element[] = []
  const open = new Set<Element>()
  const rewriter = new HTMLRewriter().on(selector, {
    element(e) {
      const { tagName, attributes, canHaveContent, onEndTag } = e as unknown as Parsed
      const element = { tag: tagName, attributes: Object.fromEntries([...attributes].map(([name, value]) => [name, decoded(value)])), text: "" }
      found.push(element)
      if (!canHaveContent) return
      open.add(element)
      onEndTag.call(e, () => void open.delete(element))
    },
    text(chunk) {
      for (const element of open) element.text += chunk.text
    },
  })
  parse(rewriter, html)
  return found.map((element) => ({ ...element, text: decoded(element.text) }))
}

export const testid = (id: string) => `[data-testid="${id}"]`
/** その data-testid の要素がちょうど1つあるときの属性。無ければ null */
export function the(page: Page, id: string): Record<string, string> | null {
  const found = elementsIn(page.html, testid(id))
  if (found.length > 1) throw new Error(`${page.path} に ${id} が ${found.length} 個ある`)
  return found[0]?.attributes ?? null
}
export const has = (page: Page, id: string): boolean => elementsIn(page.html, testid(id)).length > 0

type Control = { form: string | number | null; name: string; value: string; options?: string[]; button: boolean }
type Form = { id: string | null; testid: string | null; method: string; action: string | null; controls: Control[] }

/** ブラウザと同じく、form の中の欄と、form 属性で id を指す欄を、同じフォームの物として読む */
export function formsIn(html: string): Form[] {
  const forms: Form[] = []
  const controls: Control[] = []
  let inside: number | null = null
  let filling: Control | null = null
  const owner = (e: { getAttribute(name: string): string | null }) => e.getAttribute("form") ?? inside
  const value = (e: { getAttribute(name: string): string | null }) => decoded(e.getAttribute("value") ?? "")
  const add = (control: Control) => void controls.push(control)
  const rewriter = new HTMLRewriter()
    .on("form", {
      element(e) {
        forms.push({ id: e.getAttribute("id"), testid: e.getAttribute("data-testid"), method: (e.getAttribute("method") ?? "get").toLowerCase(), action: e.hasAttribute("action") ? decoded(e.getAttribute("action")!) : null, controls: [] })
        inside = forms.length - 1
        e.onEndTag(() => void (inside = null))
      },
    })
    .on("input", {
      element(e) {
        const type = e.getAttribute("type") ?? "text"
        if (type === "checkbox") {
          if (e.hasAttribute("checked") && !e.hasAttribute("disabled")) add({ form: owner(e), name: e.getAttribute("name") ?? "", value: e.hasAttribute("value") ? value(e) : "on", button: false })
          return
        }
        if (!["hidden", "text", "number", "search"].includes(type)) throw new Error(`type=${type} の input の送り方を決めていない`)
        add({ form: owner(e), name: e.getAttribute("name") ?? "", value: value(e), button: false })
      },
    })
    .on("button", { element: (e) => add({ form: owner(e), name: e.getAttribute("name") ?? "", value: value(e), button: true }) })
    .on("textarea", {
      element(e) {
        const control = { form: owner(e), name: e.getAttribute("name") ?? "", value: "", button: false }
        add(control)
        filling = control
        e.onEndTag(() => {
          control.value = decoded(control.value).replace(/^\n/, "")
          filling = null
        })
      },
      text: (chunk) => void (filling && (filling.value += chunk.text)),
    })
    .on("select", { element: (e) => add({ form: owner(e), name: e.getAttribute("name") ?? "", value: "", options: [], button: false }) })
    .on("select option", {
      element(e) {
        const select = controls[controls.length - 1]
        if (select.options!.length === 0 || e.hasAttribute("selected")) select.value = value(e)
        select.options!.push(value(e))
      },
    })
  parse(rewriter, html)
  for (const control of controls) {
    const form = typeof control.form === "string" ? forms.find(({ id }) => id === control.form) : control.form === null ? undefined : forms[control.form]
    if (!form) throw new Error(`${control.name}=${control.value.slice(0, 40)} の欄が、どのフォームにもつながっていない`)
    form.controls.push(control)
  }
  return forms
}

/** 人のブラウザが、自分の画面のフォームに付ける header */
export const SAME_ORIGIN = { "sec-fetch-site": "same-origin", origin: new URL(base === "-" ? "http://127.0.0.1" : base).origin }

let identity: Record<string, string> = {}
/** この後に開く画面と送るフォームに付ける header。値は記録に残さない */
export const actAs = (headers: Record<string, string>) => void (identity = headers)

export async function send(method: string, path: string, fields: Record<string, string> | null, site: Record<string, string>): Promise<Page> {
  const body = fields && new URLSearchParams(fields)
  const res = await fetch(`${base}${path}`, { method, redirect: "manual", headers: { ...site, ...identity }, ...(body && { body }) })
  const page = { status: res.status, path, location: res.headers.get("location"), html: await res.text() }
  appendFileSync(`${out}/screen.jsonl`, `${JSON.stringify({ scene, method, path, site, fields, status: page.status, location: page.location, html: page.html })}\n`)
  return page
}
export const open = (path: string): Promise<Page> => send("GET", path, null, {})

export type Button = { name: string; value: string } | { form: string }
export type Pressed = { method: string; path: string; fields: Record<string, string> }

/** ボタンを押したときに送られる物。fill は、人が打つか選ぶ欄 */
export function pressed(page: Page, button: Button, fill: Record<string, string> = {}): Pressed {
  const found = formsIn(page.html).filter((form) => ("form" in button ? form.testid === button.form : form.controls.some((c) => c.button && c.name === button.name && c.value === button.value)))
  if (found.length !== 1) throw new Error(`${page.path} に ${JSON.stringify(button)} のフォームが ${found.length} 個ある`)
  const [{ method, action, controls }] = found
  const fields: Record<string, string> = {}
  for (const { name, value, options } of controls.filter((c) => !c.button)) {
    if (name in fields) throw new Error(`${page.path} のフォームに ${name} の欄が2つある`)
    const given = fill[name] ?? value
    if (options && !options.includes(given)) throw new Error(`${page.path} の ${name} に ${given} の選択肢が無い: ${options.join("、")}`)
    fields[name] = given.replaceAll(/\r?\n/g, "\r\n")
  }
  const unknown = Object.keys(fill).filter((name) => !(name in fields))
  if (unknown.length > 0) throw new Error(`${page.path} のフォームに ${unknown.join("、")} の欄が無い`)
  if ("name" in button) fields[button.name] = button.value
  const to = new URL(action ?? page.path, new URL(page.path, "http://screen.invalid"))
  if (method === "get") to.search = new URLSearchParams(fields).toString()
  return { method: method.toUpperCase(), path: to.pathname + to.search, fields }
}
export const submit = ({ method, path, fields }: Pressed, site: Record<string, string> = SAME_ORIGIN): Promise<Page> => send(method, path, method === "GET" ? null : fields, site)
export const press = (page: Page, button: Button, fill: Record<string, string> = {}): Promise<Page> => submit(pressed(page, button, fill))

/** 303 の先を開く */
export async function land(page: Page): Promise<Page> {
  if (page.status !== 303 || page.location === null) throw new Error(`${page.path} が 303 でなく ${page.status}: ${elementsIn(page.html, "main").map((e) => e.text).join("").slice(0, 400)}`)
  return open(page.location)
}

/** 見せている要求（parts.tsx の RequestTable）。body は JSON の全文から読む */
export function shownRequest(page: Page, within = ""): { method: string; path: string; headers: Record<string, string>; body: unknown } | null {
  const at = (selector: string) => elementsIn(page.html, `${within} ${testid("request")} ${selector}`.trim()).map((e) => e.text)
  const [method] = at("> table > tbody > tr:nth-child(1) > th")
  const [path] = at("> table > tbody > tr:nth-child(1) > td")
  const full = testid("request-full")
  const [body] = at(`> ${full} pre`)
  if (method === undefined || path === undefined || body === undefined) return null
  const names = at(`> ${full} > table > tbody > tr > th`)
  const values = at(`> ${full} > table > tbody > tr > td`)
  return { method, path, headers: Object.fromEntries(names.map((name, i) => [name, values[i]])), body: JSON.parse(body) }
}

const URLS = ["href", "src", "action", "formaction", "data", "poster", "xlink:href"]
/** 読み手が動く物に見てしまう所。どれも0個でなければ、外から来た値か画面が、HTML として働いている */
export function dangersIn(html: string): { scripts: number; handlers: string[]; schemes: string[]; hidden: string[] } {
  const elements = elementsIn(html)
  const urls = elements.flatMap(({ attributes }) => URLS.flatMap((name) => attributes[name] ?? []))
  return {
    scripts: elements.filter(({ tag }) => ["script", "iframe", "object", "embed", "img", "svg", "link", "base"].includes(tag)).length,
    handlers: elements.flatMap(({ attributes }) => Object.keys(attributes).filter((name) => /^on|^style$|^srcdoc$|^http-equiv$/i.test(name))),
    schemes: urls.filter((url) => !["http:", "https:"].includes(URL.parse(url, "https://screen.invalid")?.protocol ?? "")),
    // docs/design/phase-6-dashboard.md の7.3の文字のうち、向きを変えるものと幅の無いもの
    hidden: [...html].filter((char) => /[\u{ad}\u{61c}\u{200b}\u{200e}\u{200f}\u{202a}-\u{202e}\u{2060}-\u{2064}\u{2066}-\u{2069}\u{feff}]/u.test(char)).map((char) => char.codePointAt(0)!.toString(16)),
  }
}
/** 要素と属性の名前を出た順に並べたもの。値だけが違う2つの画面なら同じになる */
export const shapeOf = (html: string, selector = "*"): string[] =>
  elementsIn(html, selector === "*" ? "*" : `${selector}, ${selector} *`).map(({ tag, attributes }) => [tag, ...Object.keys(attributes)].join(" "))
