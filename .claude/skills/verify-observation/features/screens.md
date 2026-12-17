# 画面で答え、Hook を動かす

`/inbox`、`/overview`、`/hooks`、`/executions`、`/settings` の画面。人の番のものに答え、Hook を作って動かし、失敗を見てやり直す。決まりは `docs/design/phase-6-dashboard.md`。画面は `routes/(screen)/`、部品は `src/server/screen/`、POST の守りは `src/server/access.ts` の `screenWriteRefusal`。ブラウザの JavaScript は使わず、フォームの POST だけで動く。

## Sub-features

| 住所 | できること | 判定に使う値 |
| --- | --- | --- |
| `/inbox` | 答えを待つ介入の一覧。ナビの「自分の番」に数が出る | `[data-testid=waiting]`、行の `data-kind` と `data-status` |
| `/inbox/:id` | 送るもの、答えるとどうなるか、答えるボタン | `data-open`、`[data-testid=request]`、`[data-testid=closed]` の `data-decision` |
| `/overview` | 止まっている Hook と Source、直近の失敗、状態ごとの数 | `[data-testid=stopped-hooks]` の `data-hook` と `data-reason`、`[data-testid=failures]`、`[data-testid=calm]` |
| `/hooks`、`/hooks/new`、`/hooks/:id` | 作る、確かめる、試す、有効にする、止める、直す、消す | `[data-testid=hook-state]` の `data-state`、`[data-testid=stopped]` の `data-reason`、`[data-testid=try-result]` の `data-sends` |
| `/executions`、`/executions/:id` | 絞り込み、送った要求と相手の応答、やり直し | `data-status`、`data-run-state`、`[data-testid=reason]` の `data-error-code` |
| `/settings` | 足りない設定と秘密の値、Source、宛先、Access。読むだけ | `[data-testid=missing]` の `data-count`、`tr[data-secret]` の `data-state`、`tr[data-source]` の `data-state` |

- POST の答えは、通れば 303 で画面へ移る。先に答えた人がいる、Hook が止まっているなどで断ったときは、409 で同じ画面を開き直す。入力の誤りは 400 で、打った値を残す
- POST は、`Sec-Fetch-Site: same-origin` か、その header が無ければ `Origin` が自分の origin と同じときだけ通る。ほかは 403
- サービストークンと、`/mcp` のアプリの JWT は、画面の GET も POST も 403

## How to get to it (user POV)

`/` のナビの「自分の番」か、`intervention.requested` の Event で動く Hook が送る通知のリンクから開く。

## Driving it

- `scripts/screens-local.sh`。場面は `--only <場面>` で選ぶ。判定の一覧は `scripts/screens-check.ts`
- 手で見るときは、`DEV_NO_AUTH=1` の `.env` で開発サーバーを立てて開く。curl でフォームを送るには、`-H 'sec-fetch-site: same-origin' --data-urlencode '<欄>=<値>'` を付ける。`-H` が無いと 403
- 介入を1つ作るには、`HOOK_TARGETS` の宛先に `"approval": true` を付け、その宛先へ送る Hook を作って Event を1つ送り、tick を呼ぶ。tick の呼び方は [hooks.md](hooks.md)

## Gotchas

- 承認しても、その場では送らない。次の tick が送る
- `DEV_NO_AUTH=1` では人として通すので、トークンの権限と答えた人のメールは見えない。`token` の場面のように `.env` から外し、偽の Access の JWT で呼ぶ
- `DEV_NO_AUTH` の無い設定では、`HOOK_TARGETS` の `http://` の宛先を断る。手元の偽の宛先のまま外すと、Hook を読む画面が 500 になる
- フォームの改行は CRLF で届く。画面は LF に直して保存し、送る
