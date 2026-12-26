# yonabe ラベルで Yonabe に PR を頼む

issue に、設定の `yonabe.label` の名前（既定は `yonabe`）のラベルを付けると、受け口（`routes/webhook/github.ts`）が保存の後に Yonabe の `POST /api/runs` を呼ぶ。決まりは `src/server/yonabe.ts`、D1 の読み書きは `src/server/yonabe-db.ts`、表は `action_requests`。

## Sub-features

- 条件: `issues.labeled`、いま付いたラベルが `yonabe.label` の名前、issue が open、sender が `yonabe.senders`、アカウントが `allowedAccounts` にいる。他人のラベル、閉じた issue、PR は `skipped` として理由を残す。別のラベルと許可していないアカウントは行を作らない
- ラベルの名前は、設定の `yonabe.label`（vars の `YONABE_LABEL`）で決まる。書かなければ `yonabe`。大文字と小文字は区別しない。別の名前を書いた導入先では、`yonabe` という名前のラベルは行を作らない。検査は `lib/settings.ts` の `LABEL` で、1〜50文字、前後の空白と改行と制御文字を断る
- 呼ぶのは応答の後（waitUntil）。webhook の応答は呼び出しを待たない
- Idempotency-Key は `X-GitHub-Delivery`。同じ delivery の再送は受け口が duplicate で返すので、呼ばない。付け直しは新しい delivery なので新しい Key で呼ぶ。動いている間は Yonabe が 409 と今の run を返し、`active` として同じ run を結ぶ
- やり直すのは 5xx、つながらない、時間切れ（7秒）だけで3回まで。待ちは1秒、3秒。401・403・404・409・422 は `rejected`、429 は `limited`、Access の 302 は `failed` で、どれも1回で止める
- `yonabe` の設定が無ければ、行も残さず何もしない。設定があって秘密の値が無いと `unconfigured` を残して呼ばない
- 理由に残す文（応答の本文、Access の転送先、つながらないときの文、`/item` で読み直した run の error）に、送った秘密の値（`YONABE_ACCESS_CLIENT_ID`、`YONABE_ACCESS_CLIENT_SECRET`、`YONABE_API_TOKEN`）があれば `***` に伏せる。切る前に伏せる。値が無ければ文は変わらない
- `yonabe.hook`（vars の `YONABE_HOOK`）があると、受け口は `pending` の行を書いて Yonabe を呼ばない。秘密の値の有無は見ない。頼まない理由（`skipped`）の行は今までどおり。`/item` を開いたとき、Hook の実行（id は `<hook>:<Event の id>`）が終わっていれば、`pending` の行に1回だけ写す。終わっていない実行と実行の無い行は、D1 に書かず、行の `data-hook` に状態の名前、理由の欄に文言を出す。対応は `docs/design/phase-3-executions.md` の7.3、コードは `src/server/yonabe-hook.ts`
- `data-hook` の `held` は、429 で止め置いた実行（`status` が `pending` で、`due_at` が `expires_at` と同じ）で、理由の欄は「429 で止め置いている。429 を受けた1件が送れたら、順に戻して送る」。止め置いた間に組み立てられなかった実行（`error_code` が `template`）は、同じ `held` で「429 で止め置いている。429 を受けた1件が送れたら、戻して失敗にする」。`judging` は AI の判定待ちの `waiting`（`approval` が無く、`due_at` が `expires_at` と同じ）で、「AI の判定待ち。当てはまると答えるまで送らない」。どちらの `due_at` も期限の時刻なので、時刻を出さない。見分けは実行の画面と同じ `isHeld` と `isJudging`（`src/server/screen/words.ts`）。`/item` の行に `data-held` と `data-judging` は付かない
- `data-hook` の `unbuilt` は、止め置いていない、要求を組み立てられなかった実行（`status` が `pending` で、`error_code` が `template`）で、理由の欄は「要求を組み立てられなかった（template）。次の tick で失敗にする」。次の tick で送らずに失敗になり、`/item` を開くと `template: <理由>` の `failed` に写る。Hook を 429 で止めている間は `paused` のまま。`/item` の行に `data-unbuilt` は付かない
- PR: `pull_request` の `head.ref` が run の `branch`（`yonabe/issue-N-xxxxxx`）なら、その行に PR を結ぶ。`/item` を開いたとき、終わっていない run と PR の無い done を `GET /api/runs/:id` で1回読み直す（5件まで、4秒）
- 画面: `/item` の `[data-testid=yonabe]` の行。`data-delivery`、`data-outcome`、`data-run-state`、`data-hook`（`yonabe.hook` があって写していない行だけ。止め置きは `held`、AI の判定待ちは `judging`、要求を組み立てられなかった行は `unbuilt`）、`[data-testid=yonabe-run]`、`[data-testid=yonabe-pr]`

## How to get to it (user POV)

GitHub（スマホでも）で、ラベル（既定は `yonabe`）を作った repo の open な issue に、そのラベルを付ける。数分で PR が出る。結果は公開先の `/item?repo=<owner/name>&number=<N>` の「Yonabe」の表で見る。

## Driving it

- `scripts/yonabe-local.sh`。偽の Yonabe（`scripts/fake-yonabe.ts`）を立て、`.env` の `YONABE_URL` をそこへ向ける。repo の名前の最後（`-s429`、`-hang` など）で偽の Yonabe の応え方を選ぶ。判定は `scripts/yonabe-check.ts`
- 設定したラベル名は `scripts/yonabe-local.sh --label acme-bot`。設定ファイル、vars、受け口、`/item` を通して、その名前のラベルで行ができ、`yonabe` という名前のラベルで何も起きないのを見る
- 新しい名前（設定の節 `action`、変数と secret の `ACTION_…`、run のブランチの `action/`）は `scripts/yonabe-local.sh --names action`。節と変数だけを新しい名前にし、secret を前の名前のまま残した導入先は `--names mixed`。名前は `src/server/action-env.ts` が新しいほうから読み、空のときだけ前の名前を読む。設定の節は `lib/settings.ts` がどちらか一方だけを受け、書いた節の名前で vars を出す
- ラベル: `bun scripts/yonabe-label.ts --list` で候補、`bun scripts/yonabe-label.ts <owner/repo>` で作る。どちらも設定のラベル名で動く。本物の GitHub に書くので台本では流さず、`test/yonabe-label.test.ts` が偽の `gh` と偽の GitHub で見る
- `yonabe.hook` があるときの受け口と `/item` の写し方は `test/yonabe-hook.test.ts`。`void/db` を bun:sqlite の drizzle に差し替え、7.3の表の行ごとに実行の行を直接書いて見る
- `yonabe.hook` に移す手順と戻す手順は、`scripts/executions-local.sh --only move`。受け口、Hook、`/item` を通して、ラベルごとに run が1つなのを見る。`--label acme-bot` を足すと、設定、送るラベル、Hook の条件の値をその名前にして同じ判定をする

## Gotchas

- `.env` があると yonabe-local.sh は止まる（YONABE_URL を偽物に向けられないため）
- `yonabe.label` を変えても、`yonabe.hook` の Hook の条件の値は変わらない。Hook の定義の `event.payload.label.name` の値も同じ名前にする。違うと、設定したラベルの行は `data-hook` が `unmatched` のまま残り、`yonabe` という名前のラベルは行の無いまま Hook が Yonabe に頼む
- `scripts/yonabe-label.ts` は設定ファイルからラベル名を読むので、設定ファイルが無いと止まる
- Yonabe に Claude の鍵か、その owner の GitHub のトークンが無いと、POST は 422 で `rejected` になる。issue にはコメントが付かないので、理由は `/item` で見る
- `yonabe.hook` があると、ラベルの直後の行は `pending` のままで、Hook が送るのは次の tick（最大で約1分）。写すのは `/item` を開いたとき。`run_state`、ブランチ、PR は、写した後の読み直しが埋めるので、`YONABE_*` の秘密の値が無いと出ない
- `yonabe.hook` を外して前の経路に戻すと、その間に書かれて一度も `/item` で開かれなかった行は「送信中」のまま残る。`yonabe.hook` を書き直して開けば写る
- 前の経路に戻すとき、出し直した直後に Hook を止めると、まだ判定していないラベルがどちらからも頼まれない。tick を待ってから止める
- `data-hook` の理由は、開いたときの Hook の状態で決まる。条件に合わなかったラベルも、Hook を止めて有効に戻した後に開くと `before-hook` と出る
- waitUntil が切れると行が `pending` のまま残る。そのときは同じ delivery を GitHub の App の設定（Advanced）から送り直しても、受け口が duplicate で返すので呼ばない。ラベルを付け直す
