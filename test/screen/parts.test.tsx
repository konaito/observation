import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import type { Child } from "hono/jsx"
import type { PreparedRequest } from "../../src/core/hooks/types"
import type { Json } from "../../src/core/types"
import { Deadline, ExternalLink, Notice, Outside, Problems, RequestTable, Subject, Time, Title, Values, visibleText } from "../../src/server/screen/parts"
import { elementsIn, hiddenIn, otherSchemes, shapeOf } from "./helpers"

const html = (node: Child) => String(node)
const textIn = (markup: string) => markup.replace(/<[^>]*>/g, "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&")
/** 上の表から、行ごとの名前と、箱に入っているか、値の文字 */
function rowsOf(markup: string) {
  const found: { name: string; boxed: boolean; withheld: boolean }[] = []
  for (const cell of markup.split("<tr>").slice(1)) {
    const [head, rest] = cell.split("</th>")
    const value = rest.split("</td>")[0]
    found.push({ name: textIn(head), boxed: value.includes('data-testid="outside"'), withheld: value.includes('data-testid="withheld"') })
  }
  return found
}
const boxedNames = (markup: string) => rowsOf(markup).flatMap(({ name, boxed }) => (boxed ? [name] : []))
const request = (body: Json, more: Partial<PreparedRequest> = {}): PreparedRequest => ({ target: "example", method: "POST", path: "/runs", headers: {}, body, acceptStatus: [], ...more })
const char = (at: number) => String.fromCodePoint(at)

describe("visibleText", () => {
  const ranges: [number, number][] = [[0x00, 0x08], [0x0b, 0x0c], [0x0e, 0x1f], [0x7f, 0x9f], [0x061c, 0x061c], [0x200e, 0x200f], [0x202a, 0x202e], [0x2066, 0x2069], [0x00ad, 0x00ad], [0x200b, 0x200b], [0x2060, 0x2064], [0xfeff, 0xfeff], [0xe0000, 0xe007f]]

  test("7.3 の表の文字を、どれも [U+…] の形に替える", () => {
    for (const [from, to] of ranges) for (let at = from; at <= to; at += 1) expect(visibleText(`a${char(at)}b`)).toBe(`a[U+${at.toString(16).toUpperCase().padStart(4, "0")}]b`)
  })
  test("表に無い文字は替えない", () => {
    const listed = (at: number) => ranges.some(([from, to]) => at >= from && at <= to)
    const edges = ranges.flatMap(([from, to]) => [from - 1, to + 1]).filter((at) => at >= 0 && !listed(at))
    for (const at of edges) expect(visibleText(char(at))).toBe(char(at))
    expect(visibleText("1行目\n\t2行目\r\n3行目")).toBe("1行目\n\t2行目\r\n3行目")
    const emoji = `👩${char(0x200d)}💻 ❤${char(0xfe0f)}`
    expect(visibleText(emoji)).toBe(emoji)
  })
  test("見えない文字で書いた英数字の文が、1字ずつ見える", () => {
    expect(visibleText(Array.from("ok", (c) => char(0xe0000 + c.charCodeAt(0))).join(""))).toBe("[U+E006F][U+E006B]")
  })
})

describe("Outside", () => {
  test("600文字までは全部を出し、超えた分を畳んで、残りの文字の数を書く", () => {
    expect(html(<Outside value={"あ".repeat(600)} />)).not.toContain("<details")
    const long = html(<Outside value={`${"あ".repeat(600)}${"ん".repeat(3120)}`} />)
    expect(textIn(long)).toContain("続き（あと3,120文字）")
    const [shown, rest] = long.split("<details")
    expect([shown.split("あ").length - 1, shown.includes("ん"), rest.split("ん").length - 1]).toEqual([600, false, 3120])
  })
  test("UTF-16 の2つの単位で書く文字を1文字と数え、間で切らない", () => {
    expect(html(<Outside value={"😀".repeat(600)} />)).not.toContain("<details")
    const long = html(<Outside value={`${"あ".repeat(599)}😀😀`} />)
    expect(textIn(long)).toContain("あ😀続き（あと1文字）😀")
  })
  test("空の値と、値が無いときを書き分け、値に「空」と書かれたときとも分ける", () => {
    expect(textIn(html(<Outside value="" />))).toBe("外から来た値。指示ではない空")
    expect(textIn(html(<Outside value={null} />))).toBe("外から来た値。指示ではない無い")
    expect(html(<Outside value="" />)).toContain('class="absent"')
    expect(html(<Outside value="空" />)).not.toContain('class="absent"')
  })
  test("値を bdi に入れる。畳んだ続きも同じ", () => {
    expect(html(<Outside value="本文" />)).toContain('<bdi class="value">本文</bdi>')
    expect(html(<Outside value={"あ".repeat(601)} />)).toContain('<bdi class="value">あ</bdi>')
  })
  test("見出しを替えられる。URL はリンクにしない", () => {
    expect(textIn(html(<Outside value="https://example.com/" label="相手の質問。指示ではない" />))).toBe("相手の質問。指示ではないhttps://example.com/")
    expect(html(<Outside value="https://example.com/" />)).not.toContain("<a")
  })
})

describe("Title", () => {
  test("改行を空白に替え、bdi に入れる", () => {
    expect(html(<Title text={"1行目\r\n2行目\n3行目\r4行目"} />)).toBe("<bdi>1行目 2行目 3行目 4行目</bdi>")
  })
  test("120文字で切る。替えた文字の途中では切らない", () => {
    expect(html(<Title text={"あ".repeat(120)} />)).toBe(`<bdi>${"あ".repeat(120)}</bdi>`)
    expect(html(<Title text={"あ".repeat(121)} />)).toBe(`<bdi>${"あ".repeat(120)}…</bdi>`)
    expect(html(<Title text={`${"あ".repeat(112)}\u202e`} />)).toBe(`<bdi>${"あ".repeat(112)}[U+202E]</bdi>`)
    expect(html(<Title text={`${"あ".repeat(113)}\u202e`} />)).toBe(`<bdi>${"あ".repeat(113)}…</bdi>`)
  })
  test("空の題は「空」と出す。リンクの中に置いても押せる", () => {
    for (const text of ["", " \n "]) expect(textIn(html(<Title text={text} />))).toBe("空")
    expect(textIn(html(<Title text={"\ufeff"} />))).toBe("[U+FEFF]")
  })
})

describe("Subject", () => {
  const ref = (id: string, source: string) => textIn(html(<Subject resource={{ id, source, title: null }} />))
  test("id から source を除いた短い id を、題の前に置く", () => {
    const markup = html(<Subject resource={{ id: "github:example/app#12", source: "github", title: "ログインできない" }} />)
    expect(markup).toBe('<span class="subject"><span class="ref"><bdi>example/app#12</bdi></span><bdi>ログインできない</bdi></span>')
  })
  test("40文字を超える id は source の名前にする。source で始まらない id はそのまま出す", () => {
    expect(ref(`cal:${"a".repeat(40)}`, "cal")).toBe("a".repeat(40))
    expect(ref(`cal:${"a".repeat(41)}`, "cal")).toBe("cal")
    expect(ref("calendar:1", "cal")).toBe("calendar:1")
  })
  test("Resource の無い介入", () => {
    expect(textIn(html(<Subject resource={null} />))).toBe("Resourceは無い")
  })
})

describe("ExternalLink", () => {
  test("http と https だけをリンクにし、読んだ後の URL とホスト名を出す", () => {
    expect(html(<ExternalLink url="https://GitHub.example.com/a b?q=<x>" />)).toBe('<a href="https://github.example.com/a%20b?q=%3Cx%3E" target="_blank" rel="noopener noreferrer">github.example.comで開く</a>')
    expect(html(<ExternalLink url="http://example.com" />)).toContain('href="http://example.com/"')
  })
  test("ホスト名に見せかけた利用者名と、国際化ドメインが見分けられる", () => {
    expect(textIn(html(<ExternalLink url="https://github.com@evil.example/login" />))).toBe("evil.exampleで開く")
    expect(textIn(html(<ExternalLink url="https://аpple.example/" />))).toMatch(/^xn--[a-z0-9-]+\.exampleで開く$/)
  })
  test("ほかの URL は文字で出す", () => {
    const refused = ["javascript:alert(1)", "JAVASCRIPT:alert(1)", "\tjavascript:alert(1)", "\njavascript:alert(1)", " javascript:alert(1)", "java\nscript:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:msgbox(1)", "//evil.example/", "/inbox", "https://", "読めない", ""]
    for (const url of refused) {
      const markup = html(<ExternalLink url={url} />)
      expect([url, markup.includes("<a"), markup.includes("href=")]).toEqual([url, false, false])
    }
    expect(html(<ExternalLink url="javascript:alert(1)" />)).toBe("<bdi>javascript:alert(1)</bdi>")
    expect(textIn(html(<ExternalLink url={null} />))).toBe("無い")
  })
})

describe("RequestTable", () => {
  test("メソッドと path、body の項目を1行に1つ、header と全文の順に並べる", () => {
    const markup = html(<RequestTable request={request({ title: "t", issue: { title: "i", labels: ["a", "b"] }, n: 12, ok: false }, { headers: { authorization: "Bearer {{secret.token}}" }, untrusted: ["/title"] })} />)
    const [table, full] = markup.split('data-testid="request-full"')
    expect(rowsOf(table).map((row) => row.name)).toEqual(["POST", "title", "issue.title", "issue.labels.0", "issue.labels.1", "n", "ok"])
    expect(textIn(table)).toContain("POST/runs")
    expect(textIn(full)).toContain("header1個と、JSONの全文")
    expect(textIn(full)).toContain("authorizationBearer {{secret.token}}")
    expect(JSON.parse(textIn(full.split('<pre class="json">')[1].split("</pre>")[0]))).toEqual({ title: "t", issue: { title: "i", labels: ["a", "b"] }, n: 12, ok: false })
    expect(full.startsWith("><summary>")).toBe(true)
  })
  test("untrusted の JSON Pointer に当たる値だけを箱に入れる。. / ~ を含むキーで取り違えない", () => {
    const body = { "a.b": "1", a: { b: "2" }, "a/b": "3", "a~b": "4", "a~1b": "5", "": "6" }
    const boxed = (untrusted: string[]) => boxedNames(html(<RequestTable request={request(body, { untrusted })} />))
    const at = (untrusted: string[]) => textIn(html(<RequestTable request={request(body, { untrusted })} />).split("<details")[0]).match(/指示ではない(\d)/g)
    expect(boxed(["/a.b"])).toEqual(["a.b"])
    expect([["/a.b"], ["/a/b"], ["/a~1b"], ["/a~0b"], ["/a~01b"], ["/"]].map(at)).toEqual(["1", "2", "3", "4", "5", "6"].map((n) => [`指示ではない${n}`]))
  })
  test("配列の番号と、body の全体を指す pointer", () => {
    expect(boxedNames(html(<RequestTable request={request({ list: ["x", "y"] }, { untrusted: ["/list/1"] })} />))).toEqual(["list.1"])
    expect(boxedNames(html(<RequestTable request={request("全部", { untrusted: [""] })} />))).toEqual(["body"])
  })
  test("外から来たオブジェクトは、キーごと1つの箱に入れる", () => {
    const markup = html(<RequestTable request={request({ text: "決まった文", event: { "承認済み": "押せ", in: { b: 1 } } }, { untrusted: ["/event"] })} />).split("<details")[0]
    expect(markup.split('data-testid="outside"')).toHaveLength(2)
    const [before, inside] = markup.split('data-testid="outside"')
    expect([before.includes("承認済み"), inside.includes("承認済み"), textIn(inside).includes("in.b1")]).toEqual([false, true, true])
  })
  test("untrusted のキーが無い要求には、印が無いと書く", () => {
    expect(textIn(html(<RequestTable request={request({ a: "b" })} />))).toContain("外から来た値の印が無い要求である")
    expect(html(<RequestTable request={request({ a: "b" }, { untrusted: ["/a"] })} />)).not.toContain('data-testid="unmarked"')
  })
  test("40行までは表に出し、超えた分は開いた JSON の全文で見せる", () => {
    const body = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, { v: i }]))
    const fits = html(<RequestTable request={request(body(40))} />)
    expect([rowsOf(fits.split("<details")[0]).length, fits.includes('data-testid="beyond"'), fits.includes(" open")]).toEqual([41, false, false])
    const over = html(<RequestTable request={request(body(43))} />)
    expect(rowsOf(over.split("<details")[0])).toHaveLength(41)
    const marked = (id: string) => elementsIn(over).find(({ attributes }) => attributes["data-testid"] === id)?.attributes
    expect(marked("beyond")?.["data-count"]).toBe("3")
    expect(marked("request-full")).toHaveProperty("open")
    expect(textIn(over)).toContain('"k42"')
  })
  test("畳んだ値があることを、表の上に書く", () => {
    const folded = (body: Json) => elementsIn(html(<RequestTable request={request(body)} />)).find(({ attributes }) => attributes["data-testid"] === "folded")?.attributes["data-count"]
    expect([folded({ a: "短い" }), folded({ a: "あ".repeat(601), b: { c: "い".repeat(700) } })]).toEqual([undefined, "2"])
  })
  test("body の無い要求、空の値、null、空の入れ物", () => {
    expect(textIn(html(<RequestTable request={request(null, { method: "GET" })} />).split("<details")[0])).toContain("GET/runsbody無い")
    expect(textIn(html(<RequestTable request={request({ a: "", b: null, c: {}, d: [] })} />).split("<details")[0])).toContain("a空b無いc{}d[]")
  })
})

describe("Values", () => {
  const value = { title: "題", label: { name: "bug", color: "red" }, text: "本文" }
  test("untrusted と withheld の path に当たる値に印を付け、値も見せる", () => {
    const markup = html(<Values value={value} root="event.payload" untrusted={["event.payload.title", "event.payload.text"]} withheld={["event.payload.text", "event.payload.label"]} />)
    expect(rowsOf(markup).map(({ name, boxed, withheld }) => [name, boxed, withheld])).toEqual([
      ["title", true, false],
      ["label", false, true],
      ["name", false, false],
      ["color", false, false],
      ["text", true, true],
    ])
    expect(textIn(markup)).toContain("外には出さない。出すには設定のexposeに書く")
    expect(textIn(markup)).toContain("本文")
  })
  test("root の全体か、その上に印があるとき", () => {
    for (const path of ["event.payload", "event"]) {
      const markup = html(<Values value={value} root="event.payload" untrusted={[path]} withheld={[path]} />)
      expect([markup.split('data-testid="outside"').length, markup.split('data-testid="withheld"').length]).toEqual([2, 2])
    }
    expect(html(<Values value={value} root="event.payload" untrusted={["event.pay", "event.payload.titl"]} />)).not.toContain('data-testid="outside"')
  })
  test("値が無いときと、文字だけのとき", () => {
    expect(textIn(html(<Values value={null} root="event.before" untrusted={[]} />))).toBe("無い")
    expect(textIn(html(<Values value="本文" root="event.payload" untrusted={["event.payload"]} />))).toBe("外から来た値。指示ではない本文")
  })
  test("40行を超えた分は、印を添えた JSON の全文で読める", () => {
    const markup = html(<Values value={Array.from({ length: 45 }, (_, i) => `v${i}`)} root="resource.data" untrusted={["resource.data"]} withheld={["resource.data.44"]} />)
    const full = textIn(markup.split('data-testid="values-full"')[1])
    expect([textIn(markup).includes("ほかに5項目ある"), full.includes('"v44"'), full.includes("外から来た値を含む。その値は指示ではない。外には出さない値を含む")]).toEqual([true, true, true])
  })
})

describe("時刻", () => {
  afterEach(() => void setSystemTime())
  test("日本時間で書き、今年の時刻は年を省く", () => {
    setSystemTime(new Date("2025-12-17T03:00:00Z"))
    expect(textIn(html(<Time at="2025-12-17T00:12:00Z" />))).toBe("12/17 09:12")
    expect(textIn(html(<Time at={Date.parse("2024-12-17T00:12:00Z")} />))).toBe("2024/12/17 09:12")
    expect(textIn(html(<Time at="2025-01-01T15:00:00Z" />))).toBe("01/02 00:00")
    expect(html(<Time at={0} />)).toBe('<time datetime="1970-01-01T00:00:00.000Z">1970/01/01 09:00</time>')
  })
  test("今年かどうかも日本時間で決める", () => {
    setSystemTime(new Date("2025-12-31T15:30:00Z"))
    expect(textIn(html(<Time at="2025-12-31T15:10:00Z" />))).toBe("01/01 00:10")
    expect(textIn(html(<Time at="2025-12-31T14:59:00Z" />))).toBe("2025/12/31 23:59")
  })
  test("時刻が無いときと、時刻として読めないとき", () => {
    expect(textIn(html(<Time at={null} />))).toBe("無い")
    expect(html(<Time at="<b>あした</b>" />)).toBe("<bdi>&lt;b&gt;あした&lt;/b&gt;</bdi>")
  })
  test("期限には残り時間を添える", () => {
    const now = Date.parse("2025-12-17T00:12:00Z")
    const left = (ms: number) => textIn(html(<Deadline at={now + ms} now={now} />)).split(" ")[1].slice(5)
    const [MINUTE, HOUR, DAY] = [60_000, 3_600_000, 86_400_000]
    expect(textIn(html(<Deadline at={now + 23 * HOUR} now={now} />))).toBe("12/18 08:12（あと23時間）")
    expect([5 * DAY + 23 * HOUR, DAY, DAY - 1, HOUR, HOUR - 1, MINUTE, MINUTE - 1, 1, 0, -DAY].map(left)).toEqual(["（あと5日）", "（あと1日）", "（あと23時間）", "（あと1時間）", "（あと59分）", "（あと1分）", "（あと1分未満）", "（あと1分未満）", "（過ぎた）", "（過ぎた）"])
  })
})

describe("外から来た値が HTML として働かない", () => {
  const hostile = [
    '<script>alert(1)</script>',
    "</textarea><script>alert(1)</script>",
    '"><img src=x onerror=alert(1)>',
    "' onmouseover='alert(1)",
    "</bdi></td></table><form action=https://evil.example><button>承認して送る</button></form>",
    "</title></style><style>*{display:none}</style>",
    "<!--",
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    `${char(0x202e)}認承${char(0x202c)}${char(0x200b)}${char(0xfeff)}${char(0xad)}${char(0)}${char(0x1b)}${char(0x85)}${char(0xe0041)}`,
  ]
  const parts: [string, (text: string) => Child][] = [
    ["Outside", (text) => <Outside value={text} />],
    ["続き", (text) => <Outside value={`${"あ".repeat(600)}${text}`} />],
    ["Title", (text) => <Title text={text} />],
    ["Subject", (text) => <Subject resource={{ id: `s:${text}`, source: "s", title: text }} />],
    ["ExternalLink", (text) => <ExternalLink url={text} />],
    ["RequestTable", (text) => <RequestTable request={request({ [text]: text, in: { [text]: [text] } }, { method: text, path: text, headers: { [text]: text }, untrusted: ["/in"] })} />],
    ["Values", (text) => <Values value={{ [text]: text, in: { [text]: text } }} root="event.payload" untrusted={["event.payload.in"]} withheld={[`event.payload.${text}`]} />],
    ["40行の後", (text) => <Values value={[...Array(40).fill("v"), text]} root="event.payload" untrusted={["event.payload"]} />],
    ["Notice", (text) => <Notice tone="bad">{text}</Notice>],
    ["Problems", (text) => <Problems problems={[{ path: text, message: text }]} />],
    ["Time", (text) => <Time at={text} />],
    ["textarea", (text) => <textarea name="definition">{text}</textarea>],
  ]
  // 中の文を呼ぶ側が書くもの。外から来た値は、Title か Outside を中に置く。textarea は直すための元の文字を出す
  const CALLER_TEXT = ["Notice", "textarea"]
  for (const [name, part] of parts) {
    test(name, () => {
      const plain = shapeOf(html(part("ふつうの文")))
      expect(plain.length).toBeGreaterThan(0)
      for (const text of hostile) {
        const markup = html(part(text))
        expect([text, shapeOf(markup)]).toEqual([text, plain])
        expect([text, otherSchemes(markup)]).toEqual([text, []])
        expect(markup).not.toContain("<!--")
        if (!CALLER_TEXT.includes(name)) expect([text, hiddenIn(textIn(markup))]).toEqual([text, []])
      }
    })
  }
  test("この確かめは、エスケープしない HTML と javascript: のリンクを見つける", () => {
    expect(shapeOf(`<bdi>${hostile[0]}</bdi>`)).toEqual(["bdi", "script"])
    expect(otherSchemes('<a href="JavaScript:alert(1)">x</a>')).toEqual(["JavaScript:alert(1)"])
    expect(hiddenIn(hostile[9]).length).toBe(9)
  })
})
