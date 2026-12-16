import { describe, expect, test } from "bun:test"
import { readTextWithin } from "../../src/core/body"

const MAX = 1024
const encode = (text: string) => new TextEncoder().encode(text)

function chunked(chunks: Uint8Array[], headers: Record<string, string> = {}) {
  const state = { pulls: 0, cancelled: false }
  let i = 0
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulls++
        if (i < chunks.length) controller.enqueue(chunks[i++])
        else controller.close()
      },
      cancel() {
        state.cancelled = true
      },
    },
    { highWaterMark: 0 },
  )
  return { request: { headers: new Headers(headers), body }, state }
}

function endless(size: number) {
  const state = { pulls: 0, cancelled: false }
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulls++
        controller.enqueue(new Uint8Array(size).fill(0x61))
      },
      cancel() {
        state.cancelled = true
      },
    },
    { highWaterMark: 0 },
  )
  return { request: { headers: new Headers(), body }, state }
}

describe("readTextWithin", () => {
  test("上限ちょうどは読み、1バイト超えれば断る", async () => {
    expect(await readTextWithin(new Request("http://localhost/", { method: "POST", body: "a".repeat(MAX) }), MAX)).toEqual({ ok: true, text: "a".repeat(MAX) })
    expect(await readTextWithin(new Request("http://localhost/", { method: "POST", body: "a".repeat(MAX + 1) }), MAX)).toEqual({ ok: false })
  })

  test("文字数でなくバイト数で数える", async () => {
    const text = "あ".repeat(Math.floor(MAX / 3) + 1)
    expect(text.length).toBeLessThan(MAX)
    expect(await readTextWithin(new Request("http://localhost/", { method: "POST", body: text }), MAX)).toEqual({ ok: false })
  })

  test("content-length が上限を超えれば、本文を読まずに断る", async () => {
    const { request, state } = chunked([encode("{}")], { "content-length": String(MAX + 1) })
    expect(await readTextWithin(request, MAX)).toEqual({ ok: false })
    expect(state.pulls).toBe(0)
  })

  test("content-length が実際より小さくても、読んだ量で断る", async () => {
    const { request, state } = chunked([new Uint8Array(MAX), new Uint8Array(1)], { "content-length": "2" })
    expect(await readTextWithin(request, MAX)).toEqual({ ok: false })
    expect(state.cancelled).toBe(true)
  })

  test("content-length が数でなければ、読んだ量で決める", async () => {
    expect(await readTextWithin(chunked([encode("{}")], { "content-length": "abc" }).request, MAX)).toEqual({ ok: true, text: "{}" })
    expect(await readTextWithin(chunked([new Uint8Array(MAX + 1)], { "content-length": "abc" }).request, MAX)).toEqual({ ok: false })
  })

  test("終わらない本文は、上限を超えたところで読むのをやめる", async () => {
    const { request, state } = endless(256)
    expect(await readTextWithin(request, MAX)).toEqual({ ok: false })
    expect(state.pulls).toBe(MAX / 256 + 1)
    expect(state.cancelled).toBe(true)
  })

  test("塊の境目で切れた文字も、まとめて復号する", async () => {
    const bytes = encode("あい")
    expect(await readTextWithin(chunked([bytes.slice(0, 2), bytes.slice(2, 4), bytes.slice(4)]).request, MAX)).toEqual({ ok: true, text: "あい" })
  })

  test("本文が無ければ空の文字列", async () => {
    expect(await readTextWithin({ headers: new Headers(), body: null }, MAX)).toEqual({ ok: true, text: "" })
  })
})
