// 新しい画面の全部に付ける守り。値と理由は docs/design/phase-6-dashboard.md の6.3と6.4
import { NONCE, secureHeaders } from "hono/secure-headers"
import { defineMiddleware } from "void"
import { UnreadableError } from "../../src/server/screen/context"
import { renderUnreadable } from "../../src/server/screen/page"

const protect = secureHeaders({
  contentSecurityPolicy: { defaultSrc: ["'none'"], styleSrc: [NONCE], baseUri: ["'none'"], frameAncestors: ["'none'"] },
  xFrameOptions: "DENY",
  referrerPolicy: "same-origin",
  // 既定は includeSubDomains 付きで180日残り、導入先のホストの下の、ほかのサブドメインにも及ぶ
  strictTransportSecurity: false,
})

export default defineMiddleware((c, next) =>
  protect(c, async () => {
    if (c.get("caller")?.kind === "person") {
      await next()
      // 画面の例外は、ここまで投げられずに c.error に入る
      if (c.error instanceof UnreadableError) c.res = await renderUnreadable(c)
    } else {
      c.res = c.text("forbidden: screens are for people", 403)
    }
    c.header("cache-control", "private, no-cache")
  }),
)
