import type { Boundary, FieldRule } from "../core/boundary"
import { SCHEDULE_SOURCE } from "../core/hooks/schedule"
import { GITHUB_SOURCE } from "./github/map"
import { KINDS, sourcesIn } from "./kinds"
import { WATCH_SOURCE } from "./watch/adapter"

const everything = (untrusted: boolean): FieldRule => ({ path: "**", exposed: true, untrusted })
const writtenByOthers = (path: string): FieldRule => ({ path, exposed: true, untrusted: true })

const trusted: Boundary = { rules: [everything(false)], expose: [] }
const untrusted: Boundary = { rules: [everything(true)], expose: [] }
const github: Boundary = {
  rules: [everything(false), ...["event.payload.*.title", "event.payload.*.body", "event.before.title", "event.after.title", "resource.title"].map(writtenByOthers)],
  expose: [],
}
// 人の答え（event.after.text）は未信頼にしない。答えられるのは人だけである
const execution: Boundary = { rules: [everything(false), ...["event.payload.**", "event.after.error", "event.after.url", "event.after.artifactUrls.**"].map(writtenByOthers)], expose: [] }
const intervention: Boundary = { rules: [everything(false), ...["event.after.question", "event.after.url", "event.after.artifactUrls.**"].map(writtenByOthers)], expose: [] }

const pushedSources = (list: string | undefined) => (list ?? "").split(",").flatMap((entry) => entry.trim().split("=")[1] || [])

/** HookDeps.boundaries の中身。sources のほかは、Hook が送る値を変えないよう全部を出す */
export function sourceBoundaries(env: { SOURCES?: string; ACCESS_EVENT_CLIENTS?: string }): Record<string, Boundary> {
  return Object.fromEntries<Boundary>([
    [GITHUB_SOURCE, github],
    ["execution", execution],
    ["intervention", intervention],
    ...[SCHEDULE_SOURCE, "hook", "source"].map((source): [string, Boundary] => [source, trusted]),
    ...[WATCH_SOURCE, "manual", ...pushedSources(env.ACCESS_EVENT_CLIENTS)].map((source): [string, Boundary] => [source, untrusted]),
    ...sourcesIn(env).map(({ id, kind, expose }): [string, Boundary] => [id, { rules: KINDS[kind].rules, expose }]),
  ])
}
