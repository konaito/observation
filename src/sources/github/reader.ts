import type { SourceReader } from "../../core/hooks/types"

const placeholders = (values: string[]) => values.map(() => "?").join(", ")

export const githubReader: SourceReader = {
  async payloads(exec, dedupKeys) {
    if (dedupKeys.length === 0) return new Map()
    const [result] = await exec.batch([{ sql: `SELECT delivery_id, payload FROM events WHERE delivery_id IN (${placeholders(dedupKeys)})`, params: dedupKeys }])
    return new Map((result.rows as { delivery_id: string; payload: string | null }[]).map((row) => [row.delivery_id, row.payload]))
  },
  async details(exec, externalIds) {
    if (externalIds.length === 0) return new Map()
    const [result] = await exec.batch([{ sql: `SELECT key, labels, assignees FROM item_meta WHERE key IN (${placeholders(externalIds)})`, params: externalIds }])
    return new Map(
      (result.rows as { key: string; labels: string; assignees: string }[]).map((row) => [row.key, { labels: JSON.parse(row.labels), assignees: JSON.parse(row.assignees) }]),
    )
  },
}
