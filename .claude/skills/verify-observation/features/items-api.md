# 全 repo の issue（/api/items と item_meta）

全部の repo の issue と PR を、外の道具から1回で読む口。読む口は `routes/api/items.ts`、積むのは `routes/webhook/github.ts` の `writeItem`、中身は `item_meta` 表（`db/schema.ts`）、埋め戻しは `scripts/backfill-items.ts`。

## Sub-features

- 絞り方: `repo`（カンマで複数、`repoAliases` の2つの名前は同じ repo）、`state`（既定 open。transferred もある）、`kind`（既定 issue）、`label`、`assignee`（複数は全部に当たるもの）、`body=1`、`limit`（既定と上限は 2000、超えたら `truncated: true`。ページ送りは無い）
- 返す形: `{"items":[{"repo","number","kind","title","state","url","author","labels","assignees","created_at","updated_at","closed_at","body"?}],"count","truncated"}`。repo は `shown` の名前で返す
- `item_meta`: webhook が items を書けた delivery で、payload に labels のキーがあるときだけ上書きする。updated_at が古い delivery では書かない
- transferred: 元の行は `transferred`、移し先の行は `changes.new_issue` から作る。同じ updated_at の delivery が遅れて届いても、元の行は open に戻らない
- backfill: App のインストール先の全 repo の開いた issue（`--state all` なら閉じた issue と PR も）を読み、items と item_meta に INSERT だけで足す。D1 と GitHub の食い違いは直さずに出す

## How to get to it (user POV)

curl にサービストークンを付けて、公開先の `/api/items?state=open&label=<名前>` を読む。

## Driving it

- `local.sh` の items の段（`scripts/items-check.ts`）。ラベルと assignee の絞り込み、unlabeled と遅れた古い labeled、transferred、改名した repo の新旧の名前、別の repo の links、引数の誤りの 400 を見る
- 埋め戻し: 自分の GitHub App と `observation.config.json` が要る（`scripts/lib/github-app.ts`）。`bun scripts/backfill-items.ts --out <dir>` で件数を見てから `--apply`。もう一度流して「items に足す: 0」「item_meta だけ足す: 0」を見る

## Gotchas

- GitHub は移した元の issue を state: open のまま transferred で送る。移し先には別に opened が届く
- REST の `/repos/<r>/issues` は PR も返すので、`pull_request` のある要素を落とす。issue を切った repo は 410 を返すので読まない
- `item_meta` が無い items の行は labels と assignees が null で、label と assignee の絞り込みに出ない。webhook が来るか backfill を流すと埋まる
- `item_meta` は GitHub の updated_at（秒まで）を `>=` で比べて上書きする。同じ秒の labeled と unlabeled が前後して届くと、古いラベルが残ることがある。backfill は INSERT だけなので、この食い違いは直さない。ラベルで動く側は、動く前に GitHub で確かめる
- 別の repo へ移した issue が、移す前の repo の REST の一覧に少しの間出ることがある。backfill は一覧の repo と issue の URL の repo が違うものを足さずに「一覧の repo と URL が違う」として出す
