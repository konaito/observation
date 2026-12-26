#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  -h | --help)
    echo "usage: replay-compare.sh [元の版] [新しい版]"
    echo "  版はコミット（ref）か、git の作業ツリーのディレクトリ。ディレクトリは、まだコミットしていない変更と新しいファイルも写す"
    echo "  既定は、元の版が f89be27、新しい版がこの台本のある作業ツリー"
    exit 0
    ;;
esac
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
MAIN="$(dirname "$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)")"
OLD_ARG="${1:-f89be27}"
NEW_ARG="${2:-$REPO}"
fail() { echo "FAIL: $*" | tee "$OUT/result.txt"; exit 1; }
. "$HERE/lib.sh"
OUT="$(evidence_dir replay-compare)"
WORK="$(mktemp -d -t observation-replay)"
KIDS_UNDER="$WORK"
cleanup() {
  in_main_shell || return 0
  stop_all
  rm -rf "$WORK"
  echo "証拠: $OUT"
}
trap cleanup EXIT

: > "$OUT/versions.txt"
export_version old "$OLD_ARG"
export_version new "$NEW_ARG"
cat "$OUT/versions.txt"

SECRET="$(bun -e "console.log((await import('$HERE/replay-seq.ts')).SECRET)")"
RUN_BRANCH_PREFIX="$(bun -e "console.log((await import('$HERE/replay-seq.ts')).RUN_BRANCH_PREFIX)")"
# 既定のラベルの名前は版で違う。設定の label を読める版には、列が送るラベルの名前を書いた設定を渡す
config_for() {
  bun -e '
const [seq, app] = process.argv.slice(1)
const { configFor } = await import(seq)
const { parseSettings } = await import(`${app}/lib/settings.ts`)
let readsLabel = true
try {
  parseSettings(configFor(true))
} catch (error) {
  if (!String(error).includes(`unknown key "yonabe.label"`)) throw error
  readsLabel = false
}
console.log(JSON.stringify(configFor(readsLabel), null, 2))
' "$HERE/replay-seq.ts" "$WORK/$1"
}
for label in old new; do
  : > "$OUT/$label-fake-action.jsonl"
  launch "fake_$label" "$OUT/$label-fake-action.log" "$WORK" 5400 5459 bun "$HERE/fake-action.ts" {port} "$OUT/$label-fake-action.jsonl" "$RUN_BRANCH_PREFIX" || fail "5400-5459 に空きが無い"
  await_server "fake_$label" "" 10 || fail "偽の action（${label}）を立てられない（${OUT}/${label}-fake-action.log）"
  eval "fport=\$fake_${label}_PORT"
  cat > "$WORK/$label/.env" <<EOF
DEV_NO_AUTH=1
GITHUB_WEBHOOK_SECRET=$SECRET
YONABE_URL=http://127.0.0.1:$fport
YONABE_ACCESS_CLIENT_ID=fake-client.access
YONABE_ACCESS_CLIENT_SECRET=fake-secret
YONABE_API_TOKEN=yon_fake
EOF
done

for label in old new; do
  (cd "$WORK/$label" && bun install --frozen-lockfile > "$OUT/$label-install.log" 2>&1 && config_for "$label" > "$OUT/$label-observation.config.json" 2> "$OUT/$label-config.log" && OBSERVATION_CONFIG="$OUT/$label-observation.config.json" bunx void db migrate > "$OUT/$label-migrate.txt" 2>&1) &
  eval "SETUP_$label=$!"
done
wait "$SETUP_old" || fail "元の版の bun install、設定の用意、void db migrate のどれかが落ちた（$OUT/old-install.log、$OUT/old-config.log、$OUT/old-migrate.txt）"
wait "$SETUP_new" || fail "新しい版の bun install、設定の用意、void db migrate のどれかが落ちた（$OUT/new-install.log、$OUT/new-config.log、$OUT/new-migrate.txt）"

for label in old new; do
  launch "dev_$label" "$OUT/$label-dev.log" "$WORK/$label" 5400 5459 env OBSERVATION_CONFIG="$OUT/$label-observation.config.json" bunx vite --port {port} --strictPort || fail "5400-5459 に空きが無い"
done
for label in old new; do
  await_server "dev_$label" "/?state=all" 90 || fail "開発サーバー（${label}）を立てられない（${OUT}/${label}-dev.log）"
done
OLD_BASE="http://127.0.0.1:$dev_old_PORT"
NEW_BASE="http://127.0.0.1:$dev_new_PORT"

START_MS="$(bun -e 'console.log(Date.now())')"
set +e
bun "$HERE/replay-drive.ts" "$OLD_BASE" "$NEW_BASE" "$WORK/old" "$WORK/new" "$OUT" "$START_MS" 2>&1 | tee "$OUT/drive.txt"
drive=${PIPESTATUS[0]}
set -e
[ "$drive" = 3 ] && { echo "STOP: 送っている間に JST の日付が変わった。統計の窓が変わるので比べない。走らせ直す" | tee "$OUT/result.txt"; exit 3; }
[ "$drive" = 4 ] && fail "元の版の応答が列の狙いと違う（$OUT/expect.txt）"
[ "$drive" = 5 ] && fail "名前の対応が、前の名前と今の名前のどちらか一方に決まらない（$OUT/drive.txt）"
[ "$drive" = 0 ] || fail "webhook か GET を送れなかった（$OUT/drive.txt）"

stop_all
bun "$HERE/replay-collect.ts" "$WORK/old" "$OUT/old-fake-action.jsonl" "$OUT/old" "$START_MS" "$OUT/d1-old.sqlite" --expect || fail "元の版の D1 を読めないか、列の狙いと違う"
bun "$HERE/replay-collect.ts" "$WORK/new" "$OUT/new-fake-action.jsonl" "$OUT/new" "$START_MS" "$OUT/d1-new.sqlite" || fail "新しい版の D1 を読めない"

SUMMARY="$(grep -E '^webhook ' "$OUT/drive.txt" | tail -1)"
if bun "$HERE/replay-diff.ts" "$OUT/old" "$OUT/new" > "$OUT/diff.txt"; then
  cat "$OUT/diff.txt"
  echo "PASS replay-compare（${SUMMARY}、D1 の既存の6表、${SECONDS}秒）" | tee "$OUT/result.txt"
else
  cat "$OUT/diff.txt"
  fail "元の版と新しい版の結果が違う（$OUT/diff.txt）"
fi
