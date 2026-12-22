import { exposeResource, type Boundaries } from "./boundary"
import { sourceOfResourceId } from "./ids"
import type { Json } from "./types"

/** きっかけの Event が指す Resource。まだ観測していなければ、id と source だけがある */
export type Cause = { id: string; source: string; title: string | null; url: string | null }
export type CauseRow = { resource_id: string | null; resource_source: string | null; resource_title: string | null; resource_url: string | null }

/** o は observation_events、r は resources。どちらも LEFT JOIN で足す */
export const CAUSE_COLUMNS = "o.resource_id, r.source AS resource_source, r.title AS resource_title, r.url AS resource_url"

export const causeOf = (row: CauseRow): Cause | null =>
  row.resource_id === null
    ? null
    : { id: row.resource_id, source: row.resource_source ?? sourceOfResourceId(row.resource_id) ?? row.resource_id, title: row.resource_title, url: row.resource_url }

const textOr = (value: Json | undefined): string | null => (typeof value === "string" ? value : null)

/** Source の決まりで出さない題、URL、repo を null にする */
export function exposeCause<T extends Cause & { repo?: string | null }>(cause: T, boundaries: Boundaries): T {
  const { source, title, url, repo } = cause
  const kept = exposeResource({ source, title, url, ...(repo !== undefined && { data: { repo } }) }, boundaries)
  const data = kept.data as { repo?: Json } | undefined
  return { ...cause, title: textOr(kept.title), url: textOr(kept.url), ...(repo !== undefined && { repo: textOr(data?.repo) }) }
}
