# 1件の履歴

`GET /item?repo=<owner/name>&number=<N>`（`routes/item.tsx`）。その issue・PR に届いたイベントを新しい順に500件まで出す。

## Sub-features

- 上に種類、状態、作った人、更新、GitHub の URL
- `[data-testid=history]` の行は `tr[data-event-id]`。イベントは `<event>.<action>`（例 `issues.closed`）
- `repoAliases` の2つの名前は同じ履歴を出す。webhook を保存名（`stored`）で積むため、改名の前と後のイベントが1つの履歴に並ぶ。見出しの repo は `shown` の名前
- repo か number が無い、number が正の整数でないと 400。行が無いと 404

## How to get to it (user POV)

一覧の題を押す。

## Driving it with agent-browser

`open "http://127.0.0.1:<port>/item?repo=example%2Fobs-local&number=<N>"`、`eval "document.querySelector('[data-testid=history]')?.innerText"`

## Gotchas

- 対象外のアカウントの delivery は積まないので、その repo の履歴は 404 になる
