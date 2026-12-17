// Hook を作る画面の見本（docs/design/phase-6-dashboard.md の8.2）。形は README の Hook の節と、Phase 2 と Phase 3 の設計の例に合わせる
import type { HookDefinition, HttpAction } from "../../core/hooks/types"

export type SampleChoice = { event: string; target: string; origin: string }
/** choosesEvent は、選んだきっかけを trigger に入れるか */
export type Sample = { name: string; label: string; choosesEvent: boolean; make(choice: SampleChoice): HookDefinition }

const AUTHORIZATION = { authorization: "Bearer {{secret.token}}" }

const post = (target: string, path: string, body: HttpAction["body"]): HttpAction => ({ type: "http", target, method: "POST", path, headers: AUTHORIZATION, body })

export const SAMPLES: Sample[] = [
  {
    name: "event",
    choosesEvent: true,
    label: "Eventが来たら送る",
    make: ({ event, target }) => ({
      name: `${event}が来たら送る`,
      trigger: { event },
      conditions: [],
      action: post(target, "/messages", { text: "{{event.type}}: {{event.resourceId}}", eventId: "{{event.id}}" }),
    }),
  },
  {
    name: "schedule",
    choosesEvent: false,
    label: "決まった時刻に送る",
    make: ({ target }) => ({
      name: "平日の9時に送る",
      trigger: { schedule: { cron: "0 9 * * 1-5", timezone: "Asia/Tokyo" } },
      conditions: [],
      action: post(target, "/messages", { text: "{{hook.name}}" }),
    }),
  },
  {
    name: "delay",
    choosesEvent: true,
    label: "しばらく変わらなければ送る",
    make: ({ event, target }) => ({
      name: `${event}から3日たっても開いていれば送る`,
      trigger: { event, delayMinutes: 3 * 24 * 60 },
      conditions: [{ path: "resource.state", op: "eq", value: "open" }],
      action: post(target, "/messages", { text: "3日たっても開いている: {{resource.title}}", url: "{{resource.url}}" }),
    }),
  },
  {
    name: "approval",
    choosesEvent: true,
    label: "人が承認してから送る",
    make: ({ event, target }) => ({
      name: `${event}を承認してから送る`,
      trigger: { event },
      conditions: [],
      action: post(target, "/messages", { text: "{{event.type}}: {{event.resourceId}}", eventId: "{{event.id}}" }),
      policy: { approval: true },
    }),
  },
  {
    name: "track",
    choosesEvent: true,
    label: "仕事を頼み、終わりまで追う",
    make: ({ event, target }) => ({
      name: `${event}で仕事を頼む`,
      trigger: { event },
      conditions: [],
      action: {
        ...post(target, "/jobs", { eventId: "{{event.id}}", resourceId: "{{event.resourceId}}" }),
        track: {
          id: "job.id",
          path: "/jobs/{{run.id}}",
          state: "job.status",
          states: { running: ["queued", "running"], succeeded: ["success"], failed: ["failure", "error"] },
          url: "job.url",
          error: "job.message",
        },
      },
    }),
  },
  {
    name: "answer",
    choosesEvent: false,
    label: "質問の答えを相手に送る",
    make: ({ target }) => ({
      name: "質問の答えを相手に送る",
      trigger: { event: "intervention.resolved" },
      conditions: [
        { path: "event.after.kind", op: "eq", value: "question" },
        { path: "event.after.decision", op: "eq", value: "answer" },
      ],
      action: post(target, "/api/runs/{{event.after.runId}}/messages", { text: "{{event.after.text}}" }),
    }),
  },
  {
    name: "notify",
    choosesEvent: false,
    label: "人の番を知らせる",
    make: ({ target, origin }) => ({
      name: "人の番を知らせる",
      trigger: { event: "intervention.requested" },
      conditions: [],
      action: post(target, "/messages", { text: "人の番: {{event.after.hookName}}", url: `${origin}/inbox/{{event.after.interventionId}}` }),
      policy: { maxPerHour: 50 },
    }),
  },
]

/** 設定の ai と鍵がそろうときだけ、作る画面に出す（8.2の最後の段落）。7つの見本と分けるのは、鍵の無い導入で select に出さないため */
export const JUDGE_SAMPLE: Sample = {
  name: "judge",
  choosesEvent: true,
  label: "AIが当てはまると答えたら送る",
  make: ({ event, target }) => ({
    name: `${event}のうち、AIが急ぎと答えたものを送る`,
    trigger: { event },
    conditions: [{ path: "judgment.match", op: "eq", value: true, judge: { question: "題が、人がすぐに見るべき内容を示しているか", fields: ["event.type", "resource.title"] } }],
    action: post(target, "/messages", { text: "AIが急ぎと答えた: {{resource.title}}", url: "{{resource.url}}" }),
  }),
}

export const samplesFor = (judges: boolean): Sample[] => (judges ? [...SAMPLES, JUDGE_SAMPLE] : SAMPLES)
