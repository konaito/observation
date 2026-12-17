// 画面の共通部分。色は :root のトークン（zinc のライトテーマ）だけを使う。
// hono/jsx は差し込んだ文字列をエスケープする。題は他人が書ける文字列なので、raw を使わない。
import { raw } from "hono/html"
import type { Child } from "hono/jsx"

export const css = `
:root {
  --background: #ffffff;
  --foreground: #09090b;
  --muted: #f4f4f5;
  --muted-foreground: #71717b;
  --border: #e4e4e7;
  --primary: #18181b;
  --open: #15803d;
  --merged: #7e22ce;
  --closed: #71717b;
  --deleted: #e7000b;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--background); color: var(--foreground); font-family: Inter, "Noto Sans JP", system-ui, sans-serif; font-size: 16px; line-height: 1.5; }
main { max-width: 1120px; margin: 0 auto; padding: 32px 24px; }
header { display: flex; align-items: baseline; gap: 16px; margin-bottom: 24px; }
h1 { font-size: 20px; font-weight: 600; margin: 0; }
h1 a { color: inherit; text-decoration: none; }
.sub { color: var(--muted-foreground); font-size: 14px; }
nav { display: flex; gap: 8px; margin-bottom: 16px; font-size: 14px; }
nav a { color: var(--muted-foreground); text-decoration: none; padding: 4px 8px; border-radius: 6px; }
nav a[aria-current="page"] { background: var(--muted); color: var(--foreground); }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th { text-align: left; font-weight: 600; color: var(--muted-foreground); padding: 8px; border-bottom: 1px solid var(--border); white-space: nowrap; }
td { padding: 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
td.nowrap { white-space: nowrap; }
a { color: var(--foreground); }
td a { text-decoration: none; }
td a:hover { text-decoration: underline; }
.state { font-weight: 600; }
.state[data-state="open"] { color: var(--open); }
.state[data-state="merged"] { color: var(--merged); }
.state[data-state="closed"] { color: var(--closed); }
.state[data-state="deleted"] { color: var(--deleted); }
.empty { color: var(--muted-foreground); padding: 24px 0; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 16px; font-size: 14px; margin: 0 0 24px; }
dt { color: var(--muted-foreground); }
dd { margin: 0; }
h2 { font-size: 18px; font-weight: 600; margin: 0 0 8px; }
section { margin-bottom: 32px; }
.note { color: var(--muted-foreground); font-size: 14px; margin: 0 0 8px; }
th.num, td.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
td.note-cell { color: var(--muted-foreground); }
.badge { display: inline-block; margin-left: 8px; padding: 0 4px; border: 1px solid var(--border); border-radius: 6px; color: var(--muted-foreground); font-size: 12px; }
`

export function Layout(props: { title: string; children: Child }) {
  return (
    <html lang="ja">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex, nofollow" />
        <title>{props.title}</title>
        {/* css はこのファイルの定数だけ。外から来た文字列は入らないので raw で出す（エスケープすると属性セレクタの " が壊れる） */}
        <style>{raw(css)}</style>
      </head>
      <body>
        <main>{props.children}</main>
      </body>
    </html>
  )
}

const jst = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
})

export function formatTime(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return ""
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? String(value) : jst.format(d)
}

export const kindLabel: Record<string, string> = { issue: "Issue", pr: "PR" }
