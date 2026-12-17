import { describe, expect, test } from "bun:test"
import { fillPath, fillSecrets, JSON_DEPTH_MAX, masker, prepare, REQUEST_MAX_BYTES, untrustedHeader } from "../../../src/core/hooks/template"
import type { HttpAction, Scope } from "../../../src/core/hooks/types"
import type { Json } from "../../../src/core/types"

const scopeOf = (after: { [key: string]: Json }): Scope => ({
  event: { id: 7, deduplicationKey: "d-1", after },
  resource: { id: "test:1", title: "いまの題", data: { number: 12 } },
  hook: { id: "h_1", name: "知らせる" },
  execution: { id: "h_1:7" },
})

const action = (over: Partial<HttpAction>): HttpAction => ({ type: "http", target: "notify", method: "POST", path: "/messages", ...over })

const run = (over: Partial<HttpAction>, after: { [key: string]: Json } = {}) => prepare(action(over), scopeOf(after))

function made(over: Partial<HttpAction>, after: { [key: string]: Json } = {}) {
  const result = run(over, after)
  if (!result.ok) throw new Error(result.error)
  return result.request
}

describe("body", () => {
  test("文字列の全体が1つの差し込みなら型を保ち、一部なら文字にする", () => {
    const after = { title: "題", number: 12, off: false, labels: ["a", { b: 1 }] }
    expect(made({ body: { n: "{{event.after.number}}", off: "{{event.after.off}}", list: ["{{event.after.labels}}", "#{{event.after.number}}: {{event.after.title}} {{event.after.labels}}"], same: 1, nil: null } }, after).body).toEqual({
      n: 12,
      off: false,
      list: [["a", { b: 1 }], '#12: 題 ["a",{"b":1}]'],
      same: 1,
      nil: null,
    })
  })

  test("hook、execution、resource の値も差し込める", () => {
    expect(made({ body: "{{hook.id}} {{hook.name}} {{execution.id}} {{resource.title}} {{resource.data.number}}" }).body).toBe("h_1 知らせる h_1:7 いまの題 12")
  })

  test("題に引用符、{{...}}、$& があっても、別の値や形に変わらない", () => {
    for (const title of ['"}, "admin": true, {"', "{{secret.token}}", "{{event.deduplicationKey}}", "$& $1 $$ $`", "</title>\n\\"]) {
      expect(made({ body: { text: "題: {{event.after.title}}", whole: "{{event.after.title}}" } }, { title }).body).toEqual({ text: `題: ${title}`, whole: title })
    }
  })

  test("body の {{secret.…}} は差し込まず、組み立てない", () => {
    expect(run({ body: "{{secret.token}}" })).toEqual({ ok: false, error: "secret.token の値が無い" })
  })

  test("定義の body のキーにある __proto__ は、ただのキーのまま送る", () => {
    const body = JSON.parse('{"__proto__":{"a":"{{event.after.title}}"}}') as Json
    expect(JSON.stringify(made({ body }, { title: "t" }).body)).toBe('{"__proto__":{"a":"t"}}')
  })

  test("body が無ければ null、acceptStatus が無ければ []", () => {
    expect(made({})).toEqual({ target: "notify", method: "POST", path: "/messages", headers: {}, body: null, acceptStatus: [] })
    expect(made({ acceptStatus: [409] }).acceptStatus).toEqual([409])
  })
})

describe("値が無い差し込み", () => {
  test.each(["event.after.missing", "event.after.nothing.x", "event.after.title.length", "event.after.constructor", "event.after.__proto__", "event.constructor.name", "constructor", "resource.detail.labels", "hook.constructor"])(
    "%s は、path、headers、body のどこでも組み立てない",
    (path) => {
      const after = { title: "t", nothing: null }
      const error = `${path} の値が無い`
      expect(run({ path: `/x/{{${path}}}` }, after)).toEqual({ ok: false, error })
      expect(run({ headers: { "x-a": `{{${path}}}` } }, after)).toEqual({ ok: false, error })
      expect(run({ body: { a: `{{${path}}}` } }, after)).toEqual({ ok: false, error })
      expect(run({ body: { a: `x {{${path}}}` } }, after)).toEqual({ ok: false, error })
    },
  )

  test("null は、body の全体なら null のまま、一部なら空の文字列にする。path と headers では組み立てない", () => {
    const after = { nothing: null, list: [null, 1] }
    expect(made({ body: { whole: "{{event.after.nothing}}", part: "本文: {{event.after.nothing}}", list: "{{event.after.list}} {{event.after.list.0}}" } }, after).body).toEqual({ whole: null, part: "本文: ", list: "[null,1] " })
    expect(run({ path: "/x/{{event.after.nothing}}" }, after)).toEqual({ ok: false, error: "event.after.nothing が null" })
    expect(run({ headers: { "x-a": "a{{event.after.nothing}}" } }, after)).toEqual({ ok: false, error: "event.after.nothing が null" })
  })

  test("Resource が無ければ、resource. の値が無い", () => {
    const scope = { ...scopeOf({}), resource: null }
    expect(prepare(action({ body: "{{resource.title}}" }), scope)).toEqual({ ok: false, error: "resource.title の値が無い" })
  })

  test("空の文字列、0、false は値がある", () => {
    expect(made({ body: ["{{event.after.blank}}", "{{event.after.zero}}", "{{event.after.off}}"] }, { blank: "", zero: 0, off: false }).body).toEqual(["", 0, false])
  })
})

describe("path", () => {
  test("差し込む値は encodeURIComponent を通す", () => {
    expect(made({ path: "/repos/{{event.after.repo}}?q={{event.after.q}}" }, { repo: "example/app", q: "a&b=c#d 題" }).path).toBe("/repos/example%2Fapp?q=a%26b%3Dc%23d%20%E9%A1%8C")
  })

  test.each([
    ["/a/{{event.after.x}}/b", ".."],
    ["/a/{{event.after.x}}", ".."],
    ["/a/.{{event.after.x}}/b", "."],
    ["/a/%2e{{event.after.x}}/b", "."],
    ["/a/{{event.after.x}}%2E/b", "."],
    ["/a/{{event.after.x}}/b", "."],
    ["/{{event.after.x}}/evil.example.com", ""],
    ["{{event.after.x}}", "https://evil.example.com/"],
    ["/a/{{event.after.x}}", "\ud800"],
  ])("%s に %j を差し込むと組み立てない", (path, x) => {
    expect(run({ path }, { x }).ok).toBe(false)
  })

  test("組み立てた path は、どの値でも origin を変えず、区切りを増やさない", () => {
    for (const x of ["//evil.example.com", "\\\\evil.example.com", "@evil.example.com", "a/../../b", "%2e%2e", "?a=1#b", "\t/\n/", "..;"]) {
      const { path } = made({ path: "/runs/{{event.after.x}}/end" }, { x })
      const url = new URL(path, "https://notify.example.com")
      expect(url.origin).toBe("https://notify.example.com")
      expect(url.pathname).toBe(path)
      expect(path.split("/").length).toBe(4)
      expect(url.search + url.hash).toBe("")
    }
  })

  test("secret の文字は、送る直前まで目印のまま残す", () => {
    expect(made({ path: "/hooks/{{secret.id}}/{{event.after.x}}/{{secret.token}}?to={{secret.id}}" }, { x: "a/b" }).path).toBe("/hooks/{{secret.id}}/a%2Fb/{{secret.token}}?to={{secret.id}}")
  })

  test("外の値を差し込んだ path に、書き手が書いていない秘密の値は入らない", () => {
    const pieces = ["", "{", "{{", "}", "}}", "secret.token", "{secret.token}}", "{{secret.token}}", "{{secret.", "a"]
    let assembled = 0
    for (const a of pieces)
      for (const b of pieces)
        for (const path of ["/x/{{event.after.a}}{{event.after.b}}", "/x/{{{event.after.a}}secret.token}}{{event.after.b}}", "/x/{{{event.after.a}}{secret.token}}{{event.after.b}}"]) {
          const result = run({ path }, { a, b })
          if (!result.ok) continue
          assembled += 1
          expect(JSON.stringify(fillPath(result.request.path, { token: "S3CRET" }))).not.toContain("S3CRET")
        }
    expect(assembled).toBeGreaterThan(0)
  })

  test("クエリの .. は区切りではないので通す", () => {
    expect(made({ path: "/search?q={{event.after.x}}/../" }, { x: ".." }).path).toBe("/search?q=../../")
  })
})

describe("headers", () => {
  test("差し込み、secret の文字はそのまま残す", () => {
    expect(made({ headers: { authorization: "Bearer {{secret.token}}", "x-title": "t={{event.after.title}}" } }, { title: "abc" }).headers).toEqual({ authorization: "Bearer {{secret.token}}", "x-title": "t=abc" })
  })

  test.each(["a\r\nx-evil: 1", "a\nb", "a\u0000b", "a\tb", "a\u007f"])("値に %j があれば組み立てない", (title) => {
    expect(run({ headers: { "x-title": "{{event.after.title}}" } }, { title }).ok).toBe(false)
  })

  test.each([
    ["{{event.after.a}}", { a: "{{secret.token}}" }],
    ["{{event.after.a}}", { a: "x {{ y" }],
    ["{{event.after.a}}{{event.after.b}}", { a: "{", b: "{secret.token}}" }],
    ["{{event.after.a}}{secret.token}}", { a: "{" }],
    ["{{{event.after.a}}", { a: "{secret.token}}" }],
    ["{{event.after.a}}{{event.after.b}}", { a: "{{secret.", b: "token}}" }],
    ["{{event.after.a}}", { a: { b: { c: "{{secret.token}}" } } }],
  ] as [string, { [key: string]: Json }][])("%s に %j を差し込んで {{ ができるなら組み立てない", (text, after) => {
    const result = run({ headers: { "x-title": text } }, after)
    expect(result).toEqual({ ok: false, error: "headers.x-title: 差し込む値に {{ がある" })
  })

  test("外の値を差し込んだ header に、書き手が書いていない秘密の値は入らない", () => {
    const pieces = ["{", "{{", "}", "}}", "secret.token", "{secret.token}}", "{{secret.token}}", "{{secret.", "a"]
    let assembled = 0
    for (const a of pieces)
      for (const b of pieces) {
        const result = run({ headers: { "x-title": "{{event.after.a}}{{event.after.b}}", "x-mixed": "{{{event.after.a}}secret.token}}{{event.after.b}}" } }, { a, b })
        if (!result.ok) continue
        assembled += 1
        const filled = fillSecrets(result.request.headers, { token: "S3CRET" })
        expect(JSON.stringify(filled)).not.toContain("S3CRET")
      }
    expect(assembled).toBeGreaterThan(0)
  })

  test("値の { の後に書き手の secret が続いても、秘密の値は1回だけ入る", () => {
    const { headers } = made({ headers: { "x-a": "{{event.after.a}}{{secret.token}}" } }, { a: "{x" })
    expect(fillSecrets(headers, { token: "T" })).toEqual({ ok: true, headers: { "x-a": "{xT" } })
  })
})

describe("大きさ", () => {
  test("64KB までは組み立て、超えたら組み立てない", () => {
    const empty = JSON.stringify(made({ body: "{{event.after.x}}" }, { x: "" })).length
    expect(run({ body: "{{event.after.x}}" }, { x: "a".repeat(REQUEST_MAX_BYTES - empty) }).ok).toBe(true)
    expect(run({ body: "{{event.after.x}}" }, { x: "a".repeat(REQUEST_MAX_BYTES - empty + 1) }).ok).toBe(false)
    expect(run({ body: "{{event.after.x}}" }, { x: "題".repeat(REQUEST_MAX_BYTES / 3) }).ok).toBe(false)
  })

  test("深すぎる値は、例外を投げずに組み立てないで終える", () => {
    const x = JSON.parse(`${"[".repeat(200_000)}${"]".repeat(200_000)}`) as Json
    expect(run({ body: { x: "{{event.after.x}}" } }, { x }).ok).toBe(false)
  })

  const nested = (levels: number) => JSON.parse(`${"[".repeat(levels)}${"]".repeat(levels)}`) as Json

  test("要求の全体の入れ子が JSON_DEPTH_MAX 段までなら組み立て、1段でも超えたら深すぎるとして組み立てない", () => {
    const bodyAtLimit = JSON_DEPTH_MAX - 1
    expect(run({ body: "{{event.after.x}}" }, { x: nested(bodyAtLimit) }).ok).toBe(true)
    expect(run({ body: "{{event.after.x}}" }, { x: nested(bodyAtLimit + 1) })).toEqual({ ok: false, error: `組み立てた要求の入れ子が ${JSON_DEPTH_MAX} 段を超える` })
  })

  test.each([["body の一部", { body: "a {{event.after.x}}" }], ["headers", { headers: { x: "{{event.after.x}}" } }], ["path", { path: "/{{event.after.x}}" }]] as const)(
    "%s に文字にして差し込む値は、入れ子が JSON_DEPTH_MAX 段までなら組み立て、1段でも超えたら深すぎるとして組み立てない",
    (_, over) => {
      expect(run(over, { x: nested(JSON_DEPTH_MAX) }).ok).toBe(true)
      expect(run(over, { x: nested(JSON_DEPTH_MAX + 1) })).toEqual({ ok: false, error: `差し込む値の入れ子が ${JSON_DEPTH_MAX} 段を超える` })
    },
  )
})

describe("未信頼の値を差し込んだ位置", () => {
  const marks = (body: Json, untrusted: string[], after: { [key: string]: Json } = { title: "題", number: 1, user: { login: "a", bio: "b" } }) => {
    const result = prepare(action({ body, path: "/{{event.after.number}}", headers: { x: "{{event.after.number}}" } }), scopeOf(after), untrusted)
    if (!result.ok) throw new Error(result.error)
    return result.request.untrusted
  }

  test("差し込んだ文字列の位置を JSON Pointer で返す。一部だけの差し込みも、配列の中も入る", () => {
    const body = { text: "題: {{event.after.title}}", safe: "{{event.after.number}}", list: ["固定", "{{event.after.title}}", { "a/b~c": "{{event.after.title}}" }], n: 1, nil: null }
    expect(marks(body, ["event.after.title"])).toEqual(["/text", "/list/1", "/list/2/a~1b~0c"])
  })

  test("未信頼の値を含む木ごとの差し込みも、未信頼の木の中の差し込みも入る", () => {
    expect(marks({ a: "{{event.after}}", b: "{{event.after.user}}", c: "{{event.after.user.login}}", d: "{{event.after.number}}" }, ["event.after.user.bio"])).toEqual(["/a", "/b"])
    expect(marks({ a: "{{event.after.user.login}}", b: "{{event.after.number}}" }, ["event.after.user"])).toEqual(["/a"])
  })

  test("名前の途中までが同じ path には付けない", () => {
    expect(marks({ a: "{{event.after.title}}", b: "{{event.after.titles}}" }, ["event.after.title"], { title: "x", titles: "y", number: 1 })).toEqual(["/a"])
  })

  test("body の全体が1つの差し込みなら、全体を指す空の Pointer になる", () => {
    expect(marks("{{event.after.title}}", ["event.after.title"])).toEqual([""])
  })

  test("path と headers に差し込んだ値は入れない。1つも無ければキーを作らない", () => {
    const request = prepare(action({ path: "/{{event.after.title}}", headers: { x: "{{event.after.title}}" }, body: { a: 1 } }), scopeOf({ title: "t" }), ["event.after.title"])
    expect(request).toEqual({ ok: true, request: { target: "notify", method: "POST", path: "/t", headers: { x: "t" }, body: { a: 1 }, acceptStatus: [] } })
  })

  test("印の分は、要求の大きさの上限に数えない", () => {
    const body = { a: "{{event.after.title}}" }
    const size = JSON.stringify(made({ body }, { title: "" })).length
    const title = "a".repeat(REQUEST_MAX_BYTES - size)
    expect(prepare(action({ body }), scopeOf({ title }), ["event.after.title"])).toMatchObject({ ok: true, request: { untrusted: ["/a"] } })
    expect(prepare(action({ body }), scopeOf({ title: `${title}a` }), [])).toMatchObject({ ok: false })
  })

  test("header は、段ごとに encodeURIComponent を通してから , でつなぐ。どのキーでも ASCII になる", () => {
    expect(untrustedHeader(["/text", "/context/transcript"])).toBe("/text,/context/transcript")
    expect(untrustedHeader(["/a,b/c~1d~0e", "/本文/0", "/a\r\nx: 1"])).toBe("/a%2Cb/c~1d~0e,/%E6%9C%AC%E6%96%87/0,/a%0D%0Ax%3A%201")
    expect(untrustedHeader(["/\ud800"])).toBe("/%EF%BF%BD")
    expect(untrustedHeader([""])).toBe("")
  })
})

describe("fillSecrets", () => {
  test("名前の値を入れ、入れた値は読み直さない", () => {
    expect(fillSecrets({ a: "Bearer {{secret.token}}", b: "{{secret.id-1}}:{{secret.token}}" }, { token: "$&{{secret.id-1}}", "id-1": "i" })).toEqual({
      ok: true,
      headers: { a: "Bearer $&{{secret.id-1}}", b: "i:$&{{secret.id-1}}" },
    })
  })

  test("無い名前を全部返す。継承した名前も無い", () => {
    expect(fillSecrets({ a: "{{secret.x}} {{secret.constructor}} {{secret.x}}", b: "{{secret.__proto__}}", c: "{{secret.token}}" }, { token: "t" })).toEqual({ ok: false, missing: ["x", "constructor", "__proto__"] })
  })
})

describe("fillPath", () => {
  const ORIGIN = "https://notify.example.com"

  test("名前の値を入れ、入れた値は読み直さない", () => {
    expect(fillPath("/api/{{secret.id-1}}/{{secret.token}}/{{secret.id-1}}", { token: "a-B_9", "id-1": "12" })).toEqual({ ok: true, path: "/api/12/a-B_9/12" })
    expect(fillPath("/messages", {})).toEqual({ ok: true, path: "/messages" })
  })

  test("無い名前を全部返す。継承した名前も無い", () => {
    expect(fillPath("/{{secret.x}}/{{secret.constructor}}/{{secret.x}}/{{secret.token}}", { token: "t" })).toEqual({ ok: false, missing: ["x", "constructor"], refused: [] })
  })

  test("許す文字は、URL の解析を通しても、JSON と URL に書いても形が変わらない", () => {
    const printable = Array.from({ length: 0x7f - 0x20 }, (_, i) => String.fromCharCode(0x20 + i))
    const allowed = printable.filter((char) => fillPath("/a/{{secret.x}}/b?c={{secret.x}}", { x: `1${char}2` }).ok)
    expect(allowed.join("")).toBe("-.0123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz~")
    const value = allowed.join("")
    const filled = fillPath("/a/{{secret.x}}/b?c={{secret.x}}", { x: value })
    if (!filled.ok) throw new Error("入らない")
    const url = new URL(filled.path, ORIGIN)
    expect([url.origin, url.pathname, url.search, url.hash]).toEqual([ORIGIN, `/a/${value}/b`, `?c=${value}`, ""])
    const mask = masker({ notify: { x: value } })
    for (const text of [url.href, JSON.stringify(url.href), encodeURIComponent(url.href)]) expect(mask(text)).not.toContain("ABC")
  })

  test.each(["a/b", "//evil.example.com", "\\\\evil.example.com", "a?b=1", "a#b", "a%2fb", "%2e%2e", "..", "a..b", "a b", "a\tb", "a\nb", "a\u0000b", "a\u007f", "a&b=1", "a@b", "{a}", "値", ""])("値 %j は入れない。返すのは名前だけ", (x) => {
    expect(fillPath("/hooks/{{secret.x}}/send", { x })).toEqual({ ok: false, missing: [], refused: ["x"] })
  })

  test.each([
    ["/a/{{secret.x}}/b", "."],
    ["/a/.{{secret.x}}/b", "."],
    ["/a/{{secret.x}}{{secret.x}}/b", "."],
    ["/a/%2{{secret.x}}./b", "e"],
    ["/a/{{secret.x}}", "."],
  ])("%s に %j を入れて . や .. の区切りができるなら入れない", (path, x) => {
    expect(fillPath(path, { x })).toEqual({ ok: false, missing: [], refused: ["x"] })
  })
})
