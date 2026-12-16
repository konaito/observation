# 一覧

`GET /`（`routes/index.tsx`）。`items` を GitHub の `updated_at` の新しい順に300件まで出す。

## Sub-features

- `?state=open`（既定）と `?state=all` の切り替え。選んでいる方に `aria-current="page"`
- 見出しの横に、最後に受けた時刻（`[data-testid=last-received]`）
- 行ごとに `tr[data-key="<owner/repo>#<N>"]`、状態は `.state[data-state]`（open、closed、merged、deleted）
- 題はエスケープして出す

## How to get to it (user POV)

公開先の `/` を開く（Access のログインの後）。

## Driving it with agent-browser

- `open "http://127.0.0.1:<port>/?state=all"`、`eval "document.querySelector('tr[data-key=\"example/obs-local#<N>\"]')?.innerText"`
- HTML だけでよければ、`curl -s "http://127.0.0.1:<port>/?state=all"` で `data-key` を grep する

## Gotchas

- 閉じた issue は `?state=open` に出ない。確かめるときは `?state=all` を開く
