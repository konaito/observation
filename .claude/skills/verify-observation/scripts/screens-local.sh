#!/usr/bin/env bash
# 画面だけで操作する手元の検証（docs/design/phase-6-dashboard.md の13.4）。
# 版を一時ディレクトリに出し、空の D1、偽の Yonabe、偽の宛先、偽の Cloudflare Access、開発サーバーを立て、画面のフォームと tick で動かす。
# 流すのは screens-drive.ts、判定は screens-check.ts。phone だけは agent-browser で本物のブラウザを使う。
set -euo pipefail
SCENES="make fail approve question forge hostile phone"
TOKEN="token"
MISSING="relate"
usage() {
  echo "usage: screens-local.sh [--only <場面>[,<場面>…]] [版]"
  echo "  版はコミット（ref）か、git の作業ツリーのディレクトリ。既定はこの台本のある作業ツリーで、まだコミットしていない変更も写す"
  echo "  場面: $SCENES $TOKEN"
  echo "  まだ無い場面: ${MISSING}（関連を足して外す画面 /resources/:id が無い）"
}
ONLY=""
VERSION=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help) usage; exit 0 ;;
    --only) [ $# -ge 2 ] || { usage >&2; exit 2; }; ONLY="$2"; shift 2 ;;
    -*) usage >&2; exit 2 ;;
    *) [ -z "$VERSION" ] || { usage >&2; exit 2; }; VERSION="$1"; shift ;;
  esac
done
WANTED="${ONLY//,/ }"
for s in $WANTED; do
  case " $MISSING " in *" $s "*) echo "場面 $s はまだ無い" >&2; exit 2 ;; esac
  case " $SCENES $TOKEN " in *" $s "*) ;; *) echo "場面 $s は無い" >&2; usage >&2; exit 2 ;; esac
done
[ -n "$WANTED" ] || WANTED="$SCENES $TOKEN"
wanted() { case " $WANTED " in *" $1 "*) return 0 ;; esac; return 1; }

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
MAIN="$(dirname "$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)")"
fail() { echo "FAIL: $*" | tee "$OUT/result.txt"; exit 1; }
. "$HERE/lib.sh"
OUT="$(evidence_dir screens-local)"
WORK="$(mktemp -d -t observation-screens)"
KIDS_UNDER="$WORK"
export BROWSER="verify-observation-$(run_id s)"
cleanup() {
  in_main_shell || return 0
  if wanted phone; then agent-browser --session "$BROWSER" close > /dev/null 2>&1 || true; fi
  stop_all
  rm -rf "$WORK"
  echo "証拠: $OUT"
}
trap cleanup EXIT

export_version app "${VERSION:-$REPO}"
cat "$OUT/versions.txt"
APP="$WORK/app"

export OBSERVATION_CONFIG="$OUT/observation.config.json"
echo '{ "name": "observation", "allowedAccounts": ["example"], "yonabe": { "url": "https://yonabe.example.com", "senders": ["example"] } }' > "$OBSERVATION_CONFIG"
mkdir "$OUT/served"
: > "$OUT/dest.jsonl"
: > "$OUT/yonabe.jsonl"
PORTS="5580 5639"
launch yonabe "$OUT/yonabe.log" "$WORK" $PORTS bun "$HERE/fake-yonabe.ts" {port} "$OUT/yonabe.jsonl" || fail "5580-5639 に空きが無い"
await_server yonabe "" 10 || fail "偽の Yonabe を立てられない（$OUT/yonabe.log）"
launch dest "$OUT/dest.log" "$WORK" $PORTS bun "$HERE/fake-target.ts" {port} "$OUT/dest.jsonl" "$OUT/served" || fail "5580-5639 に空きが無い"
await_server dest "" 10 || fail "偽の宛先を立てられない（$OUT/dest.log）"
launch access "$OUT/access.log" "$WORK" $PORTS bun "$HERE/fake-access.ts" {port} "$(printf 'a%.0s' $(seq 64))" || fail "5580-5639 に空きが無い"
await_server access "" 10 || fail "偽の Cloudflare Access を立てられない（$OUT/access.log）"
export YONABE_AT="http://127.0.0.1:$yonabe_PORT" DEST_AT="http://127.0.0.1:$dest_PORT" ACCESS_AT="http://127.0.0.1:$access_PORT"

(cd "$APP" && bun install --frozen-lockfile) > "$OUT/install.log" 2>&1 || fail "bun install が落ちた（$OUT/install.log）"
write_env() { bun "$HERE/screens-drive.ts" "$OUT" "$APP" - env "$1" > "$APP/.env"; }
write_env person
(cd "$APP" && bunx void db migrate) > "$OUT/migrate.txt" 2>&1 || fail "void db migrate が落ちた（$OUT/migrate.txt）"

# start_dev <200 を待つパス>: DEV_NO_AUTH の無い設定では、どのパスも 200 にならないので空にする
start_dev() {
  launch dev "$OUT/dev.log" "$APP" $PORTS bunx vite --port {port} --strictPort || fail "5580-5639 に空きが無い"
  await_server dev "$1" 90 || fail "開発サーバーを立てられない（$OUT/dev.log）"
}
drive() { DEV_PID="$dev_PID" bun "$HERE/screens-drive.ts" "$OUT" "$APP" "http://127.0.0.1:$dev_PORT" "$@"; }

start_dev "/?state=all"
for s in $SCENES; do
  if wanted "$s"; then drive "$s"; fi
done
if wanted "$TOKEN"; then
  drive "$TOKEN:before"
  stop_pid "$dev_PID" "$KIDS_UNDER"
  write_env access
  start_dev ""
  drive "$TOKEN:after"
fi
stop_all
bun "$HERE/screens-drive.ts" "$OUT" "$APP" - finish

bun "$HERE/screens-check.ts" "$OUT/facts.json" $WANTED | tee "$OUT/check.txt" || fail "判定が外れた（$OUT/check.txt）: $(grep '^FAIL' "$OUT/check.txt" | head -3 | cut -c1-160 | tr '\n' ' ')"
bun "$HERE/screens-check.ts" --self-test "$OUT/facts.json" $WANTED > "$OUT/self-test.txt" || fail "証拠を変えても外れない判定がある（$OUT/self-test.txt）"
echo "PASS screens-local（判定 $(grep -c '^PASS' "$OUT/check.txt") 件、場面 $(echo $WANTED | wc -w | tr -d ' ') 個${ONLY:+だけ: $ONLY}、${SECONDS}秒）" | tee "$OUT/result.txt"
