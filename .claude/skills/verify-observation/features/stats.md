# 統計

`GET /stats`（`routes/stats.tsx`、計算は `src/server/stats.ts`）。`?repo=<owner/name>` で1つの repo に絞る。一覧のナビの「統計」から入る。

## Sub-features

- 見出しの横に集計の開始（`[data-testid=collection-start]`、events の `received_at` の最小）。窓の説明は `[data-testid=window]`（`data-start-day`、`data-event-start-day`）
- 日ごとの件数 `[data-testid=daily]`: `tr[data-day]` ごとに `data-field` が `issue-opened`、`issue-closed`、`pr-opened`、`pr-merged`、`pr-closed`（merge なしの close）。JST の日付で、集計を始める前の日は出さない
- close までの時間 `[data-testid=durations]`: `tr[data-kind=issue|pr]` に `data-n`、`data-median-sec`、`data-p90-sec`。10件未満は `[data-few=true]`。p90 は nearest rank
- open の残り `[data-testid=open-series]`: `tr[data-day]` の `issue` と `pr`。今日の行はいまの時点
- repo ごと `[data-testid=repos]`（`tr[data-repo]`）、actor ごと `[data-testid=actors]`（`tr[data-actor]`、`[bot]` で終わる login は `data-bot=true` とバッジ）
- `items.created_at` が null の行は `[data-testid=unknown]` に件数だけ出す

## How to get to it (user POV)

公開先の `/stats` を開く（Access のログインの後）。repo ごとの表の repo 名を押すと、その repo に絞る。

## Driving it with agent-browser

- `local.sh` の最後の段。`scripts/stats-fixtures.ts` が `example/obs-stats-<RUN>` に13件送り、期待値を JSON に書く。`scripts/stats-extract.js` を `agent-browser eval` に渡して表を読み、`scripts/stats-check.ts` で突き合わせる

## Gotchas

- 手元の D1 には前の回の行が残るので、絶対値は `?repo=` で絞って比べる
- fixture は now の40日前から now までに時刻を置く。#1 だけが窓（30日）より前に作られ、作成には数えず close までの時間にだけ入る。JST 0:00〜1:30 は日をまたぐので `stats-fixtures.ts` が終了コード3で断り、local.sh は統計を確かめずに終える
- 数字は items のいまの状態から出す。reopen の履歴は残らない
