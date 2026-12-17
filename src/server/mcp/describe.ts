// Hook の定義を書く外の AI に、ここで使えるものを返す（docs/design/phase-5-ai.md の10章）
import { isUnknownSource } from "../../core/boundary"
import type { Op } from "../../core/hooks/types"
import { RECENT_EVENTS } from "../../core/hooks/try"
import { readUsage, testCallsLeft } from "../../core/judgment"
import { usageTimes } from "../read-api"
import type { ToolCall } from "./tools"
import { usablePaths } from "./usable"

const usd = (nusd: number) => nusd / 1e9

// Record にしておくと、Op を足したときにここへの足し忘れが型の誤りになる
const OPS = Object.keys({ eq: 1, in: 1, contains: 1, gt: 1, gte: 1, lt: 1, lte: 1, exists: 1, empty: 1 } satisfies Record<Op, 1>)

export async function describe(call: ToolCall): Promise<Record<string, unknown>> {
  const { exec, hooks } = call
  const boundaries = hooks.boundaries
  const now = hooks.now()
  const [pairs] = await exec.batch([
    {
      sql: `SELECT source, type, count(*) AS events FROM observation_events WHERE id > (SELECT max(id) FROM observation_events) - ${RECENT_EVENTS} GROUP BY source, type ORDER BY source, type`,
      params: [],
    },
  ])
  const usage = await readUsage(exec, now)
  const limits = hooks.judge?.limits ?? null
  return {
    targets: Object.entries(hooks.targets).map(([name, target]) => ({ name, approval: target.approval === true })),
    ops: OPS,
    judge: {
      available: Boolean(hooks.judge),
      last24h: { calls: usage.calls, testCalls: usage.testCalls, usd: usd(usage.costNusd) },
      remaining: limits && {
        calls: Math.max(0, limits.callsPerDay - usage.calls),
        testCalls: testCallsLeft(limits, { ...usage, hookCalls: null }).left,
        usd: Math.max(0, limits.usdPerDay - usd(usage.costNusd)),
      },
      ...usageTimes(usage),
    },
    recentEvents: (pairs.rows as { source: string; type: string; events: number }[]).filter((row) => !isUnknownSource(boundaries, row.source)),
    sources: Object.keys(boundaries)
      .sort()
      .map((source) => ({ source, ...usablePaths(boundaries, source) })),
  }
}
