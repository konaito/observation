# 画面で答え、Hook を動かす

`/inbox`、`/overview`、`/hooks`、`/executions`、`/events`、`/resources`、`/settings` の画面。人の番のものに答え、Hook を作って動かし、失敗を見てやり直す。届いた Event と観測した Resource を見て、関連を足す。決まりは `docs/design/phase-6-dashboard.md`。画面は `routes/(screen)/`、部品は `src/server/screen/`、POST の守りは `src/server/access.ts` の `screenWriteRefusal`。ブラウザの JavaScript は使わず、フォームの POST だけで動く。

## Sub-features

| 住所 | できること | 判定に使う値 |
| --- | --- | --- |
| `/inbox` | 答えを待つ介入の一覧。ナビの「自分の番」に数が出る | `[data-testid=waiting]`、行の `data-kind` と `data-status` |
| `/inbox/:id` | 送るもの、答えるとどうなるか、答えるボタン | `data-open`、`[data-testid=request]`、`[data-testid=closed]` の `data-decision` |
| `/overview` | 止まっている Hook と Source、動いていない AI の判定、直近の失敗、状態ごとの数 | `[data-testid=stopped-hooks]` の `data-hook` と `data-reason`、`[data-testid=ai]` の `data-state`（動いているときと、設定が無いときは出ない）、`[data-testid=failures]`、`[data-testid=calm]` |
| `/hooks`、`/hooks/new`、`/hooks/:id` | 作る、確かめる、試す、有効にする、止める、直す、消す | `[data-testid=hook-state]` の `data-state`、`[data-testid=stopped]` の `data-reason`、`[data-testid=try-result]` の `data-sends` |
| `/executions`、`/executions/:id` | 絞り込み、AI の判定の答えと理由、要求（見出しは「送る要求」か「送った要求」。決まりは設計の3.3）と相手の応答、やり直し | `data-status`、`data-judging`（AI の判定待ちの実行だけ。`/hooks/:id` と `/events/:id` の行、`/hooks/:id` と `/overview` の件数にも付く）、`data-held`（429 で止め置いた実行だけ。付く所は `data-judging` と同じ）、`data-unbuilt`（要求を組み立てられず、次の処理で失敗にする実行だけ。付く所は `data-judging` と同じ）、`data-run-state`、`[data-testid=reason]` の `data-error-code`、`[data-testid=sent]` の `data-unsent`（要求を送っていない理由の印。設計の3.3）、`[data-testid=judgment]` の `data-outcome`（判定の条件の無い Hook の実行には出ない）、`[data-testid=to-judgment]` の `href` |
| `/events`、`/events/:id` | `source` と `type` で絞る。届いた値の全部と、その Event で作られた実行 | `[data-testid=events]` の行の `data-id`、`[data-testid=made]` の `data-count` |
| `/resources`、`/resources/:id` | 題で探す。いまの状態、関連、直近の Event。人が関連を足し、外す | `[data-testid=relation]` の `data-other`、`data-type`、`data-origin`、`data-direction`、`[data-testid=candidate]` の `data-known` と `data-filled` |
| `/settings` | 足りない設定と秘密の値、Source、宛先、AI の判定、Access。読むだけ | `[data-testid=missing]` の `data-count`、`tr[data-secret]` の `data-state`、`tr[data-source]` の `data-state`、`[data-testid=ai]` の `data-state`、`tr[data-ai]` の `data-count` と `data-limit`、`tr[data-access=mcp]` の `data-state` |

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
- 同じ関連をもう一度足しても 303 で移り、行も Event も増えない。書けたかどうかは D1 の `manual.relation.added` の数で見る
- サービストークンが画面で関連を書けないのは、`access.ts`、画面の `_middleware.ts`、`relation-api.ts` の3か所が断るため。1か所だけ壊しても `token` の場面は通る
- `ai` の場面は、`screens-drive.ts` の `AI` に書いた1日の上限（`callsPerDay`）をちょうど使い切る。数えるのは、Event の yes と no、`/test`、401、上限に届く分の yes の5回である。429 と 529 の1回は、偽の AI が受けても回数と額に数えない（#118）。AI を呼ぶ Event を足したら、上限と `screens-check.ts` の回数を一緒に増やす。後の `hostile` と `phone` は AI に聞けないので、判定の行を `judge` で D1 に直に書く
- 429 で止めた後は、`jobs` の `judge` の行の `next_at` と一緒に `failures` も0に戻す。残ると1回の tick で1件しか呼ばず、次の 429 で止める時間も長くなる
- 429 で止め置いた実行（`status` が `pending` で、`due_at` が `expires_at` と同じ）は、行と件数に「429で止め置いている」と出る。止めた時刻を過ぎても、429 を受けた1件が送れて戻されるまで送らない。`/executions/:id` の「送る予定」は時刻を出さず、「429を受けた1件が送れたら、順に戻して送る」と出す。止め置いた間に組み立てられなかった実行は送らないので、要求の節と「送る予定」に「429を受けた1件が送れたら、戻して失敗にする」と出し、`data-unsent` は `template`。絞り込みで `pending` を選ぶと止め置いた実行も出る。決まりは設計の3.3、見分けは `src/server/screen/words.ts` の `isHeld` と、件数の SQL の `heldPending`
- 要求を組み立てられなかった実行（`status` が `pending` で、`error_code` が `template`）は、見出し、行、件数、「送る予定」に「次の処理で失敗にする」と出る。次の処理で送らずに失敗になる。止め置いた実行は、組み立てられなくても止め置きの側に出て、`data-unbuilt` は付かない。絞り込みで `pending` を選ぶとどちらも出る。見分けは `isUnbuilt` と、件数の SQL の `unbuiltPending`
- `replay-compare.sh` は `/executions/:id` を開かない。実行の画面が前の版と同じかは、その台本では分からない
- フォームの改行は CRLF で届く。画面は LF に直して保存し、送る
