import { describe, expect, test } from "bun:test"
import { type Boundaries, type Boundary, exposeScope, type FieldRule, withheldReason } from "../../src/core/boundary"
import type { Scope } from "../../src/core/hooks/types"
import type { Json } from "../../src/core/types"

const shown = (path: string): FieldRule => ({ path, exposed: true, untrusted: false })
const hidden = (path: string): FieldRule => ({ path, exposed: false, untrusted: false })
const hiddenUntrusted = (path: string): FieldRule => ({ path, exposed: false, untrusted: true })
const shownUntrusted = (path: string): FieldRule => ({ path, exposed: true, untrusted: true })
const boundary = (rules: FieldRule[], ...expose: string[]): Boundary => ({ rules, expose })

const scopeOf = (event: { [key: string]: Json } = {}, resource: { [key: string]: Json } | null = null): Scope => ({
  event: { id: 1, type: "mail.thread.received", source: "mail", deduplicationKey: "m1", resourceId: "mail:t1", actor: null, occurredAt: "O", receivedAt: "R", before: null, after: null, ...event },
  resource: resource && { id: "mail:t1", source: "mail", type: "thread", externalId: "t1", title: null, url: null, state: "unread", data: {}, createdAt: null, updatedAt: "U", ...resource },
  hook: { id: "h_1", name: "example" },
  execution: { id: "h_1:1" },
})
/** payload を JSON から作る。__proto__ のキーは、オブジェクトの書き方では作れない */
const payload = (text: string) => scopeOf({ payload: JSON.parse(text) as Json })
const exposePayload = (text: string, b: Boundary) => {
  const { scope, untrusted } = exposeScope(payload(text), { mail: b })
  return { payload: scope.event.payload === undefined ? undefined : JSON.stringify(scope.event.payload), untrusted: untrusted.filter((p) => p.startsWith("event.payload")) }
}

describe("出す値", () => {
  test("決まりに当たる値だけを残し、当たらない値は消す", () => {
    const b = boundary([shown("event.payload.id"), hidden("event.payload.text")])
    expect(exposePayload('{"id":1,"text":"本文","new":"足された項目"}', b)).toEqual({ payload: '{"id":1}', untrusted: [] })
  })

  test("決まりは、その値と下の全部に当たる", () => {
    expect(exposePayload('{"from":{"name":"a","tags":[{"x":1}]},"to":2}', boundary([shown("event.payload.from")])).payload).toBe('{"from":{"name":"a","tags":[{"x":1}]}}')
  })

  test("* は1段の名前か番号に当たり、2段には当たらない", () => {
    const b = boundary([shown("event.payload.*.id")])
    expect(exposePayload('{"a":{"id":1,"t":2},"b":[{"id":3}],"id":4}', b).payload).toBe('{"a":{"id":1}}')
    expect(exposePayload('[{"id":1,"t":2},{"id":3}]', b).payload).toBe('[{"id":1},{"id":3}]')
  })

  test("最後の ** は下の全部に当たり、その値だけには当たらない", () => {
    const b = boundary([shown("event.payload.a.**")])
    expect(exposePayload('{"a":{"b":{"c":1},"d":2},"e":3}', b).payload).toBe('{"a":{"b":{"c":1},"d":2}}')
    expect(exposePayload('{"a":1}', b).payload).toBeUndefined()
    expect(exposePayload('{"a":{"b":1}}', boundary([shown("**")])).payload).toBe('{"a":{"b":1}}')
  })

  test("path の最も長い決まりで決める。書いた順には依らない", () => {
    const rules = [shown("event.payload.a"), hidden("event.payload.a.b"), shown("event.payload.a.b.c")]
    for (const order of [rules, [...rules].reverse()]) expect(exposePayload('{"a":{"b":{"c":1,"d":2},"e":3}}', boundary(order)).payload).toBe('{"a":{"b":{"c":1},"e":3}}')
  })

  test("同じ長さの決まりが2つ当たれば、出さないほう、未信頼のほうにする", () => {
    for (const rules of [[shown("event.payload.*"), hiddenUntrusted("event.payload.a")], [hiddenUntrusted("event.payload.*"), shown("event.payload.a")]]) expect(exposePayload('{"a":1}', boundary(rules)).payload).toBeUndefined()
    expect(exposePayload('{"a":1}', boundary([shownUntrusted("event.payload.*"), shown("event.payload.a")])).untrusted).toEqual(["event.payload.a"])
  })

  test("expose の path は、その値と下の全部を出す。未信頼の印は残る", () => {
    const rules = [hidden("event.payload.files"), hiddenUntrusted("event.payload.files.*.title"), hiddenUntrusted("event.payload.text")]
    const text = '{"files":[{"id":"f","title":"題"}],"text":"本文"}'
    expect(exposePayload(text, boundary(rules)).payload).toBeUndefined()
    expect(exposePayload(text, boundary(rules, "event.payload.files"))).toEqual({ payload: '{"files":[{"id":"f","title":"題"}]}', untrusted: ["event.payload.files.0.title"] })
    expect(exposePayload(text, boundary(rules, "event.payload.text"))).toEqual({ payload: '{"text":"本文"}', untrusted: ["event.payload.text"] })
    expect(exposePayload(text, boundary(rules, "event.payload.files.*.title"))).toEqual({ payload: '{"files":[{"title":"題"}]}', untrusted: ["event.payload.files.0.title"] })
  })

  test("配列の番号をずらさない。出さない要素は null にする", () => {
    const b = boundary([shown("event.payload.*.id")])
    expect(exposePayload('["ひみつ",{"t":"ひみつ"},{"id":1}]', b).payload).toBe('[null,null,{"id":1}]')
    expect(exposePayload('["ひみつ",{"t":1}]', b).payload).toBeUndefined()
  })

  test("空のオブジェクトと配列、null も、決まりどおりに残すか消す", () => {
    const b = boundary([shown("event.payload.a"), hidden("event.payload.b"), hidden("event.payload.a.x")])
    expect(exposePayload('{"a":{},"b":{}}', b).payload).toBe('{"a":{}}')
    expect(exposePayload('{"a":null,"b":null}', b).payload).toBe('{"a":null}')
    expect(exposePayload('{"a":[],"b":[]}', b).payload).toBe('{"a":[]}')
  })

  test("JSON でない本文（文字列）は、event.payload の決まりだけで決まる", () => {
    const at = (b: Boundary) => "payload" in exposeScope(scopeOf({ payload: "text" }), { mail: b }).scope.event
    expect([at(boundary([shown("event.payload.a"), shown("event.payload.*")])), at(boundary([shown("event.payload")])), at(boundary([shown("**")]))]).toEqual([false, true, true])
  })

  test("渡した scope を書き換えない", () => {
    const scope = payload('{"a":{"b":1},"c":2}')
    const before = structuredClone(scope)
    exposeScope(scope, { mail: boundary([shown("event.payload.a.b")]) })
    expect(scope).toEqual(before)
  })
})

describe("外の人が書くキーで、照合をすり抜けられない", () => {
  const rules = [shown("event.payload.id"), shown("event.payload.meta.id"), hiddenUntrusted("event.payload.text"), hiddenUntrusted("event.payload.meta.text")]

  test(". を含むキーは、つないだ path が同じでも、別の値として見る", () => {
    expect(exposePayload('{"meta.id":"すり抜け","meta":{"id":1,"id.x":"すり抜け"},"id.x":"すり抜け","":{"id":"すり抜け"}}', boundary(rules)).payload).toBe('{"meta":{"id":1}}')
    // 出す値の中の . を含むキーは、その値の一部として残る
    expect(exposePayload('{"a":{"b.c":1}}', boundary([shown("event.payload.a"), hidden("event.payload.a.b.c")])).payload).toBe('{"a":{"b.c":1}}')
  })

  test("* と ** という名前のキーは、ほかの名前と同じに見る", () => {
    expect(exposePayload('{"*":"すり抜け","**":{"id":"すり抜け"}}', boundary(rules)).payload).toBeUndefined()
    expect(exposePayload('{"*":{"id":1,"t":2}}', boundary([shown("event.payload.*.id")])).payload).toBe('{"*":{"id":1}}')
  })

  test("継承した名前は、書かれたキーとして見る。消えも、当たりもしない", () => {
    const text = '{"__proto__":{"id":"すり抜け"},"constructor":{"id":"すり抜け"},"toString":"すり抜け","id":1}'
    const { scope } = exposeScope(payload(text), { mail: boundary(rules) })
    expect(JSON.stringify(scope.event.payload)).toBe('{"id":1}')
    expect(Object.getPrototypeOf(scope.event.payload)).toBe(Object.prototype)
    expect(exposePayload(text, boundary([shown("**"), hidden("event.payload.id")])).payload).toBe('{"__proto__":{"id":"すり抜け"},"constructor":{"id":"すり抜け"},"toString":"すり抜け"}')
  })

  test("番号の決まりは、配列の要素にも、同じ名前のキーにも同じに当たる。別の書き方の番号には当たらない", () => {
    const b = boundary([shown("event.payload.*"), hidden("event.payload.0.text")])
    expect(exposePayload('[{"text":"ひみつ","id":1},{"text":2}]', b).payload).toBe('[{"id":1},{"text":2}]')
    expect(exposePayload('{"0":{"text":"ひみつ"},"00":{"text":2}}', b).payload).toBe('{"0":{},"00":{"text":2}}')
  })

  test("値の形が変わっても、出さない値は出ない", () => {
    for (const text of ['{"text":{"id":"すり抜け"}}', '{"text":["すり抜け"]}', '{"text":[{"text":{"id":"すり抜け"}}]}', '{"meta":{"text":{"id":{"id":"すり抜け"}}}}', '["すり抜け"]', '"すり抜け"']) expect([text, exposePayload(text, boundary(rules)).payload]).toEqual([text, undefined])
  })

  test("深い入れ子でも落ちない", () => {
    const deep = `${'{"a":'.repeat(2000)}1${"}".repeat(2000)}`
    expect(exposePayload(deep, boundary([shown("**")])).payload).toBe(deep)
    expect(exposePayload(deep, boundary(rules)).payload).toBeUndefined()
  })
})

describe("対象の値と、いつも出す値", () => {
  const full = () => scopeOf({ actor: "a", before: { x: 1 }, after: { x: 1 }, payload: { x: 1 } }, { title: "題", url: "https://example.com/", data: { x: 1 }, detail: { x: 1 } })
  const ALWAYS = {
    event: { id: 1, type: "mail.thread.received", source: "mail", deduplicationKey: "m1", resourceId: "mail:t1", occurredAt: "O", receivedAt: "R" },
    resource: { id: "mail:t1", source: "mail", type: "thread", externalId: "t1", state: "unread", createdAt: null, updatedAt: "U" },
    hook: { id: "h_1", name: "example" },
    execution: { id: "h_1:1" },
  }

  test("どれにも当たらなければ、id、type、source、時刻、state、hook、execution だけが残る", () => {
    expect(exposeScope(full(), { mail: boundary([]) })).toEqual({ scope: ALWAYS, untrusted: [] })
  })

  test("決まりの無い source では、中身を持つ値を1つも出さず、残る値には未信頼の印を付ける", () => {
    for (const boundaries of [{}, { other: boundary([shown("**")]) }] as Boundaries[]) {
      const { scope, untrusted } = exposeScope(full(), boundaries)
      expect(scope).toEqual(ALWAYS)
      expect(untrusted.sort()).toEqual(
        [...["type", "deduplicationKey", "resourceId", "occurredAt"].map((n) => `event.${n}`), ...["id", "type", "externalId", "state", "createdAt", "updatedAt"].map((n) => `resource.${n}`)].sort(),
      )
    }
  })

  test("継承した名前の source は、決まりがあることにならない", () => {
    for (const source of ["constructor", "toString", "__proto__", "hasOwnProperty"]) expect(exposeScope(scopeOf({ source, actor: "a" }), {}).scope.event.actor).toBeUndefined()
  })

  test("** だけなら、値も鍵の順も変えない", () => {
    const scope = full()
    expect(JSON.stringify(exposeScope(scope, { mail: boundary([shown("**")]) }).scope)).toBe(JSON.stringify(scope))
  })

  test("対象の値のほかも、出しはするが、未信頼の印は決まりに従う。Observation が付ける値には付けない", () => {
    const all = exposeScope(full(), { mail: boundary([shownUntrusted("**")]) }).untrusted
    for (const path of ["event.type", "event.deduplicationKey", "event.resourceId", "resource.externalId", "resource.state", "resource.id"]) expect(all).toContain(path)
    for (const path of ["event.id", "event.source", "event.receivedAt", "resource.source", "hook.name", "hook.id", "execution.id"]) expect(all).not.toContain(path)
    expect(exposeScope(full(), { mail: boundary([hiddenUntrusted("event.payload"), shown("event.actor")]) }).untrusted).toEqual([])
  })

  test("event の値には Event の source、resource の値には Resource の source の決まりを使う", () => {
    const scope = scopeOf({ source: "execution", payload: { runId: "r1" } }, { title: "ひみつの件名", url: "https://example.com/" })
    const execution = boundary([shown("**")])
    const mail = boundary([hiddenUntrusted("resource.title"), shown("resource.url")])
    const result = exposeScope(scope, { execution, mail })
    expect(result.scope.event.payload).toEqual({ runId: "r1" })
    expect([result.scope.resource?.title, result.scope.resource?.url]).toEqual([undefined, "https://example.com/"])
    expect(result.untrusted).toEqual([])

    const noResourceRules = exposeScope(scope, { execution }).scope
    expect([noResourceRules.event.payload, noResourceRules.resource?.title, noResourceRules.resource?.url, noResourceRules.resource?.state]).toEqual([{ runId: "r1" }, undefined, undefined, "unread"])
    const noEventRules = exposeScope(scope, { mail }).scope
    expect([noEventRules.event.payload, noEventRules.resource?.url]).toEqual([undefined, "https://example.com/"])
  })
})

describe("未信頼の path", () => {
  test("全部が未信頼なら一番上の1つだけを返し、信頼できる例外があれば、その外側を分けて返す", () => {
    const text = '{"action":"opened","issue":{"number":1,"title":"題","user":{"login":"a"}}}'
    expect(exposePayload(text, boundary([shownUntrusted("**")])).untrusted).toEqual(["event.payload"])
    const github = boundary([shown("**"), shownUntrusted("event.payload"), shown("event.payload.action"), shown("event.payload.issue.number")])
    expect(exposePayload(text, github)).toEqual({ payload: text, untrusted: ["event.payload.issue.title", "event.payload.issue.user"] })
  })

  test("出さない値は、未信頼でも返さない", () => {
    expect(exposePayload('{"a":1,"b":2}', boundary([hiddenUntrusted("event.payload.a"), shownUntrusted("event.payload.b")])).untrusted).toEqual(["event.payload.b"])
  })
})

test("除かれた理由に、source の名前と直し方を書く", () => {
  const scope = scopeOf({ source: "execution" }, {})
  expect(withheldReason(scope, {}, "event.payload.x")).toBe("event.payload.x を出さない。source execution の境界の決まりが無い")
  expect(withheldReason(scope, { mail: boundary([]) }, "resource.title")).toBe("resource.title は、source mail の決まりで出さない。出すなら、設定の sources の expose に書く")
})

test("乱数の値と決まりで、端の値ごとに、最も長い決まりを1つずつ調べた答えと合う", () => {
  let seed = 48
  const int = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
    return (seed >> 8) % n
  }
  const pick = <T>(list: readonly T[]): T => list[int(list.length)]
  const NAMES = ["a", "b", "a.b", "0", "1", "*", "__proto__"]
  let leafId = 0
  const tree = (depth: number): Json => {
    if (depth === 0 || int(4) === 0) return `v${++leafId}`
    if (int(3) === 0) return Array.from({ length: 1 + int(3) }, () => tree(depth - 1))
    return Object.fromEntries(Array.from({ length: 1 + int(4) }, () => [pick(NAMES), tree(depth - 1)]))
  }
  const path = () => ["event", "payload", ...Array.from({ length: int(4) }, () => pick(["a", "b", "0", "1", "*"]))].join(".")
  const leaves = (value: Json, at: string[]): [string[], string][] => (typeof value === "string" ? [[at, value]] : value === null || typeof value !== "object" ? [] : Object.entries(value).flatMap(([k, v]) => leaves(v, [...at, k])))
  const matches = (rule: string, at: string[]) => {
    const segments = rule.split(".")
    return segments.length <= at.length && segments.every((s, i) => s === "*" || s === at[i])
  }
  let [kept, dropped, marked] = [0, 0, 0]
  for (let i = 0; i < 3000; i++) {
    const payload = tree(4)
    const rules = Array.from({ length: 1 + int(5) }, (): FieldRule => ({ path: path(), exposed: int(2) === 0, untrusted: int(2) === 0 }))
    const expose = int(3) === 0 ? [path()] : []
    const { scope, untrusted } = exposeScope(scopeOf({ payload }), { mail: { rules, expose } })
    const isMarked = (name: string) => untrusted.some((u) => name === u || name.startsWith(`${u}.`))
    const dotted = JSON.stringify(payload).includes('"a.b"')
    const left = new Map((scope.event.payload === undefined ? [] : leaves(scope.event.payload, ["event", "payload"])).map(([at, value]) => [value, at]))
    for (const [at, value] of leaves(payload, ["event", "payload"])) {
      const hits = rules.filter((r) => matches(r.path, at))
      const longest = hits.filter((r) => r.path.split(".").length === Math.max(...hits.map((h) => h.path.split(".").length)))
      const shows = (longest.length > 0 && longest.every((r) => r.exposed)) || expose.some((e) => matches(e, at))
      expect([rules, expose, at, left.get(value)]).toEqual([rules, expose, at, shows ? at : undefined])
      if (!shows) {
        dropped++
        continue
      }
      kept++
      const isUntrusted = longest.some((r) => r.untrusted)
      if (isUntrusted) marked++
      // . を含むキーがあると、つないだ path が同じになる別の値にも印が付きうる。付きすぎるのはよく、付かないのは許さない
      if (isUntrusted || !dotted) expect([rules, at, isMarked(at.join("."))]).toEqual([rules, at, isUntrusted])
    }
  }
  expect(Math.min(kept, dropped, marked)).toBeGreaterThan(1000)
})
