#!/usr/bin/env bash
# 受け入れ条件の10個（docs/requirements.md の14章）を1本で判定する。いまある台本を流し、acceptance-check.ts が条件ごとに PASS か FAIL を1行で出す。
# 途中の台本が落ちても、残りを最後まで流して判定する。1つでも落ちたら終了コード1。
set -euo pipefail
case "${1:-}" in
  "") ;;
  *)
    echo "usage: acceptance-local.sh"
    echo "  この作業ツリーの、まだコミットしていない変更も含む版を見る。local.sh だけが作業ツリーの .env と手元の D1（.void）を使う"
    echo "  流した後の判定だけをやり直すときは bun acceptance-check.ts <証拠の dir>"
    [ "$1" = "-h" ] || [ "$1" = "--help" ] || exit 2
    exit 0
    ;;
esac
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
MAIN="$(dirname "$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)")"
. "$HERE/lib.sh"
OUT="$(evidence_dir acceptance-local)"
mkdir "$OUT/logs"
: > "$OUT/runs.tsv"
echo "証拠: $OUT"
{
  echo "流した日: $(TZ=Asia/Tokyo date +%Y-%m-%d)"
  echo "版: $(git -C "$REPO" log -1 --format='%h %s')（まだコミットしていない変更 $(git -C "$REPO" status --porcelain | wc -l | tr -d ' ') 件）"
} | tee "$OUT/version.txt"

# run <台本> [引数…]: 終了コードと証拠の dir を runs.tsv に1行で残す。落ちても止めない
run() {
  local name=$1 code=0 dir
  shift
  "$HERE/$name.sh" "$@" > "$OUT/logs/$name.log" 2>&1 || code=$?
  dir="$(sed -n 's/^証拠: //p' "$OUT/logs/$name.log" | tail -1)"
  printf '%s\t%s\t%s\n' "$name" "$code" "$dir" >> "$OUT/runs.tsv"
  echo "流した: ${name}（終了コード ${code}、$(grep -E '^(PASS|FAIL|STOP)[ :]' "$OUT/logs/$name.log" | tail -1 | cut -c1-160)）"
}
scenes() { bun "$HERE/acceptance-check.ts" --scenes "$1"; }

run local
for name in replay-compare hooks-local executions-local sources-local screens-local; do
  only="$(scenes "$name")"
  if [ -n "$only" ]; then run "$name" --only "$only" & else run "$name" & fi
  while [ "$(jobs -rp | wc -l)" -ge 2 ]; do sleep 1; done
done
wait

code=0
bun "$HERE/acceptance-check.ts" "$OUT" || code=$?
echo "${SECONDS}秒" >> "$OUT/version.txt"
echo "証拠: $OUT"
exit "$code"
