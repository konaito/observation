import { resourceId } from "../../core/ids"
import type { EventDraft, Observation, RelationSet, ResourceDraft } from "../../core/types"
import { itemKey, summarize, transferTarget, type Summary } from "../../server/github"
import { extractLinks, prBodyOf, type LinkRules } from "../../server/links"

// 導入ごとの実体の id。Phase 1 は実体が1つなので固定する（設計5.1）。type と origin の頭の "github." は Adapter の種類で、これとは別
export const GITHUB_SOURCE = "github"
export const BODY_ORIGIN = "github.body"

export function eventType(event: string, action: string | null, kind: "issue" | "pr" | null, state: string | null): string {
  if (kind === null) return `github.${event}${action === null ? "" : `.${action}`}`
  if (event === "issues" || event === "pull_request") {
    if (action === "opened") return `github.${kind}.created`
    if (event === "pull_request" && action === "closed" && state === "merged") return `github.${kind}.merged`
    return `github.${kind}.${action ?? "unknown"}`
  }
  const name = event.startsWith("issue_") ? event.slice(6) : event.startsWith("pull_request_") ? event.slice(13) : event
  return `github.${kind}.${name}${action === null ? "" : `_${action}`}`
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/

// 写す SQL の CAST(strftime('%s', x) AS INTEGER) * 1000 と同じ値にする。SQLite は秒未満を切り捨て、時差の無い時刻を UTC として読む
export function githubTimeMs(value: string | null): number | null {
  const m = value === null ? null : ISO_TIME.exec(value)
  if (!m) return null
  const ms = Date.parse(m[2] ? m[0] : `${m[0]}Z`)
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000) * 1000
}

function resourceOf(s: Summary, relationSets: RelationSet[] | undefined): ResourceDraft | null {
  if (!s.repo || s.number === null || !s.kind || s.title === null || !s.state || !s.itemUpdatedAt) return null
  const updatedAt = githubTimeMs(s.itemUpdatedAt)
  if (updatedAt === null) return null
  return {
    type: s.kind,
    externalId: itemKey(s.repo, s.number),
    title: s.title,
    url: s.url,
    state: s.state,
    data: { repo: s.repo, number: s.number, author: s.author },
    createdAt: githubTimeMs(s.createdAt),
    updatedAt,
    ...(relationSets && { relationSets }),
  }
}

function bodyRelations(event: string, payload: Record<string, any>, s: Summary, rules: LinkRules): RelationSet[] | undefined {
  if (s.kind !== "pr" || !s.repo) return undefined
  const body = prBodyOf(event, payload)
  if (body === undefined) return undefined
  const relations = extractLinks(body, s.repo, rules).map((l) => ({ toId: resourceId(GITHUB_SOURCE, itemKey(l.issueRepo, l.issueNumber)), type: l.kind }))
  return [{ origin: BODY_ORIGIN, relations }]
}

export function toObservation(deliveryId: string, event: string, payload: Record<string, any>, rules: LinkRules, receivedAt: number): Observation {
  const s = summarize(event, payload, rules.names)
  const titleFrom = payload.changes?.title?.from
  const draft: EventDraft = {
    type: eventType(event, s.action, s.kind, s.state),
    dedupKey: deliveryId,
    resourceExternalId: s.kind !== null && s.repo !== null && s.number !== null ? itemKey(s.repo, s.number) : null,
    actor: s.actor,
    occurredAt: githubTimeMs(s.itemUpdatedAt) ?? receivedAt,
    // milestone の edited なども changes.title.from を持つので、issue か PR に結びつく Event に限る
    before: s.kind !== null && typeof titleFrom === "string" ? { title: titleFrom } : null,
    after: s.kind !== null ? { title: s.title, state: s.state } : null,
    payload: null,
  }
  const resources: ResourceDraft[] = []
  const own = resourceOf(s, bodyRelations(event, payload, s, rules))
  if (own) resources.push(own)
  const moved = transferTarget(event, payload, rules.names)
  const target = moved && resourceOf(moved.summary, undefined)
  if (target) resources.push(target)
  return { events: [draft], resources }
}
