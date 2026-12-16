import type { Context } from "hono"
import { readTextWithin } from "../../core/body"

/** 答えの上限の1万文字は、日本語だと約90KBになる */
export const FORM_MAX_BYTES = 128 * 1024

export type Form = { get(name: string): string | undefined }

const FORM_TYPE = "application/x-www-form-urlencoded"

/** 400 は、フォームの content-type でないときと、同じ名前の欄が2つあるとき */
export async function readForm(c: Context): Promise<{ ok: true; form: Form } | { ok: false; status: 400 | 413 }> {
  if (c.req.header("content-type")?.split(";")[0].trim().toLowerCase() !== FORM_TYPE) return { ok: false, status: 400 }
  const body = await readTextWithin(c.req.raw, FORM_MAX_BYTES)
  if (!body.ok) return { ok: false, status: 413 }
  const fields = [...new URLSearchParams(body.text)]
  // ブラウザは textarea の改行を \r\n で送る
  const values = new Map(fields.map(([name, value]) => [name, value.replaceAll("\r\n", "\n")]))
  if (values.size !== fields.length) return { ok: false, status: 400 }
  return { ok: true, form: { get: (name) => values.get(name) } }
}
