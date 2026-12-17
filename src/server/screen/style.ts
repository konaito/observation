/**
 * 新しい画面だけに足す規則。layout.tsx の css の後につなぐ。css に足すと、/ の応答が変わる。
 * 色は css の :root のトークンだけを使う。style 属性は CSP が捨てるので、幅と余白の違いもここに書く
 */
export const screenCss = `
main:has(.answer) { padding-bottom: 0; }
nav.screens { margin-bottom: 24px; overflow-x: auto; scrollbar-width: none; }
nav.screens a { flex: none; }
.count { margin-left: 4px; color: var(--foreground); font-weight: 600; font-variant-numeric: tabular-nums; }
h2, h3 { overflow-wrap: anywhere; contain: paint; }
h3 { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
.lead { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 16px; margin: 0 0 16px; }
.lead h2 { margin: 0; }
bdi { unicode-bidi: isolate; }
.absent { color: var(--muted-foreground); }

.subject { display: block; contain: paint; overflow-wrap: anywhere; }
.subject .ref { margin-right: 8px; color: var(--muted-foreground); }
.kind { display: inline-block; margin-right: 8px; padding: 0 8px; border-radius: 6px; background: var(--primary); color: var(--background); font-size: 14px; font-weight: 600; }
.status { color: var(--muted-foreground); font-weight: 600; white-space: nowrap; }
.status[data-tone="good"] { color: var(--open); }
.status[data-tone="bad"], .deadline[data-past] { color: var(--deleted); }

ul.rows { margin: 0 0 32px; padding: 0; border-top: 1px solid var(--border); list-style: none; }
ul.rows > li { border-bottom: 1px solid var(--border); contain: paint; }
ul.rows > li > a { display: block; padding: 12px 8px; color: inherit; text-decoration: none; }
ul.rows > li > a:hover { background: var(--muted); }
.row-title { font-weight: 600; overflow-wrap: anywhere; }
.row-meta { margin-top: 4px; color: var(--muted-foreground); font-size: 14px; overflow-wrap: anywhere; }
.two-lines { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }

.outside { padding: 8px 12px; border: 1px solid var(--border); border-radius: 6px; background: var(--muted); font-size: 14px; contain: paint; }
.outside + .outside { margin-top: 8px; }
.outside > .label { display: block; margin-bottom: 4px; color: var(--muted-foreground); }
.value { display: block; unicode-bidi: isolate; white-space: pre-wrap; overflow-wrap: anywhere; }
.withheld { display: block; margin-bottom: 4px; color: var(--muted-foreground); font-size: 14px; }

th, td { contain: paint; }
table.kv { table-layout: fixed; }
table.kv th { width: 240px; font-weight: 400; vertical-align: top; white-space: normal; overflow-wrap: anywhere; }
table.kv td { overflow-wrap: anywhere; }
.outside table.kv th { width: 200px; padding-left: 0; }
.outside table.kv td { padding-right: 0; }
.outside table.kv tr:last-child > th, .outside table.kv tr:last-child > td { border-bottom: none; }
table + .note { margin-top: 12px; }
pre.json { margin: 4px 0 0; padding: 12px; border: 1px solid var(--border); border-radius: 6px; background: var(--background); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 14px; white-space: pre; overflow-x: auto; contain: paint; }

.notice { margin: 0 0 16px; padding: 8px 12px; border-left: 4px solid var(--muted-foreground); border-radius: 6px; background: var(--muted); font-size: 14px; overflow-wrap: anywhere; }
.notice[data-tone="good"] { border-left-color: var(--open); }
.notice[data-tone="bad"] { border-left-color: var(--deleted); }
.problems { margin: 0 0 8px; padding: 0 0 0 20px; color: var(--deleted); font-size: 14px; overflow-wrap: anywhere; }

details > summary { padding: 4px 0; color: var(--muted-foreground); font-size: 14px; cursor: pointer; }
.button { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0 16px; border: 1px solid var(--border); border-radius: 6px; background: var(--background); color: var(--foreground); font: inherit; font-weight: 600; text-decoration: none; white-space: nowrap; cursor: pointer; }
.button[data-variant="primary"] { border-color: var(--primary); background: var(--primary); color: var(--background); }
.button[data-variant="danger"] { color: var(--deleted); }
a:focus-visible, summary:focus-visible, .button:focus-visible, textarea:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid var(--primary); outline-offset: -2px; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 16px; }
label.field { display: block; margin: 0 0 4px; color: var(--muted-foreground); font-size: 14px; }
textarea, input:is([type="text"], [type="number"], [type="search"]), select { width: 100%; min-height: 44px; padding: 8px 12px; border: 1px solid var(--border); border-radius: 6px; background: var(--background); color: var(--foreground); font: inherit; }
textarea.json { min-height: 360px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 14px; }
.inline-form { display: flex; flex-wrap: wrap; align-items: end; gap: 8px; margin: 0 0 16px; }
.inline-form select, .inline-form input { width: auto; max-width: 100%; }
.inline-form > * { min-width: 0; max-width: 100%; }
.answer { position: sticky; bottom: 0; margin-top: 24px; padding: 12px 0 16px; border-top: 1px solid var(--border); background: var(--background); }
.answer .buttons { display: grid; grid-template-columns: repeat(2, minmax(0, 240px)); gap: 8px; }
.two { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 24px; }

@media (max-width: 640px) {
  main { padding: 16px; }
  header { flex-wrap: wrap; gap: 0 16px; margin-bottom: 8px; }
  nav.screens { margin: 0 -16px 16px; padding: 0 16px; }
  .two { grid-template-columns: minmax(0, 1fr); gap: 0; }
  textarea.json { font-size: 16px; }
  table.kv, table.kv tbody, table.kv tr, table.kv th, table.kv td { display: block; width: 100%; }
  table.kv tr { padding: 8px 0; border-bottom: 1px solid var(--border); contain: paint; }
  table.kv th, table.kv td, .outside table.kv th { width: 100%; padding: 0; border: none; }
  .outside table.kv tr:last-child { border-bottom: none; }
  table.cards, table.cards tbody { display: block; width: 100%; }
  table.cards thead { display: none; }
  table.cards tr { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 8px; padding: 8px 0; border-bottom: 1px solid var(--border); }
  table.cards td { padding: 0; border: none; color: var(--muted-foreground); overflow-wrap: anywhere; }
  table.cards td:empty { display: none; }
  table.cards td.main-cell { order: -1; width: 100%; color: var(--foreground); font-size: 16px; }
  table.cards td.num { text-align: left; }
  .answer { margin: 16px -16px 0; padding: 12px 16px 16px; }
  .answer .buttons { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
`
