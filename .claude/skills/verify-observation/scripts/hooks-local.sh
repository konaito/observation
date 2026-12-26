#!/usr/bin/env bash
# Hook の手元の検証。版を一時ディレクトリに出し、空の D1、偽の宛先（fake-target.ts）、開発サーバーを立て、webhook と API と tick で動かす。
# 流すのは hooks-drive.ts、判定は hooks-check.ts。判定は、偽の宛先が受けた要求、D1 の行、API の応答だけを見る。
set -euo pipefail
CRASHES="event-crash core-gap in-flight"
SCENES="basic api copied-first old overlap limited failing late stop delay approval cooldown schedule chain path-secret notify watch action-label"
LAST="off"
usage() {
  echo "usage: hooks-local.sh [--only <場面>[,<場面>…]] [版]"
  echo "  版はコミット（ref）か、git の作業ツリーのディレクトリ。既定はこの台本のある作業ツリーで、まだコミットしていない変更も写す"
  echo "  場面: $CRASHES $SCENES $LAST"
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
  case " $CRASHES $SCENES $LAST " in *" $s "*) ;; *) echo "場面 $s は無い" >&2; usage >&2; exit 2 ;; esac
done
[ -n "$WANTED" ] || WANTED="$CRASHES $SCENES $LAST"
wanted() { case " $WANTED " in *" $1 "*) return 0 ;; esac; return 1; }

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
MAIN="$(dirname "$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)")"
fail() { echo "FAIL: $*" | tee "$OUT/result.txt"; exit 1; }
. "$HERE/lib.sh"
OUT="$(evidence_dir hooks-local)"
WORK="$(mktemp -d -t observation-hooks)"
KIDS_UNDER="$WORK"
cleanup() {
  in_main_shell || return 0
  stop_all
  rm -rf "$WORK"
  echo "証拠: $OUT"
}
trap cleanup EXIT

export_version app "${VERSION:-$REPO}"
cat "$OUT/versions.txt"
APP="$WORK/app"

export OBSERVATION_CONFIG="$OUT/observation.config.json"
echo '{ "name": "observation", "allowedAccounts": ["example"], "action": { "url": "https://action.example.com", "senders": ["example"] } }' > "$OBSERVATION_CONFIG"
mkdir "$OUT/served"
bun "$HERE/hooks-drive.ts" "$OUT" "$APP" - init
for name in dest now; do
  : > "$OUT/$name.jsonl"
  launch "$name" "$OUT/$name.log" "$WORK" 5460 5519 bun "$HERE/fake-target.ts" {port} "$OUT/$name.jsonl" "$OUT/served" || fail "5460-5519 に空きが無い"
  await_server "$name" "" 10 || fail "偽の宛先（${name}）を立てられない（$OUT/$name.log）"
done
write_env() { bun "$HERE/hooks-drive.ts" "$OUT" "$APP" - env "$1" "http://127.0.0.1:$now_PORT" > "$APP/.env"; }
write_env "http://127.0.0.1:$dest_PORT"

(cd "$APP" && bun install --frozen-lockfile) > "$OUT/install.log" 2>&1 || fail "bun install が落ちた（$OUT/install.log）"
(cd "$APP" && bunx void db migrate) > "$OUT/migrate.txt" 2>&1 || fail "void db migrate が落ちた（$OUT/migrate.txt）"

start_dev() {
  launch dev "$OUT/dev.log" "$APP" 5460 5519 bunx vite --port {port} --strictPort || fail "5460-5519 に空きが無い"
  await_server dev "/?state=all" 90 || fail "開発サーバーを立てられない（$OUT/dev.log）"
}
crash_dev() {
  crash_pid "$dev_PID" || fail "開発サーバーを SIGKILL で止められない"
}
drive() { bun "$HERE/hooks-drive.ts" "$OUT" "$APP" "http://127.0.0.1:$dev_PORT" "$@"; }

start_dev
for s in $CRASHES; do
  wanted "$s" || continue
  rm -f "$OUT/ready"
  drive "$s:before" &
  DRIVE=$!
  for _ in $(seq 1 240); do [ -f "$OUT/ready" ] && break; kill -0 "$DRIVE" 2>/dev/null || break; sleep 0.25; done
  crash_dev
  wait "$DRIVE" || true
  drive "$s:down"
  start_dev
  drive "$s:after"
done
for s in $SCENES; do
  if wanted "$s"; then drive "$s"; fi
done
if wanted "$LAST"; then
  drive "$LAST:before"
  stop_pid "$dev_PID" "$KIDS_UNDER"
  write_env ""
  start_dev
  drive "$LAST:after"
  stop_pid "$dev_PID" "$KIDS_UNDER"
  write_env "http://127.0.0.1:$dest_PORT"
  start_dev
  drive "$LAST:again"
fi
stop_all
bun "$HERE/hooks-drive.ts" "$OUT" "$APP" - finish

bun "$HERE/hooks-check.ts" "$OUT/facts.json" $WANTED | tee "$OUT/check.txt" || fail "判定が外れた（$OUT/check.txt）: $(grep '^FAIL' "$OUT/check.txt" | head -3 | cut -c1-160 | tr '\n' ' ')"
bun "$HERE/hooks-check.ts" --self-test "$OUT/facts.json" $WANTED > "$OUT/self-test.txt" || fail "証拠を変えても外れない判定がある（$OUT/self-test.txt）"
echo "PASS hooks-local（判定 $(grep -c '^PASS' "$OUT/check.txt") 件、場面 $(echo $WANTED | wc -w | tr -d ' ') 個${ONLY:+だけ: $ONLY}、${SECONDS}秒）" | tee "$OUT/result.txt"
