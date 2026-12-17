import { expect, test } from "bun:test"
import { Hono } from "hono"
import { FORM_MAX_BYTES, readForm } from "../../src/server/screen/form"

async function read(init: RequestInit, names: string[]) {
  const app = new Hono()
  app.post("/", async (c) => {
    const read = await readForm(c)
    return c.json(read.ok ? { values: names.map((name) => read.form.get(name) ?? null) } : { status: read.status })
  })
  return (await app.request("/", { method: "POST", ...init })).json() as Promise<{ values?: (string | null)[]; status?: number }>
}
const FORM = { "content-type": "application/x-www-form-urlencoded" }

test("欄の値を読む。無い欄と空の欄を分ける", async () => {
  expect(await read({ body: new URLSearchParams({ decision: "answer", text: "はい & <b> 100%", empty: "" }) }, ["decision", "text", "empty", "missing", "__proto__", "constructor"])).toEqual({ values: ["answer", "はい & <b> 100%", "", null, null, null] })
  expect(await read({ headers: FORM }, ["decision"])).toEqual({ values: [null] })
})
test("ブラウザが送る \\r\\n を \\n に直す", async () => {
  expect(await read({ headers: FORM, body: "text=1%0D%0A%0D%0A2%0A3" }, ["text"])).toEqual({ values: ["1\n\n2\n3"] })
})
test("上限ちょうどは読み、超えたら 413。content-length の無い本文も、読んだ量で断る", async () => {
  expect(FORM_MAX_BYTES).toBe(131_072)
  const body = (bytes: number) => `t=${"a".repeat(bytes - 2)}`
  expect((await read({ headers: FORM, body: body(FORM_MAX_BYTES) }, ["t"])).values?.[0]?.length).toBe(FORM_MAX_BYTES - 2)
  expect(await read({ headers: FORM, body: body(FORM_MAX_BYTES + 1) }, ["t"])).toEqual({ status: 413 })
  expect(await read({ headers: { ...FORM, "content-length": String(FORM_MAX_BYTES + 1) }, body: "t=1" }, ["t"])).toEqual({ status: 413 })
  const stream = new Blob([body(FORM_MAX_BYTES + 1)]).stream()
  expect(await read({ headers: FORM, body: stream }, ["t"])).toEqual({ status: 413 })
})
test("答えの上限の1万文字の日本語が入る", async () => {
  const text = "あ".repeat(10_000)
  expect(await read({ body: new URLSearchParams({ decision: "answer", text }) }, ["text"])).toEqual({ values: [text] })
})
test("同じ名前の欄が2つあるときと、フォームの content-type でないときは 400", async () => {
  expect(await read({ headers: FORM, body: "decision=approve&decision=reject" }, ["decision"])).toEqual({ status: 400 })
  expect(await read({ headers: FORM, body: "a=1&%61=1" }, ["a"])).toEqual({ status: 400 })
  for (const type of ["application/json", "text/plain", "multipart/form-data; boundary=x"]) expect(await read({ headers: { "content-type": type }, body: "a=1" }, ["a"])).toEqual({ status: 400 })
  expect(await read({ headers: { "content-type": "Application/X-WWW-Form-Urlencoded; charset=UTF-8" }, body: "a=1" }, ["a"])).toEqual({ values: ["1"] })
})
