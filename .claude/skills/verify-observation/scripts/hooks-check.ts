// hooks-local.sh の判定。hooks-drive.ts が書いた facts.json だけを読む。
// 使い方: bun hooks-check.ts [--self-test] <facts.json> <場面…>
import { between, check, judge, times, wanted, type F } from "./check-lib"

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

const PARTS: Record<string, string[]> = {
  "event-crash": ["event-crash:before", "event-crash:down", "event-crash:after"],
  "core-gap": ["core-gap:before", "core-gap:down", "core-gap:after"],
  "in-flight": ["in-flight:before", "in-flight:down", "in-flight:after"],
  off: ["off:before", "off:after", "off:again"],
}
for (const scene of wanted) check(scene, "最後まで流れた", (f) => ({ parts: f.parts, errors: f.errors }), { parts: PARTS[scene] ?? [scene], errors: [] })

check("basic", "tick を呼ぶまで送らない", (f) => f.unsent, 0)
check("basic", "1つの Event で1回だけ送る。次の tick でも、同じ delivery の再送でも増えない", (f) => f.calls.length, 1)
check("basic", "再送は受け口で重複になる", (f) => f.again, (f: F) => ({ ok: true, stored: false, reason: "duplicate delivery" }))
check("basic", "実行の id は <Hook>:<Event>", (f) => f.executions.map((e: F) => [e.id, e.event_id, e.status, e.attempts, e.response_status, e.depth, e.hook_version]), (f: F) => [[`${f.hook}:${f.eventId}`, f.eventId, "sent", 1, 202, 0, 1]])
check("basic", "引用符のある題でも本文の JSON の形は変わらず、番号は数のまま届く", (f) => f.calls[0]?.raw, (f: F) => JSON.stringify({ text: f.title, number: f.number }))
check("basic", "method、path、既定の header、差し込んだ秘密の値", (f) => {
  const { method, path, headers } = f.calls[0] ?? { headers: {} }
  return [method, path, ...["content-type", "user-agent", "idempotency-key", "x-observation-execution", "authorization"].map((h) => headers[h])]
}, (f: F) => ["POST", "/basic/ok", "application/json", "observation", `${f.hook}:${f.eventId}`, `${f.hook}:${f.eventId}`, "Bearer fake-dest-token"])
check("basic", "executions の要求は、秘密の値の名前のまま残る", (f) => JSON.parse(f.executions[0]?.request ?? "{}").headers?.authorization, "Bearer {{secret.token}}")
check("basic", "宛先が返した秘密の値は、応答の先頭でも伏せる", (f) => JSON.parse(f.executions[0]?.response_excerpt ?? "{}"), { nth: 1, received: "Bearer ***" })
check("basic", "有効な Hook の作成は版1だけを書く", (f) => f.versions.map((v: F) => v.version), [1])

check("api", "知らないキーと知らない宛先を、400 で一度に返す", (f) => [f.refused.twoMistakes.status, f.refused.twoMistakes.details >= 2, f.refused.twoMistakes.error], [400, true, "string"])
check("api", "本文に秘密の値を書いた定義を断る", (f) => [f.refused.secretInBody.status, f.refused.secretInBody.details >= 1], [400, true])
check("api", "断った定義では何も書かない", (f) => f.refusedWrites, false)
check("api", "enabled を省くと、止まったまま作る", (f) => f.created, { enabled: false, version: 1, name: "api" })
check("api", "止まっている Hook は動かない", (f) => f.whileOff.executions, 0)
check("api", "test は過去の Event に当てて要求を返し、秘密の値を差し込まない", (f) => [f.tested.matched, f.tested.request?.path, f.tested.request?.headers?.authorization, f.tested.request?.body?.text], [true, "/api-v1/ok", "Bearer {{secret.token}}", "止まっている間"])
check("api", "test に eventId を渡すと、その1件の外れた結果を返す", (f) => f.tested.other, [{ eventId: true, matched: false, request: null }])
check("api", "test は送らず、何も書かない", (f) => [f.tested.calls, f.tested.wrote], [0, false])
check("api", "版の違う PATCH は 409 で、何も変えない", (f) => [f.stale.status, f.stale.enabled, f.stale.error], [409, 0, "string"])
check("api", "有効にした後の Event だけで動く", (f) => f.enabled, { enabled: true, texts: ["有効にした後"] })
check("api", "定義を変えると版が進み、次の Event から新しい版で送る", (f) => [f.changed.version, f.changed.v1, f.changed.v2, f.changed.used], [2, 1, ["変えた後"], [1, 2]])
check("api", "前の版は残り、GET で読める", (f) => [f.changed.kept, f.changed.shown], [[1, 2], [1, 2]])
check("api", "止めると、待っている実行を取り消し、有効に戻しても送らない", (f) => [f.stopped.enabled, f.stopped.cancelled, f.stopped.v2], [false, { status: "cancelled", error_code: "hook_stopped", attempts: 0 }, 1])
check("api", "止めている間の Event では、有効に戻した後も動かない", (f) => f.stopped.firedForStopped, 0)
check("api", "止まっている Hook への run と retry は 409 で、行が増えも変わりもしない", (f) => [f.stopped.refused, f.stopped.untouched], [[409, 409], true])
check("api", "人が止めたときは、止まったことの Event を書かない", (f) => f.stopped.events, 0)
check("api", "run の実行の id は m で始まる別の形", (f) => f.retried.manualId, true)
check("api", "retry は、取り消した実行を同じ鍵で1回送る", (f) => [f.retried.ok, f.retried.status, f.retried.keys, f.retried.text], [true, "sent", [true], "有効にした後"])
check("api", "送り終えた実行への retry は 409", (f) => f.retried.again, 409)
check("api", "GET /api/executions は hook と status で絞る", (f) => f.stopped.listed, [[true, "cancelled"]])
check("api", "GET /api/executions は limit 件を新しい順に返す", (f) => [f.read.listed, f.read.newestFirst], [times(2, [true, "sent"]), true])
check("api", "GET /api/executions/:id は要求と応答を返し、どちらにも秘密の値が無い", (f) => [f.read.authorization, f.read.excerpt?.includes("***")], ["Bearer {{secret.token}}", true])
check("api", "GET /api/hooks は、Hook と tick の時刻と Polling の状態を返す", (f) => [f.read.hook, f.read.tick, f.read.polls], [true, [true, null], ["watch:state"]])
check("api", "DELETE は Hook を消し、版と実行を残し、待っている実行を取り消す", (f) => [f.deleted.hooks, f.deleted.versions, f.deleted.executions, f.deleted.active, f.deleted.newCalls, f.deleted.get], [0, 2, 4, 0, 0, 404])

check("copied-first", "写す台本が先に Event を書いた形になっている", (f) => [f.copied, f.stored, f.events], [true, true, [true]])
check("copied-first", "写した Event で1回だけ送る", (f) => [f.numbers, f.statuses], [[true], ["sent"]])

check("old", "古い Event を5,000件写し、判定がその後ろまで進んだ", (f) => [f.copied, f.position >= f.newest], [5001, true])
check("old", "有効にした時刻より前の Event では、1件も動かない", (f) => f.statuses, [])
check("old", "受けてから24時間を過ぎた Event は、送らずに expired の行を残す", (f) => [f.dayStatuses, f.calls], [["expired"], 0])
check("old", "写した後に届いた Event では送り、expired は retry で送る", (f) => f.after, { fresh: 1, retried: true, day: 1 })

check("overlap", "webhook と tick を重ねても、32件が1回ずつ届く", (f) => f.arrived, (f: F) => f.sent)
check("overlap", "32件とも別の鍵で、1回目で送れている", (f) => [f.sent.length, f.keys, f.executions], [32, 32, times(32, ["sent", 1])])

check("limited", "429 で止まり、2件目を送らない", (f) => f.held.calls, 1)
check("limited", "止める時刻は Retry-After の10分後で、API でも同じ値を返す", (f) => [between(f.held.pausedFor, 10 * MINUTE, 10 * MINUTE + 15_000), f.held.shown], [true, true])
check("limited", "429 を受けた1件はその時刻まで待ち、もう1件は期限の時刻に止め置く。どちらも pending のままで、429 は回数にも失敗にも数えない", (f) => [f.held.executions, f.held.failures], [[{ status: "pending", attempts: 0, waits: "paused_until" }, { status: "pending", attempts: 0, waits: "held" }], 0])
check("limited", "止まっている間は、新しい Event が来ても1回も送らず、止め置く", (f) => [f.still.calls, f.still.executions], [1, [["pending", "paused_until"], ["pending", "held"], ["pending", "held"]]])
check("limited", "時刻を過ぎたら 429 を受けた1件を先に送り、通ったら止め置いた分を戻して1回ずつ送る。429 だった分は同じ鍵で送る", (f) => f.released, { calls: 4, keys: 3, sameKey: 2, executions: times(3, ["sent", 1]), enabled: 1 })
check("limited", "人が止めて有効に戻すと、429 の待ちが消える", (f) => [f.resumed.wasPaused, f.resumed.paused], ["number", null])
check("limited", "戻した後の Event はすぐ送り、止めたときに待っていた実行は送らない", (f) => [f.resumed.texts, f.resumed.statuses], [["止まる前", "戻した後"], ["cancelled", "sent"]])

const step = (calls: number, status: string, attempts: number, code: string | null = "transient") => [calls, status, code, attempts]
check("failing", "502 は、時刻が来るまで送り直さず、3回で failed になる", (f) => f.steps.map((s: F) => [s.calls, s.status, s.code, s.attempts]), [step(1, "pending", 1), step(0, "pending", 1), step(1, "pending", 2), step(0, "pending", 2), step(1, "failed", 3), step(0, "failed", 3)])
// 送る時刻は応答を受けた時刻から数え、updated_at は結果を書く時刻なので、間が少し短く出ることがある
const waited = (value: number, delay: number) => between(value, delay - 1_000, delay)
check("failing", "やり直しの間隔は1分と5分", (f) => [waited(f.steps[0].waits, MINUTE), waited(f.steps[2].waits, 5 * MINUTE)], [true, true])
check("failing", "3回とも同じ鍵で送る", (f) => f.keys, 1)
check("failing", "3回やり直した実行は、失敗1件に数える", (f) => f.hook, { enabled: 1, failures: 1 })
check("failing", "転送は追わず、1回で failed になる", (f) => f.redirect, { calls: 1, landed: 0, statuses: ["failed/rejected"] })
check("failing", "別の宛先の秘密の値は使えず、送らずに failed になる", (f) => f.bare, { calls: 0, statuses: ["failed/config"] })
check("failing", "差し込む値が無い要求は、送らずに failed になり、失敗に数える", (f) => f.absent, { statuses: ["failed/template"], request: null, failures: 1 })

check("late", "10秒で応答を待つのをやめ、一時的なエラーにする", (f) => [between(f.took, 9_500, 14_000), f.calls, f.status, f.code, f.attempts], [true, 1, "pending", "transient", 1])

check("stop", "401 は1件に1回ずつ送り、3件で止まる", (f) => [f.denied.calls, f.denied.keys], [3, 3])
check("stop", "残りの2件は取り消し、止まった後の Event では行を作らない", (f) => f.denied.statuses, [...times(3, "failed/rejected"), ...times(2, "cancelled/hook_stopped")])
check("stop", "止まった理由、時刻、失敗の数が D1 と API で読める", (f) => [f.denied.row.enabled, f.denied.row.stopped_reason, f.denied.row.consecutive_failures, f.denied.shown.enabled, f.denied.shown.stoppedReason, f.denied.shown.consecutiveFailures, Date.parse(f.denied.shown.stoppedAt)], (f: F) => [0, "consecutive_failures", 3, false, "consecutive_failures", 3, f.denied.row.stopped_at])
check("stop", "止まったことの Event を、設計7.4の値で1行だけ書く", (f) => f.denied.events.map((e: F) => ({ ...e, after: JSON.parse(e.after) })), (f: F) => {
  const at = f.denied.row.stopped_at
  const id = f.denied.row.id
  return [{ source: "hook", type: "hook.stopped", dedup_key: `${id}:${at}`, resource_id: `hook:${id}`, actor: null, occurred_at: at, received_at: at, before: null, after: { hookId: id, name: "stop-denied", version: 1, reason: "consecutive_failures", consecutiveFailures: 3, executionId: f.denied.third, errorCode: "rejected" }, payload: null, cause_execution_id: null, depth: null }]
})
check("stop", "知らせの Hook が1回だけ送る", (f) => f.denied.notified, (f: F) => [{ text: "Hookが止まった: stop-denied（consecutive_failures）", hookId: f.denied.row.id }])
check("stop", "1時間の上限に達した Hook は、上限の数だけ送って止まる", (f) => [f.hourly.calls, f.hourly.statuses, f.hourly.enabled, f.hourly.reason], [2, [...times(2, "sent"), ...times(2, "cancelled/hourly_limit")], 0, "hourly_limit"])
check("stop", "上限で止まったことも、Event を1行書き、1回だけ知らせる", (f) => [f.hourly.events.map((e: F) => [e.reason, e.executionId, e.errorCode]), f.hourly.notified.map((n: F) => n.text)], [[["hourly_limit", null, null]], ["Hookが止まった: stop-hourly（hourly_limit）"]])
check("stop", "人が止めたときは、Event も知らせも無い", (f) => f.manual, { events: 0, notified: 0, reason: null })
check("stop", "有効に戻すと、失敗の数と理由が消え、取り消した分は送らない", (f) => f.restarted, { enabled: true, failures: 0, reason: null, calls: 3 })
check("stop", "知らせの Hook は、止まった2つの分だけ送り、有効のまま", (f) => f.all, { notifyCalls: 2, notifyEnabled: 1 })

const WAIT = 4320 * MINUTE
check("delay", "合う Event ごとに、3日後を待つ行を作り、要求はまだ組み立てない", (f) => f.waiting, times(2, { status: "waiting", request: null, waits: WAIT, lives: WAIT + DAY }))
check("delay", "時刻の前は送らない", (f) => f.early, { calls: 0, statuses: ["waiting", "waiting"] })
check("delay", "時刻が来たときの担当者で判定し、付いた方は送らない", (f) => [f.due.statuses, f.due.numbers], [["sent", "skipped/condition"], [true]])
check("delay", "待っている間に定義を変えても、発火したときの版で送る", (f) => f.due.v2, 0)

const ASKING = { status: "waiting", approval: "pending", error_code: null, attempts: 0 }
// 手元は DEV_NO_AUTH なので、答えた人のメールは null になる
const APPROVED = { http: 200, status: "resolved", decision: "approve", text: "送ってよい", respondedBy: null }
check("approval", "承認の要る宛先へは、tick を3回呼んでも送らず、承認を待つ", (f) => [f.asked.calls, f.asked.execution], [0, ASKING])
check("approval", "GET /api/interventions は、答えを待つ1件だけを返す", (f) => f.asked.listed, (f: F) => [f.asked.id])
check("approval", "GET /api/interventions/:id は、送る要求を、秘密の値の名前のまま返す", (f) => {
  const { id, kind, status, request } = f.asked.shown
  return [id, kind, status, request.target, request.headers.authorization]
}, (f: F) => [`${f.asked.id}:approval`, "approval", "pending", "guarded", "Bearer {{secret.token}}"])
check("approval", "approve は、答えた人が null でも通り、次の tick までは送らない", (f) => [f.approved.answer, f.approved.calls], [APPROVED, 0])
check("approval", "2回目の答えは 409 で、先の答えを返す", (f) => f.approved.again, { ...APPROVED, http: 409 })
check("approval", "承認した実行を1回だけ送る", (f) => [f.sent.calls.map((c: F) => c.headers["idempotency-key"]), f.sent.execution], (f: F) => [[f.asked.id], { status: "sent", approval: "approved", error_code: null, attempts: 1 }])
check("approval", "method、path、本文のバイト列、header が、承認したときの要求と同じ", (f) => {
  const { method, path, raw, headers } = f.sent.calls[0]
  return [method, path, raw, Object.keys(f.asked.shown.request.headers).map((name) => [name, headers[name]])]
}, (f: F) => {
  const { method, path, body, headers } = f.asked.shown.request
  return [method, path, JSON.stringify(body), Object.entries(headers).map(([name, value]) => [name, (value as string).replace("{{secret.token}}", "fake-guarded-token")])]
})
check("approval", "reject した実行は送らず、cancelled にする", (f) => [f.rejected.answer, f.rejected.execution, f.rejected.calls], [{ ...APPROVED, decision: "reject", text: "送らない" }, { status: "cancelled", approval: "rejected", error_code: "rejected_by_person", attempts: 0 }, 1])
check("approval", "答えの無いまま Hook を止めると、介入も cancelled になり、一覧から消える", (f) => [f.stopped.execution, f.stopped.shown, f.stopped.listed], [{ ...ASKING, status: "cancelled", error_code: "hook_stopped" }, "cancelled", []])
check("approval", "止めた実行を retry すると承認待ちに戻り、tick を呼んでも送らない", (f) => f.retried, (f: F) => ({ http: 200, execution: ASKING, shown: "pending", listed: [f.stopped.id], calls: 1 }))

check("cooldown", "窓の中の2件目は、送らずに skipped（cooldown）にする", (f) => [f.sent, f.statuses], [["1件目"], ["sent", "skipped/cooldown"]])
check("cooldown", "2件の Event の Resource は、同じ issue になっている", (f) => f.resources, (f: F) => times(2, `github:example/cooldown#${f.number}`))

check("schedule", "timezone の無い予定と、5分より短い間隔を断る", (f) => [f.refused.noZone.status, f.refused.tooOften.status], [400, 400])
check("schedule", "次の時刻は、東京の平日9時", (f) => f.first.next, (f: F) => f.first.expected)
check("schedule", "時刻の前は Event を書かず、送らない", (f) => [f.first.events, f.first.calls], [0, 0])
check("schedule", "過ぎた予定が何回あっても、最も古い予定の Event を1つだけ書く", (f) => f.fired.events.map(({ received_at, ...e }: F) => ({ ...e, payload: JSON.parse(e.payload) })), (f: F) => [{ source: "schedule", type: "schedule.triggered", dedup_key: `${f.fired.hook}:${f.fired.missed}`, occurred_at: f.fired.missed, payload: { hookId: f.fired.hook, scheduledAt: new Date(f.fired.missed).toISOString() } }])
check("schedule", "その予定で1回だけ送る", (f) => [f.fired.bodies, f.fired.statuses], (f: F) => [[{ at: new Date(f.fired.missed).toISOString(), hook: f.fired.hook }], ["sent"]])
check("schedule", "ほかの時刻の Hook は動かない", (f) => [f.fired.other, f.fired.otherStatuses], [0, []])
check("schedule", "次の時刻は、今より後に進む", (f) => f.fired.next, (f: F) => f.fired.expected)

check("chain", "最初の Event を積み、同じ鍵の2回目は重複として 200 を返す", (f) => [f.root.body.stored, f.duplicate.status, f.duplicate.body], [true, 200, { ok: true, stored: false, reason: "duplicate" }])
check("chain", "深さ0から4までの5回だけ送る", (f) => f.calls, [0, 1, 2, 3, 4])
check("chain", "深さは、きっかけの実行の深さに1を足した値になる", (f) => f.events.map((e: F) => [e.source, e.dedup_key, e.depth ?? 0]), times(6, 0).map((_, i) => ["manual", `chain-${i}`, i]))
check("chain", "どの Event からも、きっかけの実行と Event をたどれる", (f) => f.events.map((e: F) => e.cause_execution_id), (f: F) => [null, ...f.executions.slice(0, 5).map((e: F) => e.id)])
check("chain", "深さ5の Event では、送らずに skipped の行を1つだけ残す", (f) => f.executions.map((e: F) => [e.depth, e.status, e.code]), [...times(5, 0).map((_, i) => [i, "sent", null]), [5, "skipped", "depth_limit"]])
check("chain", "予約した type、無い実行、source の指定、鍵の無い Event、JSON でない本文を 400 で断る", (f) => [f.refused.reserved, f.refused.unknownCause, f.refused.source, f.refused.noKey, f.refused.notJson], times(5, 400))
check("chain", "人の書き込みは、JSON でない content-type と、別のサイトからのものを 403 で断る", (f) => [f.refused.form, f.refused.crossSite], [403, 403])
check("chain", "256KBを超える本文は、長さの header があってもなくても 413 で断る", (f) => f.tooLarge, [413, 413])
check("chain", "断った Event は積まない", (f) => f.refusedRows, 0)

const STEPS = ["first", "same", "changed", "kept", "back"]
const looks = (f: F, key: string) => STEPS.map((s) => f.steps[s][key])
const PATH_TEMPLATE = "/path-secret/{{secret.room}}/{{secret.path_token}}/echo-url?wait=true"
check("path-secret", "path の秘密の値は送る直前に入り、宛先に1回だけ届く。header の値も今までどおり届く", (f) => f.received, [["POST", "/path-secret/998877665544332211/tok_PATH-fake_0123456789/echo-url?wait=true", "Bearer fake-dest-token"]])
check("path-secret", "executions の要求、API の定義、API の実行には目印のまま残る", (f) => f.stored, times(3, PATH_TEMPLATE))
check("path-secret", "相手が返した URL は、path に入れた値を目印に戻して残す", (f) => f.result, (f: F) => ["sent", 200, `${f.origin}${PATH_TEMPLATE}`])
check("path-secret", "path の形を変える値は入れずに、送らないで config で失敗にする。文には名前だけを書く", (f) => f.refused, ["failed", "config", "HOOK_SECRETS の dest の wide は path に入れられない。使える文字は、英数字と . _ ~ : - だけで、.. は使えない", 1])
check("path-secret", "Hook と実行の画面は開け、Hook と送った実行の画面には目印が出る", (f) => f.pages, [["hooks", 200, true], ["executions", 200, true], ["executions", 200, false], ["hooks", 200, false], ["settings", 200, false]])
const DISCORD_PATH = "/api/webhooks/{{secret.webhookId}}/{{secret.webhookToken}}?wait=true"
const DISCORD_SENT = "/api/webhooks/112233445566778899/fake-notify-token_0123?wait=true"
const DISCORD_AGENT = "DiscordBot (https://observation.example.com, 1.0)"
// 長い形と短い形で違ってよいのは、届くポートと、実行ごとに違う id だけ
const SAME_EXCEPT = ["host", "x-observation-execution", "idempotency-key"]
const sameParts = (c: F | undefined) => c && { method: c.method, path: c.path, body: c.body, headers: Object.entries(c.headers).filter(([name]) => !SAME_EXCEPT.includes(name)).sort(([a], [b]) => (a < b ? -1 : 1)) }
check("notify", "短い形は、同じ文を書いた長い形と、同じ method、path、本文、header で送る", (f) => [f.long.length, f.short.length, sameParts(f.short[0])], (f: F) => [1, 1, sameParts(f.long[0])])
check("notify", "短い形は、既定の通知先の path に秘密の値を入れ、Discord の決まりの header と本文で送る", (f) => f.short.map((c: F) => [c.method, c.path, c.headers["user-agent"], c.body]), (f: F) => [["POST", DISCORD_SENT, DISCORD_AGENT, { content: `新しいissue: 通知 @everyone\nhttps://github.com/example/notify/issues/${f.number}`, allowed_mentions: { parse: [] } }]])
check("notify", "action を省くと、Hook の名前、Event の種類、資源の URL の文で送る", (f) => f.bare.map((c: F) => [c.path, c.body]), (f: F) => [[DISCORD_SENT, { content: `notify-bare: github.issue.created\nhttps://github.com/example/notify-bare/issues/${f.plain}`, allowed_mentions: { parse: [] } }]])
check("notify", "資源の無い Event（時刻）では、URL の無い文で送る", (f) => [f.scheduledType, f.timed], ["schedule.triggered", ["notify-schedule: schedule.triggered"]])
check("notify", "2,000 文字を超える文は、2つで1文字の文字を割らずに切り、… で終える", (f) => f.clip, [`${"a".repeat(1998)}…`])
check("notify", "どの実行も1回で sent になる", (f) => f.statuses, times(5, ["sent"]))
check("notify", "executions の要求には、秘密の値の名前のまま残る", (f) => f.requests, times(3, DISCORD_PATH))
check("notify", "API の定義は、書いた短い形のまま返る。action を省くと type notify だけになる", (f) => f.stored, { short: { type: "notify", content: "新しいissue: {{event.after.title}}\n{{resource.url}}" }, bare: { type: "notify" } })
check("notify", "test は既定の通知先への要求を返し、秘密の値を差し込まない", (f) => f.tested, (f: F) => ({ path: DISCORD_PATH, content: `notify-bare: github.issue.created\nhttps://github.com/example/notify-bare/issues/${f.plain}`, agent: DISCORD_AGENT }))
check("notify", "content の秘密の値、空の content、知らないキーを、場所を付けて 400 で断る", (f) => f.refused, {
  secret: { status: 400, paths: ["definition.action.content"] },
  target: { status: 400, paths: ["definition.action.target"] },
  empty: { status: 400, paths: ["definition.action.content"] },
})
check("notify", "一覧、Hook、実行の画面は開け、秘密の値を出さない", (f) => f.pages, [["hooks", 200, false], ["hooks", 200, false], ["hooks", 200, false], ["executions", 200, false]])
check("watch", "どの tick でも1回だけ読み、失敗に数えない", (f) => [looks(f, "fetched"), looks(f, "failures"), looks(f, "error")], [times(5, 1), times(5, 0), times(5, null)])
check("watch", "次に読むのは5分後", (f) => looks(f, "waits").map((w: number) => between(w, 5 * MINUTE, 5 * MINUTE + 15_000)), times(5, true))
check("watch", "初めてのときと、比べない部分だけが変わったときは Event を作らない", (f) => [f.start, f.steps.first.events, f.steps.same.events], [0, 0, 0])
check("watch", "変わったら1つ、同じままなら0、元に戻ったらもう1つ作る", (f) => [f.steps.changed.events, f.steps.kept.events, f.steps.back.events], [1, 1, 2])
check("watch", "変わるたびに、変わった後の中身で1回だけ送る", (f) => [f.steps.same.sent, f.steps.changed.sent, f.steps.kept.sent, f.steps.back.sent], () => {
  const broke = { resource: "watch:state", incidents: ["障害"] }
  return [[], [broke], [broke], [broke, { resource: "watch:state", incidents: [] }]]
})
check("watch", "Event の type、鍵、Resource", (f) => [f.keys, f.resource], [[1, 2].map((n) => ({ type: "watch.changed", dedup_key: `state:${n}`, resource_id: "watch:state" })), [{ source: "watch", type: "watch", external_id: "state" }]])
check("watch", "header に秘密の値を差し込んで読む", (f) => [f.authorization.length >= 5, new Set(f.authorization).size, f.authorization[0]], [true, 1, "Bearer fake-dest-token"])
check("watch", "比べる部分の無い応答は失敗に数え、Event を作らず、API で読める", (f) => [f.broken, f.polls], [{ failures: 1, error: "string", events: 2 }, [["watch:state", 1]]])

// いまの経路の要求との違いは、Phase 3 で経路を移すときに action から見える違いになる。届くポートと、Hook だけが付ける実行の id のほかは許さない
const ALLOWED = ["host", "x-observation-execution"]
const comparable = (list: F[]) => list.map((c) => ({ ...c, headers: Object.entries(c.headers).filter(([name]) => !ALLOWED.includes(name)).sort(([a], [b]) => (a < b ? -1 : 1)) }))
check("action-label", "いまの経路は、頼む3件だけを送る", (f) => f.now.map((c: F) => c.headers["idempotency-key"]), (f: F) => f.asked)
check("action-label", "Hook も同じ3件だけを送る。別のラベル、許していない人、閉じた issue、PR では送らない", (f) => [f.before, f.hook.map((c: F) => c.headers["idempotency-key"]), f.skipped.length], (f: F) => [0, f.asked, 4])
check("action-label", "method、path、本文のバイト列、header が、いまの経路の要求と同じ", (f) => comparable(f.hook), (f: F) => comparable(f.now))
check("action-label", "Access の値と Bearer が届いている", (f) => f.hook.map((c: F) => [c.headers["cf-access-client-id"], c.headers["cf-access-client-secret"], c.headers.authorization, c.headers["accept-language"]]), times(3, ["fake-client.access", "fake-client-secret", "Bearer yon_fake_token", "ja"]))
check("action-label", "409 は、acceptStatus にあるので sent になる", (f) => f.executions, [["sent", 202], ["sent", 202], ["sent", 409]])

check("event-crash", "Event を書いた後、tick の前に落とした", (f) => [f.before, f.restarted], [{ event: "number", executions: 0, calls: 0 }, { executions: 0, calls: 0 }])
check("event-crash", "立て直した後の tick で1回だけ送る", (f) => f.after, { numbers: [true], statuses: ["sent"] })

check("core-gap", "events にあって Core に無い形で立て直した", (f) => [f.job, f.gap], [1, { events: 1, core: 0 }])
check("core-gap", "5分おきなので、時刻の前の tick では埋めない", (f) => f.beforeDue, 0)
check("core-gap", "埋めて1行にし、1回だけ送る", (f) => f.after, { core: [{ type: "github.issue.created", before: null }], numbers: [true], statuses: ["sent"] })

check("in-flight", "送っている途中で、持ち時間30秒の行を残して落ちた", (f) => [f.cut, f.before.statuses, f.before.once, f.before.lease], [true, ["sending", "pending"], ["sending"], [30_000, null]])
check("in-flight", "持ち時間の間は、その実行も、同じ Hook の次の実行も送らない", (f) => f.held, { calls: 1, once: 1, statuses: ["sending", "pending"], onceStatuses: ["sending"] })
check("in-flight", "持ち時間の後に、同じ鍵と同じ本文で送り直し、次の実行も送る", (f) => [f.after.calls.map((c: F) => c.key), f.after.calls[1]?.raw === f.after.calls[0]?.raw, f.after.executions], (f: F) => [[f.after.ids[0], f.after.ids[0], f.after.ids[1]], true, [["sent", 2], ["sent", 1]]])
check("in-flight", "maxAttempts が1の Hook は送り直さず、failed（lost）にして失敗に数える", (f) => [f.after.once, f.after.onceStatuses, f.after.onceFailures], [1, ["failed/lost"], 1])

check("off", "targets と watches を空にすると、tick は D1 を変えず、待っている実行も送らない", (f) => [f.before, f.after.tick, f.after.unchanged, f.after.calls, f.after.statuses], [1, 200, true, 1, ["sent", "pending"]])
check("off", "targets が空なら、Hook を作れない", (f) => f.after.add.status, 400)
check("off", "既定の通知先の宛先が targets に無ければ、action を省いた Hook を、notify が無いと書いて断る", (f) => f.after.notify, { status: 400, details: [["definition.action", true]] })
check("off", "targets を戻すと、待っていた実行と、止める前に届いた Event の分を1回ずつ送る", (f) => f.again, { calls: 3, keys: 3, statuses: times(3, "sent") })

judge()
