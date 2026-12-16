---
name: verify-observation
description: observation（GitHub App の webhook を D1 に積み、一覧、履歴、統計、JSON の API で見る Void アプリ）の動きを、手元の開発サーバーで使う人と同じ経路で確かめる台本。webhook の受け口、署名の確認、D1 への追記、画面、/api/links、/api/items、yonabe ラベル、設定の読み方を変えたときに使う。Cloudflare のアカウントも GitHub App も要らない。
---

# verify-observation

observation を手元で動かして、証拠を `artifacts/verify-observation/<UTC時刻>-<台本の名前>/` に残す。`artifacts/` は本体の checkout にあり、gitignore してある。worktree から走らせても証拠は本体に残る。

要るものは `bun`、`python3`、`agent-browser`（画面を開くのは local.sh だけ）。Cloudflare と GitHub にはつながない。

| 台本 | 設定 | 確かめること |
| --- | --- | --- |
| `scripts/local.sh` | `observation.config.example.json` | 署名、追記、一覧、履歴、links、改名した repo、items、統計 |
| `scripts/yonabe-local.sh` | 同じ。`YONABE_URL` だけ偽の Yonabe に向ける | yonabe ラベルの条件、やり直し、記録、画面 |
| `scripts/minimal-local.sh` | `name` と `allowedAccounts` だけ | 省ける機能の設定が無いときに、何もしないか断ること |

どの台本も環境変数 `OBSERVATION_CONFIG` で設定ファイルを渡すので、自分の `observation.config.json` があっても結果は変わらない。

## local.sh

```sh
.claude/skills/verify-observation/scripts/local.sh
```

- Launch: `bun install`、`bunx void db migrate`、`bunx vite --port <5320〜5340 の空き> --strictPort`。一覧が 200 を返したら使える
- `.env` の `DEV_NO_AUTH=1` で Access を飛ばす（hostname が localhost か 127.0.0.1 のときだけ効く）。`.env` が無ければ検証用に作り、終わりに消す。あれば `DEV_NO_AUTH=1` と `GITHUB_WEBHOOK_SECRET` が要る
- Drive: `scripts/send-webhook.ts` で署名なし、違う署名、正しい署名、同じ delivery の再送を送る。画面は `agent-browser` で開く
- 判定: 401、401、`"stored":true`、`duplicate delivery`。D1 の `events` に delivery の行がある。一覧に `tr[data-key="example/obs-local#<N>"]` があり、題の `<b>` が `&lt;b&gt;` にエスケープされている。履歴の `[data-testid=history]` に `issues.opened` がある
- links: `example/obs-links` に PR の opened（`Closes example/old-name#<N>` と文中の番号）、参照を消した edited、遅れて届いた古い opened を送る。`/api/links?issue=` が closes と mention を返し、edited の後と遅れた opened の後は `"prs":[]` になる。`?pr=` が issue を返す。`issue=abc` は 400
- 改名: `example/old-name` の名前で PR の opened（`Closes #<N>`）を送り、同じ番号の PR の edited を `example/new-name` の名前で2回送る（`Refs example/new-name#<N>` で closed、参照なし）。`/api/links` の issue と PR の repo が `example/new-name` で返り、旧名の opened の PR が新名の edited の状態と kind で1件だけ返る。`?pr=` は新旧どちらの名前でも同じ応答になる。参照を消すと `"prs":[]`。`/item?repo=example/new-name` の履歴に opened と edited が両方あり、一覧の行は1行
- items: `scripts/items-check.ts` が `example/obs-items-<RUN>` に issue の opened、unlabeled、遅れた古い labeled、transferred を送り、`/api/items` の label、assignee、state、repo の絞り込みと 400 を JSON で判定する。`links.bareRefRepos` に無い repo の PR の `Closes #1` が同じ repo の issue を指すことも見る。結果は `items.txt`
- 統計: `scripts/stats-fixtures.ts` で `example/obs-stats-<RUN>` に issue と PR の webhook を13件送り、`/stats?repo=` を agent-browser で開いて `scripts/stats-extract.js` で表を読み、`scripts/stats-check.ts` で期待値（日ごとの件数、中央値と p90、open の残り、repo と actor の行、bot の印）と突き合わせる。JST 0:00〜1:30 は確かめずに PASS の行に断り書きを付ける
- 手元の D1 に `example/obs-local` と `example/obs-stats-<RUN>` の行が増える。消さない

## yonabe-local.sh

```sh
.claude/skills/verify-observation/scripts/yonabe-local.sh
```

- 偽の Yonabe（`scripts/fake-yonabe.ts`）を 5341〜5360 の空きに立て、開発サーバーの `.env` の `YONABE_URL` をそこへ向ける。`.env` があれば止まる
- 他人のラベル、別のラベル、閉じた issue、許可していないアカウント、再送、401・409・422・429・500・503・時間切れ・1回目だけ 502・付け直し・done の run を、署名つきの `issues.labeled` で送る
- 判定（`scripts/yonabe-check.ts`）: webhook の応答が全部2秒未満、偽の Yonabe が受けた POST の回数、Idempotency-Key と本文と `accept-language: ja`、やり直しの間隔、D1 の `yonabe_requests` の outcome・http_status・attempts・reason（日本語の文と code）、`/item` の `data-outcome` と `data-run-state` と PR のリンク
- 結果は `check.txt`、送った webhook は `webhook.txt`、偽の Yonabe が受けたものは `fake-yonabe.jsonl`

## minimal-local.sh

```sh
.claude/skills/verify-observation/scripts/minimal-local.sh
```

- 必須の値だけの設定ファイルを証拠のディレクトリに作って使う。`.env` があれば止まる
- 判定: yonabe ラベルの webhook を積んでも `yonabe_requests` に行が無く、`/item` に Yonabe の表が出ない。`repo=` の無い `/api/links?issue=1` が 400、付ければ PR を返す。PR の本文の `Closes #1` だけを数え、番号だけの行と文の途中の `#N` は数えない。許可していないアカウントの webhook を積まない

## 証拠

| ファイル | 中身 |
| --- | --- |
| `result.txt` | `PASS ...` か `FAIL: <理由>` |
| `webhook.txt` | 送った webhook ごとのステータスと本文 |
| `links.txt` | `/api/links` の応答 |
| `rename.txt`、`rename-item.html`、`rename-index.html` | 改名をまたいだ webhook と `/api/links` の応答、履歴と一覧の HTML |
| `d1-*.json` | D1 の行（`void db execute --json` の出力） |
| `items.txt` | `/api/items` の判定 |
| `index.png`、`item.png`、`stats.png` | 一覧、履歴、統計のスクショ |
| `stats-expected.json`、`browser-stats.json`、`stats-check.txt` | 統計の期待値、ブラウザで読んだ表、突き合わせの結果 |

## 後片付け

- 台本は自分で立てた開発サーバー（pid）と、自分の agent-browser のセッションだけを閉じる。プロセス名では止めない
- 証拠のディレクトリは消さない

## 機能の地図

`features/README.md` にある。台本で確かめていない機能を変えたら、地図の手順で手で確かめ、台本に足す。
