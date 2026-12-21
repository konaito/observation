import type { Statement } from "../types"

/** 届いた時点で期限を過ぎていた、track の無い Hook の実行 */
export type Overdue = { hookId: string; eventId: number; depth: number }

const NAME = "expired:"
// LIKE は、大文字と小文字を区別しないので主キーの索引を使わない（https://sqlite.org/optoverview.html#the_like_optimization）
const HELD = `name >= '${NAME}' AND name < 'expired;'`

/** dispatch が何回かに分けて読む間、Hook ごとの件数を jobs に溜めている */
export const HAS_HELD = `EXISTS (SELECT 1 FROM jobs WHERE ${HELD})`

// 位置を進める文より前に流す。重なった tick の先の側が読み終えた Event は、位置で外す
const HOLD = `INSERT INTO jobs (name, position, updated_at)
SELECT '${NAME}' || json_extract(value, '$.hookId'),
  json_object('count', count(*), 'executionId', json_extract(value, '$.hookId') || ':' || max(json_extract(value, '$.eventId')), 'depth', max(json_extract(value, '$.depth'))), ?2
FROM json_each(?1)
WHERE json_extract(value, '$.eventId') > coalesce((SELECT CAST(position AS INTEGER) FROM jobs WHERE name = 'dispatch'), 0)
GROUP BY json_extract(value, '$.hookId')
ON CONFLICT(name) DO UPDATE SET updated_at = excluded.updated_at, position = json_object(
  'count', json_extract(jobs.position, '$.count') + json_extract(excluded.position, '$.count'),
  'executionId', json_extract(excluded.position, '$.executionId'),
  'depth', max(json_extract(jobs.position, '$.depth'), json_extract(excluded.position, '$.depth')))`

const HELD_EVENT = `INSERT INTO observation_events (source, type, dedup_key, resource_id, actor, occurred_at, received_at, before, after, payload, cause_execution_id, depth)
SELECT 'execution', 'execution.expired', e.id || ':expired:held', CASE WHEN json_extract(j.position, '$.count') = 1 THEN o.resource_id END, NULL, ?1, ?1, NULL,
  json_object('executionId', e.id, 'hookId', e.hook_id, 'hookName', json_extract(v.definition, '$.name'),
    'status', 'expired', 'runState', NULL, 'runId', NULL, 'url', NULL, 'artifactUrls', json('[]'),
    'error', CASE WHEN json_extract(j.position, '$.count') = 1 THEN e.error END, 'responseStatus', NULL, 'count', json_extract(j.position, '$.count')),
  NULL, e.id, json_extract(j.position, '$.depth') + 1
FROM (SELECT position FROM jobs WHERE ${HELD}) j
CROSS JOIN executions e ON e.id = json_extract(j.position, '$.executionId')
CROSS JOIN hook_versions v ON v.hook_id = e.hook_id AND v.version = e.hook_version
LEFT JOIN observation_events o ON o.id = e.event_id
WHERE true
ON CONFLICT(source, dedup_key) DO NOTHING`

export const hold = (overdue: Overdue[], now: number): Statement[] => (overdue.length === 0 ? [] : [{ sql: HOLD, params: [JSON.stringify(overdue), now] }])

export const releaseHeld = (now: number): Statement[] => [
  { sql: HELD_EVENT, params: [now] },
  { sql: `DELETE FROM jobs WHERE ${HELD}`, params: [] },
]
