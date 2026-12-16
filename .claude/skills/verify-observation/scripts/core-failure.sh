#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  -h | --help)
    echo "usage: core-failure.sh [元の版]"
    echo "  この作業ツリーに observation_events を消すマイグレーションを足した版を作り、replay-compare.sh で元の版と比べる"
    echo "  Core の書き込みが毎回失敗しても、応答、画面、API、既存の6表、Yonabe への要求が元の版と同じことを見る。元の版の既定は f89be27"
    exit 0
    ;;
esac
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
MAIN="$(dirname "$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)")"
OLD_ARG="${1:-f89be27}"
OUT="$MAIN/artifacts/verify-observation/$(date -u +%Y%m%dT%H%M%SZ)-core-failure"
mkdir -p "$OUT"
WORK="$(mktemp -d -t observation-core-failure)"
trap 'rm -rf "$WORK"; echo "証拠: $OUT"' EXIT
fail() { echo "FAIL: $*" | tee "$OUT/result.txt"; exit 1; }

BROKEN="$WORK/broken"
mkdir -p "$BROKEN"
(cd "$REPO" && git ls-files -z --cached --others --exclude-standard | while IFS= read -r -d '' f; do
  if [ -e "$f" ] || [ -L "$f" ]; then printf '%s\0' "$f"; fi
done | tar --null -T - -cf -) | tar -xf - -C "$BROKEN"
TAG="29991231235959_drop_observation_events"
printf -- '-- void:allow-destructive\nDROP TABLE `observation_events`;\n' > "$BROKEN/db/migrations/$TAG.sql"
bun -e '
const [path, tag] = process.argv.slice(1)
const j = JSON.parse(await Bun.file(path).text())
j.entries.push({ idx: j.entries.length, version: "6", when: Date.now(), tag, breakpoints: true })
await Bun.write(path, JSON.stringify(j, null, 2) + "\n")
' "$BROKEN/db/migrations/meta/_journal.json" "$TAG"
git -C "$BROKEN" init -q
git -C "$BROKEN" add -A
git -C "$BROKEN" -c user.name=verify -c user.email=verify@example.com commit -qm "observation_events を消すマイグレーションを足した版"
{ echo "元にした作業ツリー: HEAD $(git -C "$REPO" log -1 --format='%h %s')、まだコミットしていない変更 $(git -C "$REPO" status --porcelain | wc -l | tr -d ' ') 件"; echo "足したマイグレーション: db/migrations/$TAG.sql"; cat "$BROKEN/db/migrations/$TAG.sql"; } > "$OUT/broken.txt"

set +e
"$HERE/replay-compare.sh" "$OLD_ARG" "$BROKEN" 2>&1 | tee "$OUT/replay-compare.txt"
rc=${PIPESTATUS[0]}
set -e
SRC="$(sed -n 's/^証拠: //p' "$OUT/replay-compare.txt" | tail -1)"
echo "replay-compare: $SRC" >> "$OUT/broken.txt"
[ "$rc" = 0 ] || fail "replay-compare.sh が終了コード $rc で終わった（${SRC:-証拠の dir が分からない}）"
grep -q '^PASS' "$SRC/result.txt" || fail "$SRC の replay-compare が PASS でない"

grep '^core ' "$SRC/new-dev.log" > "$OUT/core-errors.txt" || true
bun -e '
import { Database } from "bun:sqlite"
const db = new Database(process.argv[1], { readonly: true })
const n = (sql, ...params) => db.query(sql).get(...params).n
console.log(JSON.stringify({
  events: n("SELECT count(*) AS n FROM events"),
  observation_events_table: n("SELECT count(*) AS n FROM sqlite_master WHERE type = ? AND name = ?", "table", "observation_events"),
  resources: n("SELECT count(*) AS n FROM resources"),
  resource_relations: n("SELECT count(*) AS n FROM resource_relations"),
}))
' "$SRC/d1-new.sqlite" > "$OUT/d1-core.json"
cat "$OUT/d1-core.json"
stored="$(bun -e 'console.log(JSON.parse(await Bun.file(process.argv[1]).text()).events)' "$OUT/d1-core.json")"
failed="$(grep -c 'no such table: observation_events' "$OUT/core-errors.txt" || true)"
total="$(wc -l < "$OUT/core-errors.txt" | tr -d ' ')"
[ "$stored" -gt 0 ] || fail "新しい版の events に行が無い"
[ "$failed" = "$stored" ] && [ "$total" = "$stored" ] || fail "Core の書き込みの失敗が events の行の数（$stored）と合わない: no such table $failed 件、core の行 $total 件（$OUT/core-errors.txt）"
grep -q '"observation_events_table":0,"resources":0,"resource_relations":0' "$OUT/d1-core.json" || fail "Core の表に行が残っている（$OUT/d1-core.json）"
echo "PASS core-failure（Core の書き込みが $stored 件すべて失敗し、$(cat "$SRC/result.txt" | sed 's/^PASS //')）" | tee "$OUT/result.txt"
