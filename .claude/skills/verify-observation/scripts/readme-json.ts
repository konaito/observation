// README の JSON の例を取り出す。executions-drive.ts は Hook の定義としてそのまま API に渡し、readme-check.ts は検査に通す。
import { readFileSync } from "node:fs"

export type Example = { line: number; text: string; value: Record<string, any> }

/** 設定の断片（"targets": { … }）は、中括弧で包んで読む。番号つきの手順の中の例は、字下げされている */
export function jsonExamples(file: string): Example[] {
  const text = readFileSync(file, "utf8")
  return [...text.matchAll(/^( *)```json\n([\s\S]*?)\n\1```$/gm)].map((found) => {
    const line = text.slice(0, found.index).split("\n").length
    const body = found[2].replaceAll(new RegExp(`^${found[1]}`, "gm"), "").trim()
    try {
      return { line, text: body, value: JSON.parse(body.startsWith("{") ? body : `{${body}}`) }
    } catch (error) {
      throw new Error(`${file}:${line} の JSON を読めない: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
}
