// executions-local.sh の判定。executions-drive.ts が書いた facts.json だけを読む。
// 使い方: bun executions-check.ts [--self-test] <facts.json> <場面…>
import { between, check, judge, times, wanted, type F } from "./check-lib"

const MOVES = ["move:now", "move:both", "move:hook", "move:screen", "move:back", "move:again", "move:end"]
for (const scene of wanted) check(scene, "最後まで流れた", (f) => ({ parts: f.parts, errors: f.errors }), { parts: scene === "move" ? MOVES : [scene], errors: [] })

const ANSWERED = { http: 200, status: "resolved", decision: "approve", by: "one@example.com" }
const ASKING = { status: "waiting", approval: "pending", error_code: null }
const request = ({ method, path, body, hasAccessId, hasAccessSecret, bearer, lang }: F) => ({ method, path, body, hasAccessId, hasAccessSecret, bearer, lang })
const askedFor = (repo: string, issue: number) => ({ method: "POST", path: "/api/runs", body: { repo: `example/${repo}`, issue, source: "observation" }, hasAccessId: true, hasAccessSecret: true, bearer: true, lang: "ja" })
const pull = (repo: string) => `https://github.com/example/${repo}/pull/99`

check("result", "【受け入れ条件1】README の Hook が、yonabe ラベルで1回だけ頼む", (f) => f.calls.map(request), (f: F) => [askedFor("result-step", f.number)])
check("result", "最初に状態を読むのは、受け付けられてから1分以内の分の頭", (f) => [between(f.wait, 0, 60_000), f.wait > 0], [true, true])
check("result", "【受け入れ条件4】実行の状態が、queued、running、succeeded の順に API から読める", (f) => [f.states, f.execution.runState], [["queued", "running", "succeeded"], "succeeded"])
check("result", "PR の URL と run の URL が、API から読める", (f) => [f.execution.artifactUrls, f.execution.runUrl, f.execution.runId !== null, f.listed], (f: F) => [[pull("result-step")], `http://fake.invalid/threads/x/${f.execution.runId}`, true, [[f.id, "succeeded", [pull("result-step")]]]])
check("result", "【受け入れ条件2】結果が execution.succeeded の Event 1つになり、PR の URL と元の issue を持つ", (f) => f.events.map((e: F) => [e.type, e.after.artifactUrls, e.after.executionId, e.resource_id]), (f: F) => [["execution.succeeded", [pull("result-step")], f.id, `github:example/result-step#${f.number}`]])
check("result", "tick をさらに2回呼んでも、Event は1つのままで、状態を読み直さない", (f) => [f.later, f.reads], (f: F) => [1, f.states.length - 1])

check("chain", "【受け入れ条件3】終わった仕事の結果で、次の Hook が1回だけ動く", (f) => [f.once, f.later], (f: F) => [[{ text: `PRができた: ${pull("chain-done")}`, issue: `https://github.com/example/chain-done/issues/${f.number}` }], 1])
check("chain", "次の Hook の実行は、1つめの実行の結果の Event から作られ、深さが1になる", (f) => [f.second, f.source], (f: F) => [[[1, "sent"]], [{ type: "execution.succeeded", cause: f.first }]])
check("chain", "条件に書いていない Hook の仕事も終わっているが、次の Hook は動かない", (f) => [f.unrelated, f.later], [["execution.succeeded"], 1])

check("question", "質問で止まった仕事が needs_input になり、質問の文が介入の一覧に出る", (f) => [f.states, f.listed], (f: F) => [["queued", "needs_input"], [{ id: `${f.id}:question`, kind: "question", question: f.error, runId: f.runId }]])
check("question", "人の番が来たことを、README の Hook が1回だけ知らせる", (f) => f.told, ["intervention.requested"])
check("question", "issue などの元の物が無い Event の承認でも、README の Hook が知らせる", (f) => f.bareTold, ["intervention.requested: question-bare（）"])
check("question", "文の無い answer は 400 で、続きを頼まない", (f) => [f.empty, f.early], [400, 0])
check("question", "人の答えを、同じ run の /messages へ1回だけ送る", (f) => [f.given, f.messages.map(request), f.replies], (f: F) => [{ ...ANSWERED, decision: "answer" }, [{ ...askedFor("", 0), path: `/api/runs/${f.runId}/messages`, body: { text: "B にする" } }], 1])
check("question", "【受け入れ条件3】答えの後の仕事が succeeded まで進み、結果の Event ができる", (f) => [f.resumed, f.sameThread, f.artifacts, f.events], [["queued", "succeeded"], true, [pull("question-ask")], [["execution.succeeded", 1]]])

check("review", "policy.review のある Hook の仕事が成功すると、確認の介入が1つずつできる", (f) => f.listed, (f: F) => f.made.map((id: string) => [id, "review", 1]))
check("review", "approve した分だけ、次の Hook が動く。reject では動かない", (f) => [f.answers, f.calls], [[ANSWERED, { ...ANSWERED, decision: "reject" }], [{ pr: pull("review-a-done"), text: "見た" }]])

check("recheck", "delayMinutes の間は、承認も頼まずに待つ", (f) => f.delayed, times(2, { ...ASKING, approval: null }))
check("recheck", "【設計の6.3】待つ処理をした後に状態を見直し、閉じた issue は送らず、開いている issue だけ承認を頼む", (f) => f.rechecked, [ASKING, { status: "skipped", approval: null, error_code: "condition" }])
check("recheck", "【設計の付録B】承認待ちのまま1時間後の tick を流しても、行を拾い直さず、介入も増やさず、送らない", (f) => f.hourLater, { unchanged: true, asked: 1, events: 1, calls: 0 })
check("recheck", "【設計の付録B】その後に承認すると1回だけ送り、tick をさらに呼んでも増えない", (f) => [f.answer, f.sent, f.later], [ANSWERED, ["開いたまま"], { calls: ["開いたまま"], states: [{ status: "sent", approval: "approved", error_code: null }, { status: "skipped", approval: null, error_code: "condition" }] }])

check("race", "approve が先に通った回と、reject が先に通った回の両方がある", (f) => [...new Set(f.rounds.map((r: F) => r.winner.decision))].sort(), ["approve", "reject"])
check("race", "【受け入れ条件4】2人が同時に答えると、200 が1つと 409 が1つで、409 は先の人の答えを返す", (f) => f.rounds.map((r: F) => [r.codes, r.loser]), (f: F) => f.rounds.map((r: F) => [[200, 409], { http: 409, status: "resolved", ...r.winner }]))
check("race", "【受け入れ条件4】送った要求は、approve が通れば1つ、reject が通れば0。答えの Event は1つ", (f) => f.rounds.map((r: F) => [r.sent, r.resolved]), (f: F) => f.rounds.map((r: F) => [r.winner.decision === "approve" ? 1 : 0, [r.winner.decision]]))
check("race", "別の人が後から答えても 409 で、要求は二重にならない", (f) => f.rounds.map((r: F) => [r.third, r.later, r.execution.status]), (f: F) => f.rounds.map((r: F) => [{ http: 409, status: "resolved", ...r.winner }, r.sent, r.winner.decision === "approve" ? "sent" : "cancelled"]))

check("access", "【受け入れ条件4】介入の一覧を、人と、読むトークンと、Hook のトークンが読める。JWT の無い要求と、一覧に無いトークンは 403", (f) => f.list, { none: 403, read: 200, hook: 200, other: 403, person: 200 })
check("access", "【受け入れ条件4】サービストークンの respond は、どれも 403", (f) => f.respond, { none: 403, read: 403, hook: 403, other: 403 })
check("access", "トークンは policy.approval を外せず、承認の要る宛先へは approval: false の Hook を作っても承認を待つ", (f) => [f.unlock, f.waiting], [403, { own: ASKING, guarded: ASKING, calls: 0 }])
check("access", "人が approve した1件だけを送る", (f) => [f.person, f.calls], [ANSWERED, [1, 0]])

const sum = (counts: number[]) => counts.reduce((a, b) => a + b, 0)
const within = (counts: number[], limit: number) => counts.every((n) => between(n, 0, limit))
check("limits", "1回の tick で送るのは SENDS_PER_TICK 件まで。残りは次の tick が送り、漏れも重なりも無い", (f) => [within(f.sends, f.sendsPerTick), f.sends.length >= 2, sum(f.sends), f.later, f.keys, f.runs], (f: F) => [true, true, ...times(4, f.total)])
check("limits", "1回の tick で状態を読むのは CHECKS_PER_TICK 件まで。残りは次の tick が読む", (f) => [within(f.checks, f.checksPerTick), f.checks.length >= 2, sum(f.checks)], (f: F) => [true, true, f.total])
check("limits", "枠を超えた分も含めて、結果の Event が1件に1つずつできる", (f) => f.events, (f: F) => times(f.total, ["execution.succeeded"]))

check(
  "runfail",
  "失敗した仕事の実行が、一覧と1件の両方で、元の issue、Hook の名前、失敗の符号、やり直せる時刻を返す",
  (f) => f.failures.map((e: F) => ({ ...e, resource: { ...e.resource, id: e.resource.id.replace(/#\d+$/, ""), url: e.resource.url.replace(/\/\d+$/, ""), title: typeof e.resource.title } })),
  ["fail", "fail", "done", "fail", "fail", "fail"].flatMap((mode) =>
    times(2, {
      mode,
      resource: { id: `github:example/runfail-${mode}`, title: "string", url: `https://github.com/example/runfail-${mode}/issues`, repo: `example/runfail-${mode}` },
      hookName: "runfail",
      code: mode === "fail" ? "claude_limit" : null,
      retryAt: mode === "fail" ? "2030-01-02T03:04:05.000Z" : null,
    }),
  ),
)
check("runfail", "stopOnRunFailures の Hook は、run の失敗で1つ足し、成功で0に戻し、3回続けて失敗すると止まる", (f) => f.seq.map((s: F) => [s.mode, s.runState, s.failures, s.enabled]), [["fail", "failed", 1, 1], ["fail", "failed", 2, 1], ["done", "succeeded", 0, 1], ["fail", "failed", 1, 1], ["fail", "failed", 2, 1], ["fail", "failed", 3, 0]])
check("runfail", "止まった理由と失敗の数が、D1、API、画面の data 属性で consecutive_run_failures と読める", (f) => [f.row, f.api, f.screen], [{ enabled: 0, consecutive_failures: 3, stopped_reason: "consecutive_run_failures" }, { enabled: false, stoppedReason: "consecutive_run_failures", consecutiveFailures: 3 }, { list: "auto-stopped", detail: "consecutive_run_failures" }])
check("runfail", "hook.stopped の Event を1つ書き、README の Hook が1回だけ知らせる", (f) => [f.stopped, f.told], (f: F) => [[{ reason: "consecutive_run_failures", consecutiveFailures: 3, executionId: f.lastId, errorCode: null, name: "runfail" }], ["Hookが止まった: runfail（consecutive_run_failures）"]])
check("runfail", "止まった後のラベルでは実行を作らない", (f) => f.afterStop, { label: true, made: 6 })
check("runfail", "track の無い Hook が Retry-After の無い 429 で待ったまま期限が切れると、execution.expired を1つ書く", (f) => [f.expired.limited, f.expired.statuses, f.expired.events, f.expired.failedEvents], [["pending/limited"], ["expired/limited"], [{ type: "execution.expired", depth: 1, status: "expired", hookName: "runfail-429", responseStatus: 429 }], 0])
check("runfail", "execution.expired で動く Hook が1回だけ知らせる", (f) => f.expired.told.filter((m: F) => m.hookName === "runfail-429"), [{ hookName: "runfail-429", status: "expired", count: 1 }])
check("runfail", "届いた時点で期限を過ぎていた60件は、1回目の tick で50件を溜めて Event を書かず、2回目で合計60件の execution.expired を1つ書き、溜めた行を消す", (f) => [f.old.halfway, f.old.finished], (f: F) => [{ held: [50], events: 0 }, { held: [], events: [{ resource: null, depth: 1, count: 60, last: f.old.lastId }] }])
check("runfail", "その60件は送らずに expired のまま残し、知らせる Hook は1回だけ送る", (f) => [f.old.statuses, f.old.made, f.old.sent, f.expired.told.filter((m: F) => m.hookName === "runfail-old")], [["expired"], 60, 0, [{ hookName: "runfail-old", status: "expired", count: 60 }]])

// ラベルごとの、Yonabe に届く要求の数。2は、いまの経路と Hook の両方が頼む期間
const POSTS: Record<string, number> = { now: 1, beforeEnable: 1, both: 2, overlap: 2, beforeHookOnly: 2, cut: 2, hookOnly: 1, approved: 1, unopened: 1, beforeBack: 1, backBoth: 2, backNow: 1 }
const numberOf = (f: F, name: string): number => f.labels[name].number
const issueRow = (f: F, name: string, over: F) => ({ delivery: f.labels[name].delivery, outcome: "accepted", hook: null, ...over })
const tableRow = ({ delivery, outcome, hook, run }: F) => ({ delivery, outcome, hook, run })

check("move", "【受け入れ条件1】同じ鍵の2つの POST が run 1つになる", (f) => ["both", "overlap", "beforeHookOnly", "cut", "backBoth"].map((name) => f.counts[name]), times(5, { posts: 2, runs: 1 }))
check("move", "止まる時間も二重の起動も無い。移す前から戻した後まで、切り替えの直前に付けたラベルも、run がちょうど1つ", (f) => Object.entries(f.counts).map(([name, c]) => [name, (c as F).runs]), Object.keys(POSTS).map((name) => [name, 1]))
check("move", "どちらの経路が頼んだかが、ラベルごとの POST の数に合う。鍵の無い要求は無い", (f) => [Object.fromEntries(Object.entries(f.counts).map(([name, c]) => [name, (c as F).posts])), f.orphans], [POSTS, 0])
check("move", "止めたまま作った Hook の test は、自分のラベルだけに当たり、何も送らない", (f) => [f.tried, f.now.executions, f.now.request.length], [[true, false], 0, 1])
check("move", "【受け入れ条件1】Hook の要求は、path、本文、header、鍵がいまの経路と同じ", (f) => [f.only.request.map((c: F) => [request(c), c.key]), f.now.request.map((c: F) => [request(c), c.key])], (f: F) => ["hookOnly", "now"].map((name) => [[askedFor("move", numberOf(f, name)), f.labels[name].delivery]]))
check("move", "両方が動く間は、Hook の応答が 200 で、run が画面の run と同じ（README の表）", (f) => [f.both.status, f.both.responseStatus, f.both.page.map(tableRow)], (f: F) => ["sent", 200, [issueRow(f, "both", { run: f.both.runId })]])
check("move", "いまの経路が応答を待つ間に Hook が送る場面を、確かに作れている", (f) => [f.overlapping, f.cut.before, f.cut.restarted], times(3, "pending"))
check("move", "いまの経路が途中で落ちても、Hook が同じ run を受け取り、画面に出る", (f) => [f.cut.page.map((p: F) => [p.outcome, p.hook, p.run !== ""]), f.counts.cut], [[["accepted", null, true]], { posts: 2, runs: 1 }])
check("move", "動いている run のある issue に付け直しても、run は増えない。画面は「動いている run あり」", (f) => [f.again, tableRow(f.onlyAgain.page[0]), f.onlyAgain.posts], (f: F) => [{ posts: 2, rows: { outcome: "active", run_id: f.both.runId, http_status: 409 }, runs: 1 }, { delivery: f.onlyAgain.delivery, outcome: "active", hook: null, run: f.only.run }, 1])
check("move", "yonabe.hook があると、受け口は頼まず、tick の後に Hook だけが1回頼む", (f) => [f.only.before, f.only.waiting.map((p: F) => [p.outcome, p.hook, p.result]), f.only.request.length, f.only.page.map(tableRow)], (f: F) => [0, [["pending", "undecided", "Hook に任せた"]], 1, [issueRow(f, "hookOnly", { run: f.only.run })]])
check("move", "許していない人のラベルは、どの設定でも頼まない", (f) => [f.now.stranger, f.only.stranger], [0, [0, "skipped"]])
check("move", "422 で断られ続けても Hook は止まらず、1件ずつ「断られた」と出て、README の Hook が知らせる", (f) => [f.refused.posts, f.refused.enabled, f.refused.pages, f.refused.told, f.stops], (f: F) => [f.refused.wanted, 1, times(f.refused.wanted, "rejected"), f.refused.wanted, 0])
check("move", "承認を付けると、人が approve するまで頼まない。画面は「承認待ち」の行になる", (f) => [f.screen.held, f.screen.answer, f.screen.approved, f.counts.approved], [{ page: ["approval"], posts: 0 }, ANSWERED, ["accepted"], { posts: 1, runs: 1 }])
check("move", "頼まない理由が画面で分かれる（条件に合わない、429、Hook が止まっている、有効にする前）", (f) => [f.screen.unmatched, f.screen.paused, f.screen.stopped, f.screen.beforeHook, f.screen.offPosts], [{ page: ["unmatched"], posts: 0 }, { page: ["limited"], until: true }, ["stopped"], ["before-hook"], 0])
check("move", "戻す手順の2の後は、送る前の実行が残っていない", (f) => [f.back.ticked, f.back.left, f.counts.beforeBack], [true, 0, { posts: 1, runs: 1 }])
check("move", "戻した後は、いまの経路だけが頼み、画面に run が出る", (f) => [f.back.page.map((p: F) => [p.outcome, p.hook, p.run !== ""]), f.counts.backNow], [[["accepted", null, true]], { posts: 1, runs: 1 }])
check("move", "戻す前に開かなかった issue は「送信中」のまま残る", (f) => f.back.unopened.map((p: F) => [p.outcome, p.hook, p.result]), [["pending", null, "送信中"]])
check("move", "yonabe.hook を書き直して開くと正しい結果になり、もう一度戻しても残る", (f) => [f.reopened.map(tableRow), f.kept.map(tableRow)], (f: F) => times(2, [issueRow(f, "unopened", { run: f.unopened.run })]))
check("move", "待たずに Hook を止めると、出し直す直前のラベルは頼まれない（README が待つように書く理由）", (f) => f.early.posts, 0)
check("全体", "署名つきの JWT が、証拠のどのファイルにも無い", (all) => all.end.jwts, [])

judge()
