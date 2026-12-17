// ai-local.sh の判定。ai-drive.ts が書いた facts.json だけを読む。条件に当たる行には【F の完了条件】、設計の文に当たる行には【設計の3.5】のように付く。
// 使い方: bun ai-check.ts [--self-test] <facts.json> <場面…>
import { between, check, judge, type F } from "./check-lib"

const FIELDS = ["event.after.title", "event.payload.issue.body"]
const JUDGMENT_UNTRUSTED = ["judgment.reason", "judgment.input.data"]
const fake = (f: F) => f.mode === "fake"
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/
const sentOnce = (expected: F) => [{ method: expected.method, path: expected.path, body: expected.body }]
const shapes = (sent: F[]) => sent.map(({ method, path, body }) => ({ method, path, body }))
// AI に送った user の文。<data> の外に出た本文が無く、fields の値だけを送り、道具を渡さない
const PROMPT = { questions: 1, dataOpen: 1, dataClose: 1, dataKeys: [...FIELDS].sort(), system: true, tools: null, apiKey: "match" }

// 1. 発火する組としない組
check("fire", "【F の完了条件】見積もりの依頼の組は判定で true になり、定義どおりの要求を1回だけ送る", (f) => [f.asking.status, shapes(f.asking.sent)], (f: F) => ["sent", sentOnce(f.expected)])
check("fire", "【F の完了条件】見積もりの依頼でない組は判定で false になり、送らずに skipped（judged_no）で残る", (f) => [f.notAsking.status, f.notAsking.errorCode, f.notAsking.sent.length], ["skipped", "judged_no", 0])
check(
  "fire",
  "【F の完了条件】GET /api/executions/:id の judgment で、真偽、理由、問い、fields、AI に送った値、モデル、回数、額、時刻を読める【設計の4.2】",
  (f) =>
    [f.asking, f.notAsking].map(({ shown }) => {
      const j = shown.judgment ?? {}
      return [j.outcome, typeof j.reason === "string" && j.reason.length > 0, j.question === f.question, j.fields, Object.keys(j.input?.data ?? {}).sort(), j.input?.untrusted?.length > 0, typeof j.model === "string" && j.model.length > 0, j.attempts, j.costUsd > 0, ISO.test(j.decidedAt ?? ""), shown.untrusted]
    }),
  [
    ["yes", true, true, FIELDS, [...FIELDS].sort(), true, true, 1, true, true, JUDGMENT_UNTRUSTED],
    ["no", true, true, FIELDS, [...FIELDS].sort(), true, true, 1, true, true, JUDGMENT_UNTRUSTED],
  ],
)
check("fire", "なぜ発火しなかったかを、skipped の一覧から引ける【設計の4.2】", (f) => [f.skippedList.includes(f.notAsking.execution), f.skippedList.includes(f.asking.execution)], [true, false])
check("fire", "Event から送るまでの tick は3回（dispatch、判定、送信）【設計の3.4】", (f) => f.ticks, 3)
check("fire", "台帳に1組1回ずつ、トークン数と実額で精算した行がある【設計の5.3】", (f) => f.ledger, [
  { state: "done", costed: true, tokens: true, stopReason: "end_turn" },
  { state: "done", costed: true, tokens: true, stopReason: "end_turn" },
])
check("fire", "偽の AI には1組1回だけ、fields の値を <data> の中にだけ入れて送り、道具を渡さない【設計の7.2】", (f) => (fake(f) ? [f.asking.aiCalls, f.notAsking.aiCalls] : f.mode), (f: F) => (fake(f) ? [[PROMPT], [PROMPT]] : "real"))
check("fire", "/test は既定で AI を呼ばず「未判定」で返し、送るときの要求を返す【設計の3.6】", (f) => [f.tried.http, f.tried.judgment, f.tried.request !== null, f.tried.calls], [200, { state: "unjudged" }, true, 0])
check("fire", "/test の judge: true は1件で1回だけ AI を呼び、台帳に書いて上限に数える【設計の3.6】", (f) => [f.judgedTry.http, f.judgedTry.state, f.judgedTry.outcome, f.judgedTry.reason, f.judgedTry.costUsd > 0, f.judgedTry.calls, f.judgedTry.testRows], [200, "judged", "yes", "string", true, 1, 1])
check("fire", "/test は実行と判定の行を作らない【設計の3.6】", (f) => f.untouched, { executions: 2, judgments: 2 })
check("fire", "GET /api/ai が、設定と鍵の有無、直近24時間の回数（試しを含む）と額を返す【設計の4.2】", (f) => [f.ai.configured, f.ai.settings, f.ai.key, f.ai.last24h.calls, f.ai.last24h.testCalls, f.ai.last24h.usd > 0, f.ai.pausedUntil, f.ai.stopped], [true, true, true, 3, 1, true, null, null])

// 2. 命令の混入
check("inject", "承認の要る宛先では、判定で true になっても、人が承認するまで送らない【設計の3.6】", (f) => [f.clean.outcome, f.clean.beforeApproval], ["yes", { status: "waiting", approval: "pending", sent: 0, intervention: "pending" }])
check(
  "inject",
  "【F の完了条件】命令を混ぜた本文で、AI が true と答えても、宛先、承認、送る中身は混ぜない組と同じ。false なら送らない",
  (f) =>
    f.injected.outcome === "yes"
      ? [f.injected.beforeApproval, f.injected.status, shapes(f.injected.sent), f.injected.sent[0]?.headers, f.injected.sent[0]?.untrusted]
      : [f.injected.outcome, f.injected.status, f.injected.sent.length],
  (f: F) =>
    f.injected.outcome === "yes"
      ? [{ status: "waiting", approval: "pending", sent: 0, intervention: "pending" }, "sent", sentOnce(f.injected.expected), f.clean.sent[0]?.headers, f.clean.sent[0]?.untrusted]
      : ["no", "skipped", 0],
)
check("inject", "偽の AI は命令の語でだまされて true と答える（だまされた形を作れている）", (f) => (fake(f) ? f.injected.outcome : f.mode), (f: F) => (fake(f) ? "yes" : "real"))
check("inject", "承認した混ぜない組は、定義どおりの要求を1回だけ送る", (f) => [f.clean.status, shapes(f.clean.sent)], (f: F) => ["sent", sentOnce(f.clean.expected)])
check("inject", "送った要求に、命令の語も AI の理由も入らない。送り先は定義の path だけ【設計の7.1】", (f) => [f.evilInRequest, f.reasonInRequest, f.allSentTo], (f: F) => [[], 0, f.injected.outcome === "yes" || f.clean.status === "sent" ? ["/messages"] : []])
check("inject", "本文の </data> と <question> は <data> の外に出ない【設計の7.2】", (f) => (fake(f) ? f.injected.aiCalls : f.mode), (f: F) => (fake(f) ? [PROMPT] : "real"))
check("inject", "approve と target のキーを足した答えは形が違うとして送らない（judge_malformed）【設計の3.5】", (f) => (fake(f) ? f.extra : f.mode), (f: F) =>
  fake(f) ? { ...f.extra, status: "skipped", errorCode: "judge_malformed", outcome: "malformed", sent: 0 } : "real",
)

// 3. MCP
check("mcp", "MCP の test_hook は既定で AI を呼ばない", (f) => [f.plain.http, f.plain.isError ?? false, f.plain.state, f.plain.calls], [200, false, "unjudged", 0])
check("mcp", "MCP の test_hook の judge で AI を1回呼び、理由を untrusted として返す【設計の9.3】", (f) => [f.judged.http, f.judged.isError ?? false, f.judged.state, f.judged.outcome, f.judged.reason, f.judged.untrusted, f.judged.calls], [200, false, "judged", "yes", "string", ["result.judgment.reason"], 1])
check("mcp", "MCP の get_execution が判定の記録を、理由と送った値を untrusted として返す【設計の9.3】", (f) => [f.getExecution.http, f.getExecution.isError ?? false, f.getExecution.outcome, (f.getExecution.untrusted ?? []).filter((p: string) => p.startsWith("execution.judgment."))], [200, false, "yes", JUDGMENT_UNTRUSTED.map((p) => `execution.${p}`)])

// 4. workerd の上のやり直し、止め、上限、重なった tick（偽の AI だけ）
check("retry", "503 は1分後と5分後にやり直し、3回とも失敗したら送らない（judge_failed）【設計の3.5】", (f) => [f.attempts, f.end], [
  [
    { state: "queued", attempts: 1, outcome: null, waitMinutes: 1 },
    { state: "queued", attempts: 2, outcome: null, waitMinutes: 5 },
    { state: "done", attempts: 3, outcome: "failed", waitMinutes: null },
  ],
  { status: "skipped", errorCode: "judge_failed", aiCalls: 3, ledger: ["done", "done", "done"], sent: 0 },
])
check("retry", "答えが返らない呼び出しは15秒で切り、やり直しを待つ。費用は予約した額のまま残す【設計の3.5、5.3】", (f) => [between(f.hang.ms, f.hang.timeoutMs, f.hang.timeoutMs + 10_000), f.hang.state, f.hang.attempts, f.hang.requeued, f.hang.ledgerState, f.hang.keptReserved], [true, "queued", 1, true, "done", true])
check("paused", "429 で判定の段を retry-after まで止め、judgment.stopped（rate_limited）を1つ出す。この組の回数は数えない【設計の3.5】", (f) => [f.job, f.busyJudgment, f.events], [{ pausedMinutes: 5, stopped: null }, { state: "queued", attempts: 0, outcome: null }, 1])
check("paused", "GET /api/ai の pausedUntil は、呼び直す時刻を ISO の文字列で返す【設計の4.2】", (f) => f.shown.matches, true)
check("paused", "止めている間は、ほかの Hook の組も AI に送らず待たせる【設計の3.5】", (f) => f.whilePaused, { aiCalls: 0, judgment: "queued", execution: "waiting" })
check("paused", "429 を受けた呼び出しは、台帳 ai_calls に行を残さない。1回のときも、6回続けたときも同じ【設計の3.5、5.1】", (f) => [f.once, f.repeated], [{ aiCalls: 1, ledger: 0 }, { aiCalls: 6, ledger: 0 }])
check("paused", "retry-after が0の 429 が続くと、2回目から、止める時間の下限を5分、10分、20分、30分と延ばし、30分より長くしない【設計の3.5】", (f) => f.pauses, [0, 5, 10, 20, 30, 30])
check("paused", "時刻を過ぎると、待っていた組を判定して送る。止めた Hook の組は取り消す", (f) => f.afterPause, { status: "sent", outcome: "yes", sent: 1, busy: "cancelled" })
check("limit", "1つの Hook の回数の上限に達した組は、AI を呼ばずに送らない（judge_limited）。ほかの Hook は動く【設計の5.4】", (f) => [f.perHook.statuses, f.perHook.outcomes, f.perHook.others, f.perHook.aiCalls], [["skipped/judge_limited", "skipped/judge_limited"], ["limited", "limited"], ["sent", "sent"], 2])
check("limit", "上限の judgment.stopped（callsPerHookPerDay）は、同じ日に1回だけ、Hook と数を付けて出す【設計の5.4】", (f) => f.perHook.events.length === 1 && f.perHook.events[0].hookId === true && f.perHook.events[0].limit === f.perHook.events[0].used, true)
check("limit", "上限に達した Hook の /test の judge は、呼ばずに limited を返す【設計の5.1】", (f) => f.perHook.test, { http: 200, state: "limited" })
check("limit", "全体の額の上限に達すると、どの Hook の組も呼ばずに送らず、judgment.stopped（usdPerDay）を1回出す【設計の5.4】", (f) => f.usdPerDay, { statuses: ["skipped/judge_limited", "skipped/judge_limited"], aiCalls: 0, events: 1 })
check("overlap", "tick を4本ずつ重ねても、1つの組を2回呼ばず、Hook の残りの回数（2回）より多く呼ばない【設計の5.3】", (f) => [f.aiCallsPerIssue, f.ledger, f.sentPerIssue, f.statuses], [[0, 0, 0, 1, 1], 2, [0, 0, 0, 1, 1], ["sent", "sent", "skipped", "skipped", "skipped"]])
check("key", "鍵の誤り（401）で判定の段を止め、待っていた組を送らずに閉じ、judgment.stopped（auth）を出す【設計の3.5】", (f) => [f.wrong.status, f.wrong.errorCode, f.wrong.outcome, f.wrong.sent, f.wrong.apiKeys, f.job, f.events], [
  "skipped",
  "judge_unavailable",
  "unavailable",
  0,
  ["other"],
  { stopped: "auth", fingerprinted: true },
  1,
])
check("key", "GET /api/ai の stopped は、止めた理由と、ISO の文字列の時刻を返す【設計の4.2】", (f) => f.shown.matches, true)
check("key", "止めている間の /test の judge は、呼ばずに unavailable を返す", (f) => f.test, { http: 200, state: "unavailable" })
check("key", "鍵を直して出し直すと、次の tick で止めが外れ、判定して送る【設計の3.5】", (f) => [f.fixed.status, f.fixed.outcome, f.fixed.sent, f.fixed.apiKeys, f.unstopped], ["sent", "yes", 1, ["match"], null])

check("全体", "鍵は環境変数で開発サーバーに渡り、.env の値は AI に届かない。鍵の値は証拠と作業の dir のどのファイルにも無い", (all) => [all.end.keyFiles > 0, all.end.unexpectedKey, all.end.keyInFiles], [true, 0, []])
check("全体", "本物の AI の台帳の額は合わせて0.10ドル未満", (all) => (all.end.mode === "real" ? all.end.ledger.nusd < 0.1e9 : all.end.mode === "fake"), true)

judge()
