# issue と PR の繋がり（links と /api/links）

PR の本文が指す issue を `links` 表に積み、`GET /api/links` が JSON で返す。抜き出しは `src/server/links.ts`、積むのは `routes/webhook/github.ts`、読む口は `routes/api/links.ts`。

## Sub-features

- 種類 `closes`（Closes・Fixes・Resolves の後の番号か issue の URL）、`refs`（Refs の後か、行全体が番号だけの行）、`mention`（文の途中）。同じ issue は強い方の1行にまとめる
- 閉じる語か Refs の後の `#N` は PR と同じ repo の issue。`owner/repo#N` と issue の URL は repo を問わず読む。番号だけの行と文の途中の `#N` は、設定の `links.bareRefRepos` にある repo の PR だけで読む。文の途中の `#N` のうち、`PR #N` と、`links.ignoredPrefixes` の語が直前にあるものは数えない
- PR の本文を持つ delivery（pull_request、pull_request_review、PR への issue_comment）を受けるたびに、その PR の行を消して入れ直す。items を書かなかった古い delivery では触らない
- `?issue=<N>` は issue を指す PR の一覧（repo、number、kind、title、state、url、updated_at）。issue の repo は `&repo=` で渡し、省くと `links.defaultIssueRepo`。どちらも無ければ 400。`?pr=<owner/repo#N>` は PR が指す issue の一覧
- 改名: `repoAliases` の `stored` と `shown` は同じ repo。受け口は `stored` の名前で積み、`/api/links` は `shown` の名前で返す（`src/server/repos.ts`）
- 未認証は Access の 302。サービストークンは `access.apiClientIds` にある client id だけ `/api/` を通る

## How to get to it (user POV)

サービストークンを付けて curl で読む。ブラウザでは Access のログインの後に `/api/links?issue=<N>&repo=<owner/repo>` を開く。

## Driving it

- `local.sh` の links の段。`example/obs-links` に PR の opened（Closes と文中の番号）、参照を消した edited、遅れて届いた古い opened を送り、`/api/links` を curl で読む
- `local.sh` の items の段（`items-check.ts`）が、`links.bareRefRepos` に無い repo の PR の `Closes #1` が同じ repo の issue を指すことを見る
- `minimal-local.sh` が、links の設定が無いときの 400 と、番号だけの参照を数えないことを見る
- 埋め戻し: `bun scripts/backfill-links.ts` が手元の D1 を読むだけで件数と例と SQL を `artifacts/backfill-links/` に書く。`--apply` で流し、`--remote` で公開先の D1 に替える。何度流しても同じ結果になる

## Gotchas

- 本文を持たない delivery（pull_request の無い payload）では links に触らない。body が null の PR は参照を全部外す
- payload が 900KB を超えて null の event は本文を読めない。その PR は前の本文の links のまま残る
- App を入れる前の PR は events に無いので links にも無い
- `owner/repo#N` は issue か PR かを区別しない。PR の番号を書いた行も links に入る
- `repoAliases` に無い repo の名前は、本文に書かれた大文字小文字のまま積む
- items の url は届いた payload のままなので、改名の前に最後に届いた PR は古い名前の url で返る（GitHub が新しい名前へ転送する）
- D1 の1文の束縛パラメータは100まで（https://developers.cloudflare.com/d1/platform/limits/）。links は1行6値なので、webhook は16行ずつの INSERT に分けて batch で入れる。1文で入れると、参照が17件以上の PR の webhook が 500 で落ちる
