// README の JSON の例を取り出す。executions-drive.ts と screens-drive.ts は Hook の定義としてそのまま使い、readme-check.ts は検査に通す。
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

let japanese: Example[] | undefined
/** README.ja.md の定義の例。置き換えるのは、例のための Hook の id だけ */
export function readmeHook(name: string, hookId?: string): Record<string, any> {
  japanese ??= jsonExamples(`${import.meta.dir}/../../../../README.ja.md`)
  const found = japanese.filter((e) => e.value.definition?.name === name)
  if (found.length !== 1) throw new Error(`README.ja.md に「${name}」の定義が ${found.length} 個ある`)
  const { definition } = found[0].value
  return hookId ? JSON.parse(JSON.stringify(definition).replaceAll("h_0123456789ab", hookId)) : definition
}
