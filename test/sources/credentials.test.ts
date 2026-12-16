import { describe, expect, test } from "bun:test"
import { fingerprint, readCredential } from "../../src/sources/credentials"

const SECRET = { name: "SOURCE_EXAMPLE", keys: ["clientId", "clientSecret"] } as const
const read = (text: string | undefined, name = "default") => readCredential({ SOURCE_EXAMPLE: text }, SECRET, name)
const value = "s3cr3t-value"

describe("readCredential", () => {
  test("設定の credential の名前の値だけを、決めた鍵の分だけ返す", () => {
    const text = JSON.stringify({ default: { clientId: "a", clientSecret: "b", note: "c" }, second: { clientId: "d", clientSecret: "e" } })
    expect(read(text)).toEqual({ ok: true, value: { clientId: "a", clientSecret: "b" } })
    expect(read(text, "second")).toEqual({ ok: true, value: { clientId: "d", clientSecret: "e" } })
  })

  test("無い値は、secret の名前と足りない鍵で知らせる", () => {
    for (const text of [undefined, ""]) expect(read(text)).toEqual({ ok: false, error: "SOURCE_EXAMPLE が無い" })
    expect(readCredential({}, SECRET, "default")).toEqual({ ok: false, error: "SOURCE_EXAMPLE が無い" })
    expect(read(`{"second":{"clientId":"${value}","clientSecret":"${value}"}}`)).toEqual({ ok: false, error: "SOURCE_EXAMPLE に default が無い" })
    for (const name of ["constructor", "__proto__", "toString"]) expect(read("{}", name)).toEqual({ ok: false, error: `SOURCE_EXAMPLE に ${name} が無い` })
    expect(read(`{"default":{"clientId":"${value}"}}`)).toMatchObject({ ok: false, error: expect.stringContaining("SOURCE_EXAMPLE の default の clientSecret") })
  })

  test("読めない値の知らせに、値の一部も入れない", () => {
    const broken = [
      value,
      `{"default":{"clientId":"${value}"`,
      `{"default":{"clientId":"${value}"}} x`,
      `["${value}"]`,
      `"${value}"`,
      `{"default":"${value}"}`,
      `{"default":["${value}"]}`,
      `{"default":{"clientId":["${value}"],"clientSecret":"b"}}`,
      `{"default":{"clientId":"${value}\\n","clientSecret":"b"}}`,
      `{"default":{"clientId":"${value} ","clientSecret":"b"}}`,
      `{"default":{"clientId":"a","clientSecret":"${value}あ"}}`,
      `{"default":{"clientId":"a","clientSecret":""}}`,
      `{"${value}":1}`,
    ]
    for (const text of broken) {
      const result = read(text)
      expect(result.ok).toBe(false)
      for (const part of [value, value.slice(0, 5), value.slice(-5)]) expect(JSON.stringify(result)).not.toContain(part)
    }
  })
})

describe("fingerprint", () => {
  const source = { id: "example", kind: "example", range: ["a"] }
  const credential = { clientId: "a", clientSecret: value }

  test("同じ設定と認証の値からは同じ指紋ができ、どちらかが変われば変わる", async () => {
    const first = await fingerprint(source, credential)
    expect(await fingerprint({ ...source }, { ...credential })).toBe(first)
    const others = await Promise.all([fingerprint({ ...source, range: ["b"] }, credential), fingerprint(source, { ...credential, clientSecret: `${value}2` }), fingerprint(source, null), fingerprint(source), fingerprint([source, credential])])
    expect(new Set([first, ...others]).size).toBe(6)
  })

  test("指紋は SHA-256 の先頭の16文字だけで、値の一部を含まない", async () => {
    const full = new Bun.CryptoHasher("sha256").update(JSON.stringify([source, credential])).digest("hex")
    const made = await fingerprint(source, credential)
    expect(made).toBe(full.slice(0, 16))
    expect(made).toMatch(/^[0-9a-f]{16}$/)
  })
})
