import { describe, expect, test } from "bun:test"
import { mailText, PARTS_MAX, TEXT_MAX_BYTES, URLS_MAX } from "../../../src/sources/meeting/body"
import type { Part } from "../gmail/fake"

const encode = (text: string | Uint8Array) => Buffer.from(text as string).toString("base64url")
const part = (mimeType: string, text: string | Uint8Array, charset = "UTF-8", over: Partial<Part> = {}): Part => ({ mimeType, filename: "", headers: [{ name: "Content-Type", value: `${mimeType}; charset="${charset}"` }], body: { size: text.length, data: encode(text) }, ...over })
const multi = (mimeType: string, ...parts: Part[]): Part => ({ mimeType, filename: "", headers: [], body: { size: 0 }, parts })
const DOC = "https://docs.google.com/document/d/195j9eDD3ccgjQRttHhJPymLJUCOUjs-jmwTrekvdjFE"

describe("本文の選び方", () => {
  test("text/plain を使い、無いか空白だけなら text/html からタグを除く", async () => {
    const html = part("text/html", "<p>から <b>HTML</b></p>")
    expect(await mailText(multi("multipart/alternative", part("text/plain", "から plain\r\n2行目"), html))).toMatchObject({ text: "から plain\n2行目", truncated: false })
    for (const payload of [html, multi("multipart/alternative", html), multi("multipart/alternative", part("text/plain", " \r\n"), html)]) expect(await mailText(payload)).toMatchObject({ text: "から HTML", truncated: false })
  })

  test("添付と、添付されたメールの中は読まない", async () => {
    const payload = multi(
      "multipart/mixed",
      part("text/plain", "本文"),
      part("text/plain", "添付", "UTF-8", { filename: "notes.txt" }),
      { ...part("text/plain", "名前の無い添付"), headers: [{ name: "Content-Disposition", value: "attachment" }] },
      multi("message/rfc822", part("text/plain", "転送された本文")),
      { mimeType: "application/pdf", filename: "a.pdf", body: { attachmentId: "ANGjdJ8", size: 10 } },
    )
    expect(await mailText(payload)).toEqual({ text: "本文", truncated: false, urls: [] })
  })

  test("本文が応答に入らず attachmentId だけのときは、全部ではないと知らせる", async () => {
    const payload = multi("multipart/mixed", { mimeType: "text/plain", filename: "", body: { attachmentId: "ANGjdJ8", size: 9_000_000 } })
    expect(await mailText(payload)).toEqual({ text: "", truncated: true, urls: [] })
  })
})

describe("HTML", () => {
  test("script、style、コメントを除き、段落と表を分け、実体参照を戻す", async () => {
    const html = `<html><head><title>題</title><style>p{color:red}</style></head><body><!-- 隠し --><h1>要約</h1><p>A &amp; B&nbsp;&#12354;&#x3044;&hellip;</p>次<br>行<script>alert("x</p>")</script><table><tr><td>1</td><td>2</td></tr></table><template>型</template>&unknown; &lt;b&gt;</body></html>`
    expect((await mailText(part("text/html", html))).text).toBe("要約\n\nA & B あい…\n次\n行\n\n1 2\n\n&unknown; <b>")
  })

  test("終わりの無い要素の後も読む", async () => {
    const html = "<p>a</p><svg><style/><title/></svg><p>b</p><svg><p/></svg><style>x</style>c<br/>d"
    expect(await mailText(part("text/html", html))).toEqual({ text: "a\n\nb\n\nc\nd", truncated: false, urls: [] })
  })

  test("リンク先の URL を、text/plain があるときも拾う", async () => {
    const html = part("text/html", `<a href="${DOC}/edit?a=1&amp;b=2">メモを開く</a><a href="javascript:alert(1)">x</a><a>y</a>`)
    const plain = part("text/plain", "メモを開く https://github.com/example/app/issues/12。")
    expect((await mailText(html)).urls).toEqual([`${DOC}/edit?a=1&b=2`])
    expect((await mailText(multi("multipart/alternative", plain, html))).urls).toEqual(["https://github.com/example/app/issues/12", `${DOC}/edit?a=1&b=2`])
  })

  test("URL の後の句読点と括弧を含めない", async () => {
    const text = "(https://example.com/a) [b](https://example.com/b). 「https://example.com/c」を見る <https://example.com/d>, https://example.com/e?x=(1)&y=2、https://example.com/a"
    expect((await mailText(part("text/plain", text))).urls).toEqual(["a", "b", "c", "d", "e?x=(1)&y=2"].map((p) => `https://example.com/${p}`))
  })

  // Workers の HTMLRewriter は、深い入れ子で "The memory limit has been exceeded" を投げる。bun は投げないので、投げる版に差し替える
  test("HTMLRewriter が途中で投げたら、そこまでの本文を使い、全部ではないと知らせる", async () => {
    const scope = globalThis as unknown as { HTMLRewriter: unknown }
    const original = scope.HTMLRewriter
    class Failing {
      #text: (chunk: { text: string }) => void = () => {}
      on() {
        return this
      }
      onDocument(handlers: { text(chunk: { text: string }): void }) {
        this.#text = handlers.text
        return this
      }
      transform(): never {
        this.#text({ text: "途中まで" })
        throw new TypeError("Parser error: The memory limit has been exceeded.")
      }
    }
    try {
      scope.HTMLRewriter = Failing
      expect(await mailText(part("text/html", "<p>x"))).toEqual({ text: "途中まで", truncated: true, urls: [] })
      expect(await mailText(multi("multipart/alternative", part("text/plain", "plain"), part("text/html", "<p>x")))).toMatchObject({ text: "plain", truncated: false })
    } finally {
      scope.HTMLRewriter = original
    }
  })
})

describe("文字コード", () => {
  const JIS = new Uint8Array([0x1b, 0x24, 0x42, 0x46, 0x7c, 0x4b, 0x5c, 0x1b, 0x28, 0x42])
  test.each([
    ["ISO-2022-JP のまま", JIS, "ISO-2022-JP", "日本"],
    ["UTF-8 に直した値と、元の文字コードの header", "日本", "ISO-2022-JP", "日本"],
    ["Shift_JIS のまま", new Uint8Array([0x93, 0xfa, 0x96, 0x7b]), "Shift_JIS", "日本"],
    ["EUC-JP のまま", new Uint8Array([0xc6, 0xfc, 0xcb, 0xdc]), "euc-jp", "日本"],
    ["知らない文字コード", new Uint8Array([0x41, 0xff]), "x-nope", "A\ufffd"],
    ["UTF-7", "A+MEI-", "utf-7", "A+MEI-"],
    ["BOM", "\ufeff日本", "utf-8", "日本"],
  ])("%s を読む", async (_, bytes, charset, expected) => {
    expect((await mailText(part("text/plain", bytes, charset))).text).toBe(expected)
  })
})

describe("敵が書いた本文", () => {
  test("長い本文は UTF-8 で64KBまでにし、文字の途中で切らない", async () => {
    const exact = await mailText(part("text/plain", "a".repeat(TEXT_MAX_BYTES)))
    expect([exact.text.length, exact.truncated]).toEqual([TEXT_MAX_BYTES, false])
    const over = await mailText(part("text/plain", `a${"あ".repeat(40_000)}`))
    expect(over.truncated).toBe(true)
    expect(over.text).not.toContain("\ufffd")
    expect(new TextEncoder().encode(over.text).length).toBeLessThanOrEqual(TEXT_MAX_BYTES)
  })

  test("壊れた base64url からも、投げずに読める所までを返す", async () => {
    for (const data of ["YWJj$$$", "YW Jj\n", "YWJjZ", "YWJj====", "a", "====", "\u0000", "日本語", "YWJj\ud800"]) {
      const { text } = await mailText({ mimeType: "text/plain", body: { data } })
      expect(["abc", ""]).toContain(text.slice(0, 3).replace(/[^abc]/g, ""))
    }
  })

  test("制御文字と、対になっていないサロゲートを残さない", async () => {
    const { text } = await mailText(part("text/html", "a&#0;&#8;&#xD800;&#x110000;b\u0000\u001b[31m\u0085c\td"))
    expect(text).toBe("a\ufffd\ufffd\ufffdb[31mc d")
  })

  test("見えない文字と、向きを変える文字は、消さずに読める", async () => {
    const hidden = "a\u200b\u2060\u202eb\u{e0041}c\u2066"
    expect((await mailText(part("text/plain", hidden))).text).toBe(hidden)
  })

  test("形の違う payload で投げない", async () => {
    const odd = [undefined, null, 1, "x", [], {}, { mimeType: 1 }, { mimeType: "text/plain" }, { mimeType: "text/plain", body: null }, { mimeType: "text/plain", body: { data: 1 } }, { mimeType: "multipart/mixed", parts: [null, 1, [], { mimeType: "text/html", body: [] }] }, { mimeType: "text/plain", headers: [null, { name: 1 }], body: { data: "YQ", attachmentId: 1 } }]
    for (const payload of odd) expect(["", "a"]).toContain((await mailText(payload)).text)
  })

  test("深い multipart と、数の多い部分を、上限で打ち切る", async () => {
    let deep: Part = part("text/plain", "底")
    for (let i = 0; i < 100_000; i++) deep = { mimeType: "multipart/mixed", parts: [deep] }
    expect(await mailText(deep)).toEqual({ text: "", truncated: true, urls: [] })
    const wide = await mailText(multi("multipart/mixed", ...Array.from({ length: PARTS_MAX + 10 }, () => part("text/plain", "x"))))
    expect(wide.truncated).toBe(true)
    expect(wide.text.split("\n")).toHaveLength(PARTS_MAX - 1)
  })

  const slow: [string, string][] = [
    ["閉じない script の繰り返し", "<script".repeat(70_000)],
    ["閉じないタグの繰り返し", "<a href='".repeat(50_000)],
    ["閉じないコメントの繰り返し", "<!--".repeat(120_000)],
    ["深い入れ子", "<div>".repeat(100_000)],
    ["SVG の中の、終わりの無い style", `<svg>${"<style/>".repeat(50_000)}</svg>`],
    ["空白の並び", `${" ".repeat(500_000)}x`],
    ["改行の並び", `${"\n ".repeat(250_000)}x`],
    ["実体参照の始まりの繰り返し", "&#".repeat(250_000)],
    ["句読点だけの URL", `https://a${".".repeat(1_990)}b `.repeat(250)],
    ["短い URL の並び", "https://a/ ".repeat(45_000)],
  ]
  test.each(slow)("%s で、時間がかかりすぎない", async (_, text) => {
    for (const type of ["text/plain", "text/html"]) {
      const started = performance.now()
      const { urls } = await mailText(part(type, text))
      expect(performance.now() - started).toBeLessThan(1_000)
      expect(urls.length).toBeLessThanOrEqual(URLS_MAX)
    }
  })
})
