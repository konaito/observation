import { describe, expect, test } from "bun:test"
import { ADDED_HTML, removeAdded } from "../.claude/skills/verify-observation/scripts/replay-mask"

const [{ html: entry }] = ADDED_HTML
const before = '<nav><a href="/stats">統計</a></nav><p>題</p>'
const after = (added: string) => before.replace("</nav>", `${added}</nav>`)

describe("replay-compare.sh が / の入口を外す決まり", () => {
  test("書いてある全文と同じ要素が / にちょうど1つなら外し、足す前と同じにする", () => {
    for (const path of ["/", "/?state=all"]) expect(removeAdded(after(entry), path)).toEqual({ html: before, removed: ["inbox-entry"], refused: [] })
  })

  test("足していない版では何も変えない", () => {
    expect(removeAdded(before, "/")).toEqual({ html: before, removed: [], refused: [] })
  })

  test("文言か属性が違う、2つある、別の住所にあるときは外さない", () => {
    const others: [string, string][] = [
      [after(entry.replace("自分の番", "自分の番。")), "/"],
      [after(entry.replace("<a ", '<a class="x" ')), "/"],
      [after(entry + entry), "/"],
      [after(entry + entry.replace("自分の番", "ほか")), "/"],
      [after(entry), "/stats"],
      [after(entry), "/item?repo=example/app&number=1"],
    ]
    for (const [html, path] of others) {
      const result = removeAdded(html, path)
      expect(result.html).toBe(html)
      expect(result.removed).toEqual([])
      expect(result.refused).toHaveLength(1)
    }
  })

  test("外した後も、ほかの1文字の違いは残る", () => {
    expect(removeAdded(after(entry).replace("題", "台"), "/").html).not.toBe(before)
  })
})
