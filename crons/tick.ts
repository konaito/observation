// 毎分の Cron。何をいつ動かすかは D1 の時刻で決めるので、Cron の予定はこの1つだけ（docs/design/phase-2-hooks.md の9.1）。
// 手元での動かし方は README の「Hook」
import { defineScheduled } from "void"
import type { HookEnv } from "../src/server/hook-env"
import { tick } from "../src/server/tick"

export const cron = "* * * * *"

export default defineScheduled((_, env) => tick(env as HookEnv, Date.now()))
