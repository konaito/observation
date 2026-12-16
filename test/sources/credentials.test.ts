import { describe, expect, test } from "bun:test"
import { createDecipheriv, hkdfSync } from "node:crypto"
import { fingerprint, readCredential, readTokens, writeTokens } from "../../src/sources/credentials"
import { migratedExecutor } from "../helpers/sqlite"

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

describe("入れ替わる更新トークンの保存", () => {
  const NAME = "example:default"
  const NOW = Date.parse("2026-12-17T00:00:00Z")
  const credential = { clientId: "example-client", clientSecret: "example-client-secret", refreshToken: "example-refresh-0" }
  const tokens = { refreshToken: "example-refresh-1", accessToken: "example-access-1", accessExpiresAt: NOW + 21_600_000 }
  type Row = { name: string; version: number; secret_fingerprint: string; ciphertext: string; iv: string; updated_at: number }

  function store() {
    const { db, exec } = migratedExecutor()
    return { db, exec, row: () => db.query("SELECT * FROM source_credentials").get() as Row }
  }

  test("書いた値をそのまま読み戻し、書くたびに版が1つ進む。行が無ければ版は0", async () => {
    const { exec, row } = store()
    expect(await readTokens(exec, NAME, credential)).toEqual({ version: 0, tokens: null })
    expect(await writeTokens(exec, NAME, credential, 0, tokens, NOW)).toBe(true)
    expect(await readTokens(exec, NAME, credential)).toEqual({ version: 1, tokens })
    expect(await writeTokens(exec, NAME, credential, 1, { ...tokens, refreshToken: "example-refresh-2" }, NOW + 1)).toBe(true)
    expect(await readTokens(exec, NAME, credential)).toEqual({ version: 2, tokens: { ...tokens, refreshToken: "example-refresh-2" } })
    expect(row()).toMatchObject({ name: NAME, version: 2, updated_at: NOW + 1 })
  })

  test("読んだ版から動いていれば書かない。行があるのに版0で書くのも断る", async () => {
    const { exec } = store()
    await writeTokens(exec, NAME, credential, 0, tokens, NOW)
    for (const stale of [0, 2]) expect(await writeTokens(exec, NAME, credential, stale, { ...tokens, refreshToken: "late" }, NOW)).toBe(false)
    expect(await readTokens(exec, NAME, credential)).toEqual({ version: 1, tokens })
  })

  test("行にはトークンも鍵の元も平文で無く、同じ値を2回書いても iv と暗号文が違う", async () => {
    const { exec, row } = store()
    const rows: Row[] = []
    for (let version = 0; version < 50; version++) {
      await writeTokens(exec, NAME, credential, version, tokens, NOW)
      rows.push(row())
    }
    expect([new Set(rows.map((r) => r.iv)).size, new Set(rows.map((r) => r.ciphertext)).size]).toEqual([50, 50])
    expect(Buffer.from(rows[0].iv, "base64")).toHaveLength(12)
    for (const r of rows.slice(0, 3)) {
      const seen = [JSON.stringify(r), Buffer.from(r.ciphertext, "base64").toString("latin1")].join()
      for (const secret of [...Object.values(credential), tokens.refreshToken, tokens.accessToken]) expect(seen).not.toContain(secret)
    }
  })

  test("鍵は clientSecret から HKDF で作るので、行だけでは読めず、clientSecret があれば読める", async () => {
    const { exec, row } = store()
    await writeTokens(exec, NAME, credential, 0, tokens, NOW)
    const { ciphertext, iv } = row()
    const open = async (secret: string) => {
      const key = Buffer.from(hkdfSync("sha256", secret, "", `source_credentials ${NAME}`, 32))
      const sealed = Buffer.from(ciphertext, "base64")
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64")).setAAD(Buffer.from(JSON.stringify([NAME, 1]))).setAuthTag(sealed.subarray(-16))
      return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]).toString())
    }
    expect(await open(credential.clientSecret)).toEqual(tokens)
    await expect(open("another-secret")).rejects.toThrow()
  })

  test("secret のどの値を入れ直しても、前の行のトークンを使わない。版は返すので、上から書ける", async () => {
    for (const changed of [{ refreshToken: "example-refresh-9" }, { clientSecret: "another-secret" }, { clientId: "another-client" }]) {
      const { exec } = store()
      await writeTokens(exec, NAME, credential, 0, tokens, NOW)
      const next = { ...credential, ...changed }
      expect(await readTokens(exec, NAME, next)).toEqual({ version: 1, tokens: null })
      expect(await writeTokens(exec, NAME, next, 1, tokens, NOW)).toBe(true)
      expect(await readTokens(exec, NAME, next)).toEqual({ version: 2, tokens })
      expect(await readTokens(exec, NAME, credential)).toEqual({ version: 2, tokens: null })
    }
  })

  test("書き換えた暗号文、別の名前の行、前の版の暗号文は読まない", async () => {
    const { db, exec, row } = store()
    await writeTokens(exec, NAME, credential, 0, tokens, NOW)
    const first = row()
    await writeTokens(exec, NAME, credential, 1, tokens, NOW)
    db.query("UPDATE source_credentials SET ciphertext = ?, iv = ?").run(first.ciphertext, first.iv)
    expect(await readTokens(exec, NAME, credential)).toEqual({ version: 2, tokens: null })
    db.query("UPDATE source_credentials SET version = 1, name = 'example:second'").run()
    expect(await readTokens(exec, "example:second", credential)).toEqual({ version: 1, tokens: null })
    db.query("UPDATE source_credentials SET name = ?, ciphertext = 'x'").run(NAME)
    expect(await readTokens(exec, NAME, credential)).toEqual({ version: 1, tokens: null })
    db.query("UPDATE source_credentials SET ciphertext = ?").run(first.ciphertext)
    expect(await readTokens(exec, NAME, credential)).toEqual({ version: 1, tokens })
  })
})
