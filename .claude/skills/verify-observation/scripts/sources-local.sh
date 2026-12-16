#!/usr/bin/env bash
# Source の手元の検証。版を一時ディレクトリに出し、空の D1、偽のサービス（fake-sources.ts）、開発サーバーを立て、tick と Slack の要求で動かす。
# 流すのは sources-drive.ts、判定は sources-check.ts。判定は、偽物が受けた要求、D1 の行、GET /api/sources の応答だけを見る。
# 本物のサービスにつながないよう、開発サーバーは DEV_SOURCE_ORIGIN が偽物を指す .env でしか立てない
set -euo pipefail
SCENES="gmail gcal meeting freee slack auth"
usage() {
  echo "usage: sources-local.sh [--only <場面>[,<場面>…]] [版]"
  echo "  版はコミット（ref）か、git の作業ツリーのディレクトリ。既定はこの台本のある作業ツリーで、まだコミットしていない変更も写す"
  echo "  場面: $SCENES"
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
  case " $SCENES " in *" $s "*) ;; *) echo "場面 $s は無い" >&2; usage >&2; exit 2 ;; esac
done
[ -n "$WANTED" ] || WANTED="$SCENES"
wanted() { case " $WANTED " in *" $1 "*) return 0 ;; esac; return 1; }

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
MAIN="$(dirname "$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)")"
fail() { echo "FAIL: $*" | tee "$OUT/result.txt"; exit 1; }
. "$HERE/lib.sh"
OUT="$(evidence_dir sources-local)"
WORK="$(mktemp -d -t observation-sources)"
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
drive() { bun "$HERE/sources-drive.ts" "$OUT" "$APP" "$@" 2>> "$OUT/drive.log" || fail "sources-drive.ts の $2 が止まった（$OUT/drive.log）"; }

export OBSERVATION_CONFIG="$OUT/observation.config.json"
drive - config > "$OBSERVATION_CONFIG"
(cd "$APP" && bun install --frozen-lockfile) > "$OUT/install.log" 2>&1 || fail "bun install が落ちた（$OUT/install.log）"
(cd "$APP" && bunx void db migrate) > "$OUT/migrate.txt" 2>&1 || fail "void db migrate が落ちた（$OUT/migrate.txt）"

# 偽物は版の test/sources/ の偽物を読むので、bun install の後に立てる
: > "$OUT/fake.jsonl"
launch fake "$OUT/fake.log" "$WORK" 5520 5579 bun "$HERE/fake-sources.ts" {port} "$OUT/fake.jsonl" "$APP" || fail "5520-5579 に空きが無い"
await_server fake "/__ping" 20 || fail "偽のサービスを立てられない（$OUT/fake.log）"
export FAKE_ORIGIN="http://127.0.0.1:$fake_PORT"

write_env() {
  drive - env "$1" > "$APP/.env"
  grep -qx "DEV_SOURCE_ORIGIN=$FAKE_ORIGIN" "$APP/.env" || fail ".env の DEV_SOURCE_ORIGIN が偽物を指していない"
  grep -qx "DEV_NO_AUTH=1" "$APP/.env" || fail ".env に DEV_NO_AUTH=1 が無い"
}
start_dev() {
  grep -qx "DEV_SOURCE_ORIGIN=$FAKE_ORIGIN" "$APP/.env" || fail "DEV_SOURCE_ORIGIN の無い .env で開発サーバーを立てようとした"
  only_listener "$fake_PID" "$fake_PORT" || fail "偽のサービスが port $fake_PORT で動いていない"
  launch dev "$OUT/dev.log" "$APP" 5520 5579 bunx vite --port {port} --strictPort || fail "5520-5579 に空きが無い"
  # DEV_NO_AUTH=1 で Access を飛ばせたときだけ一覧が 200 になるので、.env を読んだことも分かる
  await_server dev "/?state=all" 90 || fail "開発サーバーを立てられない（$OUT/dev.log）"
}
restart_dev() {
  stop_pid "$dev_PID" "$KIDS_UNDER"
  write_env "$1"
  start_dev
}
DEV() { drive "http://127.0.0.1:$dev_PORT" "$@"; }

write_env start
start_dev
DEV setup
for s in $SCENES; do
  [ "$s" = auth ] && continue
  if wanted "$s"; then DEV "$s"; fi
done
if wanted auth; then
  DEV auth:a
  restart_dev a
  DEV auth:b
  restart_dev b
  DEV auth:c
fi
DEV state
stop_all
drive - finish

bun "$HERE/sources-check.ts" "$OUT/facts.json" setup $WANTED | tee "$OUT/check.txt" || fail "判定が外れた（$OUT/check.txt）: $(grep '^FAIL' "$OUT/check.txt" | head -3 | cut -c1-160 | tr '\n' ' ')"
bun "$HERE/sources-check.ts" --self-test "$OUT/facts.json" setup $WANTED > "$OUT/self-test.txt" || fail "証拠を変えても外れない判定がある（$OUT/self-test.txt）"
echo "PASS sources-local（判定 $(grep -c '^PASS' "$OUT/check.txt") 件、場面 $(echo $WANTED | wc -w | tr -d ' ') 個${ONLY:+だけ: $ONLY}、偽物が受けた要求 $(wc -l < "$OUT/fake.jsonl" | tr -d ' ') 件、${SECONDS}秒）" | tee "$OUT/result.txt"
