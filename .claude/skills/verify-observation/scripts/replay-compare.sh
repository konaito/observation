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
OUT="$MAIN/artifacts/verify-observation/$(date -u +%Y%m%dT%H%M%SZ)-replay-compare"
mkdir -p "$OUT"
WORK="$(mktemp -d -t observation-replay)"
MAIN_PID="$(exec sh -c 'echo $PPID')"
PIDS=""
TAKEN=""
fail() { echo "FAIL: $*" | tee "$OUT/result.txt"; exit 1; }

stop_pid() {
  local pid=$1 kids k
  kill -0 "$pid" 2>/dev/null || return 0
  kids="$(pgrep -P "$pid" || true)"
  kill "$pid" 2>/dev/null || true
  for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null
  for k in $kids; do
    ps -o command= -p "$k" 2>/dev/null | grep -qF "$WORK" && kill "$k" 2>/dev/null
  done
  return 0
}
cleanup() {
  [ "$(exec sh -c 'echo $PPID')" = "$MAIN_PID" ] || return 0
  for pid in $PIDS; do stop_pid "$pid"; done
  rm -rf "$WORK"
  echo "証拠: $OUT"
}
trap cleanup EXIT

listening() { lsof -nP -a -p "$1" -iTCP:"$2" -sTCP:LISTEN >/dev/null 2>&1; }
pick_port() {
  local p
  for p in $(seq 5400 5459); do
    case " $TAKEN " in *" $p "*) continue ;; esac
    lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1 && continue
    TAKEN="$TAKEN $p"
    PORT=$p
    return 0
  done
  return 1
}

export_version() {
  local label=$1 arg=$2 dir="$WORK/$1" top rev
  mkdir -p "$dir"
  if [ -d "$arg" ]; then
    top="$(git -C "$arg" rev-parse --show-toplevel 2>/dev/null)" || fail "$label: $arg は git の作業ツリーでない"
    (cd "$top" && git ls-files -z --cached --others --exclude-standard | while IFS= read -r -d '' f; do
      if [ -e "$f" ] || [ -L "$f" ]; then printf '%s\0' "$f"; fi
    done | tar --null -T - -cf -) | tar -xf - -C "$dir"
    {
      echo "$label: 作業ツリー（HEAD $(git -C "$top" log -1 --format='%h %s')、まだコミットしていない変更 $(git -C "$top" status --porcelain | wc -l | tr -d ' ') 件）"
      git -C "$top" status --porcelain | sed 's/^/  /'
    } >> "$OUT/versions.txt"
  else
    rev="$(git -C "$REPO" rev-parse --verify --quiet "$arg^{commit}")" || fail "$label: $arg はコミットでもディレクトリでもない"
    git -C "$REPO" archive "$rev" | tar -xf - -C "$dir"
    echo "$label: コミット $(git -C "$REPO" log -1 --format='%h %s' "$rev")" >> "$OUT/versions.txt"
  fi
}

start_fake() {
  local label=$1 pid
  for _ in 1 2 3 4 5; do
    pick_port || fail "5400-5459 に空きが無い"
    : > "$OUT/$label-fake-yonabe.jsonl"
    bun "$HERE/fake-yonabe.ts" "$PORT" "$OUT/$label-fake-yonabe.jsonl" > "$OUT/$label-fake-yonabe.log" 2>&1 &
    pid=$!
    disown "$pid"
    PIDS="$PIDS $pid"
    for _ in $(seq 1 40); do
      kill -0 "$pid" 2>/dev/null || break
      if listening "$pid" "$PORT"; then
        eval "FAKE_$label=$PORT"
        return 0
      fi
      sleep 0.25
    done
    stop_pid "$pid"
  done
  fail "偽の Yonabe（${label}）を立てられない（${OUT}/${label}-fake-yonabe.log）"
}

launch_dev() {
  local label=$1
  pick_port || fail "5400-5459 に空きが無い"
  (cd "$WORK/$label" && exec bunx vite --port "$PORT" --strictPort) > "$OUT/$label-dev.log" 2>&1 &
  PIDS="$PIDS $!"
  disown "$!"
  eval "DEV_PID_$label=$! DEV_PORT_$label=$PORT"
}
ready_dev() {
  local label=$1 pid port
  eval "pid=\$DEV_PID_$label port=\$DEV_PORT_$label"
  for _ in $(seq 1 90); do
    kill -0 "$pid" 2>/dev/null || return 1
    if listening "$pid" "$port" && [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/?state=all")" = 200 ]; then return 0; fi
    sleep 1
  done
  return 1
}

: > "$OUT/versions.txt"
export_version old "$OLD_ARG"
export_version new "$NEW_ARG"
cat "$OUT/versions.txt"

export OBSERVATION_CONFIG="$OUT/observation.config.json"
bun -e "console.log(JSON.stringify((await import('$HERE/replay-seq.ts')).CONFIG, null, 2))" > "$OBSERVATION_CONFIG"
SECRET="$(bun -e "console.log((await import('$HERE/replay-seq.ts')).SECRET)")"
for label in old new; do
  start_fake "$label"
  eval "fport=\$FAKE_$label"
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
  (cd "$WORK/$label" && bun install --frozen-lockfile > "$OUT/$label-install.log" 2>&1 && bunx void db migrate > "$OUT/$label-migrate.txt" 2>&1) &
  eval "SETUP_$label=$!"
done
wait "$SETUP_old" || fail "元の版の bun install か void db migrate が落ちた（$OUT/old-install.log、$OUT/old-migrate.txt）"
wait "$SETUP_new" || fail "新しい版の bun install か void db migrate が落ちた（$OUT/new-install.log、$OUT/new-migrate.txt）"

launch_dev old
launch_dev new
for label in old new; do
  tries=1
  until ready_dev "$label"; do
    eval "stop_pid \$DEV_PID_$label"
    [ "$tries" -ge 3 ] && fail "開発サーバー（${label}）を立てられない（${OUT}/${label}-dev.log）"
    tries=$((tries + 1))
    launch_dev "$label"
  done
done
OLD_BASE="http://127.0.0.1:$DEV_PORT_old"
NEW_BASE="http://127.0.0.1:$DEV_PORT_new"

START_MS="$(bun -e 'console.log(Date.now())')"
set +e
bun "$HERE/replay-drive.ts" "$OLD_BASE" "$NEW_BASE" "$WORK/old" "$WORK/new" "$OUT" "$START_MS" 2>&1 | tee "$OUT/drive.txt"
drive=${PIPESTATUS[0]}
set -e
[ "$drive" = 3 ] && { echo "STOP: 送っている間に JST の日付が変わった。統計の窓が変わるので比べない。走らせ直す" | tee "$OUT/result.txt"; exit 3; }
[ "$drive" = 1 ] && fail "元の版の応答が列の狙いと違う（$OUT/expect.txt）"
[ "$drive" = 0 ] || fail "webhook か GET を送れなかった（$OUT/drive.txt）"

for pid in $PIDS; do stop_pid "$pid"; done
PIDS=""
bun "$HERE/replay-collect.ts" "$WORK/old" "$OUT/old-fake-yonabe.jsonl" "$OUT/old" "$START_MS" "$OUT/d1-old.sqlite" --expect || fail "元の版の D1 を読めないか、列の狙いと違う"
bun "$HERE/replay-collect.ts" "$WORK/new" "$OUT/new-fake-yonabe.jsonl" "$OUT/new" "$START_MS" "$OUT/d1-new.sqlite" || fail "新しい版の D1 を読めない"

SUMMARY="$(grep -E '^webhook ' "$OUT/drive.txt" | tail -1)"
if bun "$HERE/replay-diff.ts" "$OUT/old" "$OUT/new" > "$OUT/diff.txt"; then
  cat "$OUT/diff.txt"
  echo "PASS replay-compare（${SUMMARY}、D1 の既存の6表、${SECONDS}秒）" | tee "$OUT/result.txt"
else
  cat "$OUT/diff.txt"
  fail "元の版と新しい版の結果が違う（$OUT/diff.txt）"
fi
