export type BodySource = { headers: Headers; body: ReadableStream<Uint8Array> | null }

// content-length は送り手が名乗る値なので、早く断るためだけに使い、読んだ量でも数える
export async function readTextWithin(request: BodySource, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false }> {
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) return { ok: false }
  if (!request.body) return { ok: true, text: "" }
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      return { ok: false }
    }
    chunks.push(value)
  }
  const all = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    all.set(chunk, at)
    at += chunk.byteLength
  }
  return { ok: true, text: new TextDecoder().decode(all) }
}
