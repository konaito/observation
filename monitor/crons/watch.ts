import { defineScheduled } from "void"
import { kv } from "void/kv"
import { check, type Outage, type Watched } from "../check"

// KV の読み取りは、書いた後も60秒ほど前の値を返すことがある（https://developers.cloudflare.com/kv/concepts/how-kv-works/）。
// 間を2分あけて、同じ知らせを2回送らないようにする
export const cron = "*/2 * * * *"

const KEY = "outage"

export default defineScheduled((_, env) =>
  check(
    env as unknown as Watched,
    {
      fetch: (url, init) => fetch(url, init),
      outage: {
        read: () => kv.get<Outage>(KEY),
        write: (outage) => kv.put(KEY, outage),
        clear: () => kv.delete(KEY),
      },
    },
    Date.now(),
  ),
)
