import { defineScheduled } from "void"
import { kv } from "void/kv"
import { check, type Outage, type Watched } from "../check"

// KV の読み取りは、書いた後も60秒ほど前の値を返すことがある（https://developers.cloudflare.com/kv/concepts/how-kv-works/）。
// 間を2分あけて、同じ知らせを2回送らないようにする
export const cron = "*/2 * * * *"

const KEY = "outage"
const PROBE_KEY = "probe"

export default defineScheduled((_, env) =>
  check(
    env as unknown as Partial<Watched>,
    {
      fetch: (url, init) => fetch(url, init),
      outage: {
        read: () => kv.get<Outage>(KEY),
        // 同じキーへの書き込みは1秒に1回までなので（https://developers.cloudflare.com/kv/platform/limits/）、直後に書く KEY と分ける
        probe: () => kv.put(PROBE_KEY, Date.now()),
        write: (outage) => kv.put(KEY, outage),
        clear: () => kv.delete(KEY),
      },
    },
    Date.now(),
  ),
)
