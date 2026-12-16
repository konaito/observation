import type { Context } from "hono"
import { raw } from "hono/html"
import type { Child, FC } from "hono/jsx"
import { css } from "../layout"
import { executorOf } from "./context"
import { navLinks, SCREENS, screenAt, type ScreenEntry, type ScreenName } from "./nav"
import { Notice, Time, visibleText } from "./parts"
import { readShell, type Shell } from "./shell"
import { screenCss } from "./style"

export type { ScreenName } from "./nav"

type Status = 200 | 400 | 404 | 409 | 413 | 500

export const Nav: FC<{ screens: ScreenEntry[]; current: ScreenName | null; shell: Shell | null }> = ({ screens, current, shell }) => (
  <nav class="screens" data-testid="screen-nav">
    {navLinks(screens, current, shell).map(({ path, label, current, count }) => (
      <a href={path} aria-current={current ? "page" : undefined}>
        {label}
        {count !== null && (
          <span class="count" data-testid="waiting">
            {count}
          </span>
        )}
      </a>
    ))}
  </nav>
)

/** shell は、D1 を読めないとき null */
async function write(c: Context, page: { title: string; screen: ScreenName | null; status: Status }, shell: Shell | null, body: Child): Promise<Response> {
  const nonce = c.get("secureHeadersNonce") as string | undefined
  if (nonce === undefined) throw new Error("新しい画面は routes/(screen)/ の下に置く。_middleware.ts が nonce を作る")
  const markup = await (
    <html lang="ja">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex, nofollow" />
        <title>{visibleText(page.title)} - observation</title>
        <style nonce={nonce}>{raw(css + screenCss)}</style>
      </head>
      <body>
        <main data-screen={page.screen ?? undefined}>
          <header>
            <h1>
              <a href="/inbox">observation</a>
            </h1>
            {shell !== null && (
              <span class="sub" data-testid="last-tick" data-at={shell.tickAt ?? undefined}>
                最後に動いた時刻 {shell.tickAt === null ? "なし" : <Time at={shell.tickAt} />}
              </span>
            )}
          </header>
          <Nav screens={SCREENS} current={page.screen} shell={shell} />
          {body}
        </main>
      </body>
    </html>
  ).toString()
  return c.html(`<!DOCTYPE html>${markup}`, page.status)
}

/** title は <title> だけに出す。画面の中の見出しは body に書く */
export async function renderScreen(c: Context, page: { title: string; screen: ScreenName; status?: Status }, body: Child): Promise<Response> {
  return write(c, { status: 200, ...page }, await readShell(executorOf(c), Date.now()), body)
}

/** D1 に触らずに描く。_middleware.ts が呼ぶので、画面のファイルからは呼ばない */
export function renderUnreadable(c: Context): Promise<Response> {
  return write(
    c,
    { title: "D1を読めなかった", screen: screenAt(c.req.path), status: 500 },
    null,
    <div data-testid="unreadable">
      <Notice tone="bad">D1を読めなかった。少し待って開き直す</Notice>
    </div>,
  )
}

const HERE = "https://screen.invalid"

/** 303 で移る。path は自分の画面の住所だけ */
export function seeOther(c: Context, path: string): Response {
  // URL の解析は、\ を / と同じに扱い、タブと改行を捨てる（https://url.spec.whatwg.org/#url-parsing）
  if (!/^\/(?![/\\])[^\s\u0000-\u001f\u007f]*$/.test(path) || URL.parse(path, HERE)?.origin !== HERE) throw new Error("移る先は、/ で始まる自分の画面の住所にする")
  return c.redirect(path, 303)
}
