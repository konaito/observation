import { boundariesForAi, type AiBoundaries, type Boundary, type FieldRule } from "../core/boundary"
import { SCHEDULE_SOURCE } from "../core/hooks/schedule"
import { GITHUB_SOURCE } from "./github/map"
import { aiAccessOf, KINDS, sourcesIn } from "./kinds"
import { WATCH_SOURCE } from "./watch/adapter"

const everything = (untrusted: boolean): FieldRule => ({ path: "**", exposed: true, untrusted })
const writtenByOthers = (path: string): FieldRule => ({ path, exposed: true, untrusted: true })

const trusted: Boundary = { rules: [everything(false)], expose: [] }
const untrusted: Boundary = { rules: [everything(true)], expose: [] }
// payload には GitHub が項目を足すので、外の人が書ける値を並べずに全部を未信頼にし、外の人が中身を自由に決められない値だけを外す。
// branch の名前のような、迷う値は外さない
const setByGithub = [
  "action",
  "number",
  ...["issue", "pull_request"].flatMap((item) => [`${item}.id`, `${item}.number`]),
  "comment.id",
  "review.id",
  "repository.id",
  "repository.full_name",
  "sender.id",
  "sender.login",
  "installation.id",
]
const github: Boundary = {
  rules: [
    everything(false),
    ...["event.payload", "event.before.title", "event.after.title", "resource.title", "resource.detail.labels"].map(writtenByOthers),
    ...setByGithub.map((path): FieldRule => ({ path: `event.payload.${path}`, exposed: true, untrusted: false })),
  ],
  expose: [],
}
// 人の答え（event.after.text）は未信頼にしない。答えられるのは人だけである
const execution: Boundary = { rules: [everything(false), ...["event.payload", "event.after.error", "event.after.url", "event.after.artifactUrls.**"].map(writtenByOthers)], expose: [] }
const intervention: Boundary = { rules: [everything(false), ...["event.after.question", "event.after.url", "event.after.artifactUrls.**"].map(writtenByOthers)], expose: [] }

const pushedSources = (list: string | undefined) => (list ?? "").split(",").flatMap((entry) => entry.trim().split("=")[1] || [])

type BoundaryEnv = { SOURCES?: string; ACCESS_EVENT_CLIENTS?: string }

/** HookDeps.boundaries の中身。sources のほかは、Hook が送る値を変えないよう全部を出す */
export function sourceBoundaries(env: BoundaryEnv): Record<string, Boundary> {
  return Object.fromEntries<Boundary>([
    [GITHUB_SOURCE, github],
    ["execution", execution],
    ["intervention", intervention],
    ...[SCHEDULE_SOURCE, "hook", "source", "judgment"].map((source): [string, Boundary] => [source, trusted]),
    ...[WATCH_SOURCE, "manual", ...pushedSources(env.ACCESS_EVENT_CLIENTS)].map((source): [string, Boundary] => [source, untrusted]),
    ...sourcesIn(env).map(({ id, kind, expose }): [string, Boundary] => [id, { rules: KINDS[kind].rules, expose }]),
  ])
}

/** 設定の aiAccess か種類の既定で、AI に渡さない source */
export const hiddenSources = (env: Pick<BoundaryEnv, "SOURCES">): string[] => sourcesIn(env).flatMap((source) => (aiAccessOf(source) ? [] : [source.id]))

/** AI の判定と MCP の境界（docs/design/phase-5-ai.md の7.4）。読む API と Hook の要求には sourceBoundaries を使う */
export const aiBoundaries = (env: BoundaryEnv): AiBoundaries => boundariesForAi(sourceBoundaries(env), hiddenSources(env))
