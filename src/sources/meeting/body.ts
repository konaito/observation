import { Buffer } from "node:buffer"

/** 本文は送り手が書く。どんな中身でも投げず、読めた所までを返す */
export type MailText = {
  text: string
  /** 長さの上限か、読めない部分のために、本文の全部ではない */
  truncated: boolean
  /** 本文とリンク先にある URL。出てきた順で、同じものは1回 */
  urls: string[]
}

export const TEXT_MAX_BYTES = 64 * 1024
export const PARTS_MAX = 1_000
export const URLS_MAX = 500
// 1つの部分から復号する量。base64url の4文字が3バイトになる
const PART_MAX_CHARS = 700_000
const URL_MAX_CHARS = 2_000

type Part = { charset: string; data: string }
type Parts = { plain: Part[]; html: Part[]; truncated: boolean }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const textOf = (value: unknown) => (typeof value === "string" ? value : "")

function headerOf(part: Record<string, unknown>, name: string): string {
  const header = Array.isArray(part.headers) ? part.headers.find((h) => isObject(h) && textOf(h.name).toLowerCase() === name) : undefined
  return isObject(header) ? textOf(header.value).slice(0, 1_000) : ""
}

// 添付と、添付されたメールの中は読まない
const isAttached = (part: Record<string, unknown>, type: string) => textOf(part.filename) !== "" || type.startsWith("message/") || /^\s*attachment/i.test(headerOf(part, "content-disposition"))

/** 入れ子の深さを送り手が決められるので、再帰しない */
function partsOf(payload: unknown): Parts {
  const found: Parts = { plain: [], html: [], truncated: false }
  const stack = [payload]
  for (let visited = 0; stack.length > 0; visited++) {
    if (visited === PARTS_MAX) return { ...found, truncated: true }
    const part = stack.pop()
    if (!isObject(part)) continue
    const type = textOf(part.mimeType).toLowerCase()
    if (isAttached(part, type)) continue
    if (Array.isArray(part.parts)) for (const child of part.parts.slice(0, PARTS_MAX).reverse()) stack.push(child)
    if (type !== "text/plain" && type !== "text/html") continue
    const body = isObject(part.body) ? part.body : {}
    const data = textOf(body.data)
    // 大きい本文は、応答に入らずに attachmentId だけが返る（REST の MessagePartBody）
    if (data.length > PART_MAX_CHARS || (data === "" && textOf(body.attachmentId) !== "")) found.truncated = true
    const charset = /charset\s*=\s*"?([\w.:-]{1,40})/i.exec(headerOf(part, "content-type"))?.[1] ?? "utf-8"
    found[type === "text/plain" ? "plain" : "html"].push({ charset: charset.toLowerCase(), data: data.slice(0, PART_MAX_CHARS) })
  }
  return found
}

function decode(bytes: Uint8Array, charset: string, fatal: boolean): string | null {
  try {
    // 切った所で文字が途中になっても、誤りにしない
    return new TextDecoder(charset, { fatal }).decode(bytes, { stream: true })
  } catch {
    return null
  }
}

// data が元の文字コードのままか、UTF-8 に直した値かを、Gmail の文書は書いていない。UTF-8 として読めればそれを使う。
// ISO-2022-JP は7ビットで UTF-8 としても読めるので、切り替えの ESC があれば header の文字コードで読む
function textIn({ data, charset }: Part): string {
  const bytes = Buffer.from(data, "base64url")
  const utf8 = charset.startsWith("iso-2022-") && bytes.includes(0x1b) ? null : decode(bytes, "utf-8", true)
  return utf8 ?? decode(bytes, charset, false) ?? decode(bytes, "utf-8", false) ?? ""
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ", shy: "", zwnj: "", zwj: "",
  hellip: "…", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bull: "•", middot: "·", copy: "©", reg: "®", trade: "™", yen: "¥",
}

function character(code: number): string {
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd"
}

const unescapeHtml = (html: string) =>
  html.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,6}));/gi, (whole, decimal?: string, hex?: string, name?: string) => {
    if (decimal) return character(Number(decimal))
    if (hex) return character(Number.parseInt(hex, 16))
    return name && Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : whole
  })

const HIDDEN = new Set(["script", "style", "title", "template"])
const BLOCKS = new Set(["address", "article", "blockquote", "dd", "div", "dl", "dt", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "li", "main", "ol", "p", "pre", "section", "table", "tr", "ul"])
const BREAKS = new Set(["br", "hr"])
const CELLS = new Set(["td", "th"])

/** SVG の中の <style/> のように中身を持てない要素では、onEndTag が投げる。その要素なら false */
function atEnd(element: { onEndTag(handler: () => void): void }, act: () => void): boolean {
  try {
    element.onEndTag(act)
    return true
  } catch {
    return false
  }
}

async function readHtml(html: string): Promise<MailText> {
  let hidden = 0
  let text = ""
  let truncated = false
  const links: string[] = []
  try {
    const rewriter = new HTMLRewriter()
      .on("*", {
        element(element) {
          const name = element.tagName.toLowerCase()
          if (HIDDEN.has(name)) {
            if (atEnd(element, () => void hidden--)) hidden++
          } else if (BLOCKS.has(name)) {
            text += "\n"
            atEnd(element, () => void (text += "\n"))
          } else if (BREAKS.has(name)) text += "\n"
          else if (CELLS.has(name)) text += " "
          else if (name === "a" && links.length < URLS_MAX) links.push(unescapeHtml(element.getAttribute("href") ?? "").trim())
        },
      })
      .onDocument({
        text(chunk) {
          if (hidden === 0) text += chunk.text
        },
      })
    await rewriter.transform(new Response(html)).arrayBuffer()
  } catch {
    // Workers の HTMLRewriter は、入れ子が深いとメモリの上限で投げる。そこまでに読めた分を使う
    truncated = true
  }
  const plain = unescapeHtml(text)
    .replace(/[^\S\n]+/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
  return { text: plain, truncated, urls: [...links.filter((l) => /^https?:\/\//i.test(l)), ...urlsIn(plain)] }
}

const URL_IN_TEXT = new RegExp(`https?://[A-Za-z0-9\\-._~:/?#\\[\\]@!$&'()*+,;=%]{1,${URL_MAX_CHARS}}`, "g")
const AFTER_URL = ".,;:!?'\")]*_"

function urlsIn(text: string): string[] {
  const urls: string[] = []
  for (const [url] of text.matchAll(URL_IN_TEXT)) {
    if (urls.length === URLS_MAX) break
    let end = url.length
    while (AFTER_URL.includes(url[end - 1])) end--
    urls.push(url.slice(0, end))
  }
  return urls
}

/** 改行とタブのほかの制御文字と、対になっていないサロゲートを残さない */
const tidy = (text: string) =>
  text
    .replace(/\r\n?/g, "\n")
    .replace(/[^\P{Cc}\n\t]/gu, "")
    .replace(/\p{Cs}/gu, "\ufffd")
    .replace(/\n{3,}/g, "\n\n")
    .trim()

function within(text: string, maxBytes: number): { text: string; cut: boolean } {
  const bytes = new TextEncoder().encode(text)
  if (bytes.length <= maxBytes) return { text, cut: false }
  return { text: decode(bytes.subarray(0, maxBytes), "utf-8", true) ?? "", cut: true }
}

export async function mailText(payload: unknown): Promise<MailText> {
  const parts = partsOf(payload)
  const plain = parts.plain.map(textIn).join("\n")
  const html = parts.html.length > 0 ? await readHtml(parts.html.map(textIn).join("\n")) : { text: "", truncated: false, urls: [] }
  const usesHtml = plain.trim() === ""
  const { text, cut } = within(tidy(usesHtml ? html.text : plain), TEXT_MAX_BYTES)
  return {
    text,
    truncated: cut || parts.truncated || (usesHtml && html.truncated),
    urls: [...new Set([...urlsIn(plain), ...html.urls])].slice(0, URLS_MAX),
  }
}
