#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  -h | --help)
    echo "usage: core-compare.sh [replay-compare の証拠の dir]"
    echo "  新しい版の D1 の写し（d1-new.sqlite）で、Core の表と既存の表を突き合わせ、写す台本の changes が0になることを見る"
    echo "  dir を省くと、replay-compare.sh を既定の版（f89be27 とこの作業ツリー）で流してから突き合わせる"
    exit 0
    ;;
esac
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
MAIN="$(dirname "$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)")"
OUT="$MAIN/artifacts/verify-observation/$(date -u +%Y%m%dT%H%M%SZ)-core-compare"
mkdir -p "$OUT"
trap 'echo "証拠: $OUT"' EXIT
fail() { echo "FAIL: $*" | tee "$OUT/result.txt"; exit 1; }

SRC="${1:-}"
if [ -z "$SRC" ]; then
  set +e
  "$HERE/replay-compare.sh" 2>&1 | tee "$OUT/replay-compare.txt"
  rc=${PIPESTATUS[0]}
  set -e
  SRC="$(sed -n 's/^証拠: //p' "$OUT/replay-compare.txt" | tail -1)"
  [ "$rc" = 0 ] || fail "replay-compare.sh が終了コード $rc で終わった（${SRC:-証拠の dir が分からない}）"
fi
[ -f "$SRC/d1-new.sqlite" ] || fail "$SRC に d1-new.sqlite が無い"
grep -q '^PASS' "$SRC/result.txt" || fail "$SRC の replay-compare が PASS でない"
{ echo "replay-compare: $SRC"; cat "$SRC/result.txt" "$SRC/versions.txt"; } > "$OUT/source.txt"

errors="$(grep -c '^core ' "$SRC/new-dev.log" || true)"
[ "$errors" = 0 ] || fail "新しい版の開発サーバーが Core の書き込みの失敗を $errors 件出した（$SRC/new-dev.log）"
bun "$HERE/core-compare.ts" "$SRC/d1-new.sqlite" "$OUT" || fail "Core の表が既存の表と合わない（$OUT/core-compare.txt）"
rm -f "$OUT"/d1-*.sqlite
echo "PASS core-compare（$(grep -c '^ok' "$OUT/core-compare.txt") 項目、$(basename "$SRC")）" | tee "$OUT/result.txt"
