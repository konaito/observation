import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import type { ExecutionStatus, RunState } from "../../src/core/hooks/types"
import { awaitingJudgment } from "../../src/core/judgment"
import { STATUSES } from "../../src/server/screen/executions"
import { errorWord, executionTone, executionWord, heldPending, isHeld, isJudging, runTone, runWord } from "../../src/server/screen/words"

const words = (status: ExecutionStatus, approval: "pending" | "approved" | "rejected" | null = null) => [executionWord({ status, approval, judging: false, held: false }), executionTone(status)]

test("実行の状態の言葉と色", () => {
  expect(words("waiting", "pending")).toEqual(["承認待ち", undefined])
  expect((["waiting", "pending", "sending", "sent", "failed", "skipped", "cancelled", "expired"] as const).map((status) => words(status))).toEqual([
    ["時刻を待っている", undefined],
    ["次の処理で送る", undefined],
    ["送っている", undefined],
    ["送った", "good"],
    ["失敗", "bad"],
    ["送らなかった", undefined],
    ["取り消した", undefined],
    ["期限切れ", undefined],
  ])
  expect([words("pending", "approved")[0], words("cancelled", "rejected")[0], words("expired", "pending")[0]]).toEqual(["次の処理で送る", "取り消した", "期限切れ"])
})
test("判定を待つ形は src/core/judgment.ts の awaitingJudgment と、429 で止め置いた形は heldPending と同じ", () => {
  const db = new Database(":memory:")
  db.run("CREATE TABLE executions (status TEXT, approval TEXT, due_at INTEGER, expires_at INTEGER)")
  const found: string[] = []
  for (const status of STATUSES)
    for (const approval of [null, "pending", "approved", "rejected"] as const)
      for (const dueAt of [1, 2]) {
        db.run("DELETE FROM executions")
        db.run("INSERT INTO executions VALUES (?, ?, ?, 2)", [status, approval, dueAt])
        const { judging, held } = db.query(`SELECT ${awaitingJudgment()} AS judging, ${heldPending()} AS held FROM executions`).get() as { judging: number; held: number }
        const state = { status, approval, dueAt, expiresAt: 2 }
        expect([state, isJudging(state), isHeld(state)]).toEqual([state, judging === 1, held === 1])
        if (isJudging(state) || isHeld(state)) found.push(executionWord(state))
        else expect(executionWord(state)).toBe(words(status, approval)[0] as string)
      }
  expect(found).toEqual(["AIの判定待ち", "429で止め置いている", "429で止め置いている", "429で止め置いている", "429で止め置いている"])
})
test("相手の仕事の状態の言葉と色", () => {
  const states: RunState[] = ["queued", "running", "needs_input", "succeeded", "failed", "cancelled", "unknown"]
  expect(states.map(runWord)).toEqual(["受け付けられた", "動いている", "答えを待っている", "終わった", "失敗した", "取り消された", "分からない"])
  expect(states.filter((state) => runTone(state) === "bad")).toEqual(["failed"])
})
test("error_code は、日本語の文の後に元の値を括弧で書く。知らない値はそのまま出す", () => {
  expect(errorWord("rejected")).toBe("相手が断った（rejected）")
  for (const code of ["later_version_code", "constructor", ""]) expect(errorWord(code)).toBe(code)
})
