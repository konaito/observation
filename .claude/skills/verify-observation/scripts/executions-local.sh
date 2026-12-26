#!/usr/bin/env bash
# 実行の状態、人の答え、action ラベルの移し方の手元の検証（docs/design/phase-3-executions.md の14章の受け入れ条件）。
# 版を一時ディレクトリに出し、空の D1、偽の action、偽の Cloudflare Access、偽の宛先、開発サーバーを立て、webhook と API と tick で動かす。
# 流すのは executions-drive.ts、判定は executions-check.ts。Hook の定義は README.ja.md の例をそのまま使う。
set -euo pipefail
SCENES="result chain question review recheck race access limits runfail"
MOVE="move"
usage() {
  echo "usage: executions-local.sh [--only <場面>[,<場面>…]] [--label <名前>] [版]"
  echo "  --label は、設定の action.label と、送るラベルと、Hook の条件の値をその名前にする。既定は action"
  echo "  版はコミット（ref）か、git の作業ツリーのディレクトリ。既定はこの台本のある作業ツリーで、まだコミットしていない変更も写す"
  echo "  場面: $SCENES $MOVE"
}
ONLY=""
LABEL=""
VERSION=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help) usage; exit 0 ;;
    --only) [ $# -ge 2 ] || { usage >&2; exit 2; }; ONLY="$2"; shift 2 ;;
    --label) [ $# -ge 2 ] && [ -n "$2" ] || { usage >&2; exit 2; }; LABEL="$2"; shift 2 ;;
    -*) usage >&2; exit 2 ;;
    *) [ -z "$VERSION" ] || { usage >&2; exit 2; }; VERSION="$1"; shift ;;
  esac
done
WANTED="${ONLY//,/ }"
for s in $WANTED; do
  case " $SCENES $MOVE " in *" $s "*) ;; *) echo "場面 $s は無い" >&2; usage >&2; exit 2 ;; esac
done
[ -n "$WANTED" ] || WANTED="$SCENES $MOVE"
wanted() { case " $WANTED " in *" $1 "*) return 0 ;; esac; return 1; }

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
MAIN="$(dirname "$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)")"
fail() { echo "FAIL: $*" | tee "$OUT/result.txt"; exit 1; }
. "$HERE/lib.sh"
OUT="$(evidence_dir executions-local)"
WORK="$(mktemp -d -t observation-executions)"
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
python3 - "$OBSERVATION_CONFIG" "$LABEL" <<'PY'
import json, sys
path, label = sys.argv[1:3]
section = {"url": "https://action.example.com", "senders": ["example", "another"]}
if label:
    section["label"] = label
json.dump({"name": "observation", "allowedAccounts": ["example"], "action": section}, open(path, "w"), ensure_ascii=False)
PY
export DRIVE_LABEL="${LABEL:-action}"
mkdir "$OUT/served"
: > "$OUT/dest.jsonl"
: > "$OUT/action.jsonl"
FAKES="5520 5579"
launch action "$OUT/action.log" "$WORK" $FAKES bun "$HERE/fake-action.ts" {port} "$OUT/action.jsonl" || fail "5520-5579 に空きが無い"
await_server action "" 10 || fail "偽の action を立てられない（$OUT/action.log）"
launch dest "$OUT/dest.log" "$WORK" $FAKES bun "$HERE/fake-target.ts" {port} "$OUT/dest.jsonl" "$OUT/served" || fail "5520-5579 に空きが無い"
await_server dest "" 10 || fail "偽の宛先を立てられない（$OUT/dest.log）"
launch access "$OUT/access.log" "$WORK" $FAKES bun "$HERE/fake-access.ts" {port} "$(printf 'a%.0s' $(seq 64))" || fail "5520-5579 に空きが無い"
await_server access "" 10 || fail "偽の Cloudflare Access を立てられない（$OUT/access.log）"
export ACTION_AT="http://127.0.0.1:$action_PORT" DEST_AT="http://127.0.0.1:$dest_PORT" ACCESS_AT="http://127.0.0.1:$access_PORT"

(cd "$APP" && bun install --frozen-lockfile) > "$OUT/install.log" 2>&1 || fail "bun install が落ちた（$OUT/install.log）"
bun "$HERE/readme-check.ts" "$APP" > "$OUT/readme.txt" 2>&1 || fail "README の JSON の例が検査を通らない（$OUT/readme.txt）: $(tail -1 "$OUT/readme.txt")"
write_env() { bun "$HERE/executions-drive.ts" "$OUT" "$APP" - env "$1" > "$APP/.env"; }
write_env none
(cd "$APP" && bunx void db migrate) > "$OUT/migrate.txt" 2>&1 || fail "void db migrate が落ちた（$OUT/migrate.txt）"

start_dev() {
  launch dev "$OUT/dev.log" "$APP" $FAKES bunx vite --port {port} --strictPort || fail "5520-5579 に空きが無い"
  await_server dev "/?state=all" 90 || fail "開発サーバーを立てられない（$OUT/dev.log）"
}
drive() { bun "$HERE/executions-drive.ts" "$OUT" "$APP" "http://127.0.0.1:$dev_PORT" "$@"; }
# 設定を変えて出し直す代わりに、.env を書き換えて立て直す
redeploy() {
  [ -z "${dev_PID:-}" ] || stop_pid "$dev_PID" "$KIDS_UNDER"
  write_env "$1"
  start_dev
}

if [ "$WANTED" != "$MOVE" ]; then
  start_dev
  for s in $SCENES; do
    if wanted "$s"; then drive "$s"; fi
  done
fi
if wanted "$MOVE"; then
  redeploy now
  drive "$MOVE:now"
  drive "$MOVE:both"
  # いまの経路が action の応答を待つ間に Worker が落ち、そのまま Hook だけの設定で立ち上がる
  crash_pid "$dev_PID" || fail "開発サーバーを SIGKILL で止められない"
  redeploy hook
  drive "$MOVE:hook"
  drive "$MOVE:screen"
  redeploy now
  drive "$MOVE:back"
  redeploy hook
  drive "$MOVE:again"
  redeploy now
  drive "$MOVE:end"
fi
stop_all
bun "$HERE/executions-drive.ts" "$OUT" "$APP" - finish

bun "$HERE/executions-check.ts" "$OUT/facts.json" $WANTED | tee "$OUT/check.txt" || fail "判定が外れた（$OUT/check.txt）: $(grep '^FAIL' "$OUT/check.txt" | head -3 | cut -c1-160 | tr '\n' ' ')"
bun "$HERE/executions-check.ts" --self-test "$OUT/facts.json" $WANTED > "$OUT/self-test.txt" || fail "証拠を変えても外れない判定がある（$OUT/self-test.txt）"
echo "PASS executions-local（判定 $(grep -c '^PASS' "$OUT/check.txt") 件、場面 $(echo $WANTED | wc -w | tr -d ' ') 個${ONLY:+だけ: $ONLY}${LABEL:+、ラベル $LABEL}、${SECONDS}秒）" | tee "$OUT/result.txt"
