#!/usr/bin/env bash
# yonabe ラベルの手元の検証。偽の Yonabe（fake-yonabe.ts）を立て、開発サーバーの YONABE_URL をそこへ向けて、
# 条件（他人のラベル、別のラベル、閉じた issue、許可していないアカウント、再送、付け直し）と応答（401、409、422、429、5xx、時間切れ）ごとに
# 署名つきの issues.labeled を送る。偽の Yonabe が受けた回数、D1 の yonabe_requests の行、/item の [data-testid=yonabe] の行で判定する。
# 使い方: .claude/skills/verify-observation/scripts/yonabe-local.sh
set -euo pipefail
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
MAIN="$(dirname "$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)")"
OUT="$MAIN/artifacts/verify-observation/$(date -u +%Y%m%dT%H%M%SZ)-yonabe-local"
mkdir -p "$OUT"
cd "$REPO"
# 自分の observation.config.json があってもなくても同じ値で確かめるため、例の設定ファイルを使わせる
export OBSERVATION_CONFIG="$REPO/observation.config.example.json"
HERE="$REPO/.claude/skills/verify-observation/scripts"
fail() { echo "FAIL: $*" | tee "$OUT/result.txt"; exit 1; }

# .env は検証用に作り、終わりに消す。.env が既にあれば上書きしない
[ -f .env ] && fail ".env がある。YONABE_URL を偽の Yonabe に向けられないので、退けてから走らせる"
free_port() { for p in $(seq "$1" "$2"); do lsof -i ":$p" >/dev/null 2>&1 || { echo "$p"; return; }; done; }
PORT="$(free_port 5320 5340)"; [ -n "$PORT" ] || fail "5320-5340 に空きが無い"
FPORT="$(free_port 5341 5360)"; [ -n "$FPORT" ] || fail "5341-5360 に空きが無い"
BASE="http://127.0.0.1:$PORT"
SECRET="local-test-secret"
cat > .env <<EOF
DEV_NO_AUTH=1
GITHUB_WEBHOOK_SECRET=$SECRET
YONABE_URL=http://127.0.0.1:$FPORT
YONABE_ACCESS_CLIENT_ID=fake-client.access
YONABE_ACCESS_CLIENT_SECRET=fake-secret
YONABE_API_TOKEN=yon_fake
EOF

DEV_PID=""; FAKE_PID=""
cleanup() {
  [ -n "$DEV_PID" ] && kill "$DEV_PID" 2>/dev/null || true
  [ -n "$FAKE_PID" ] && kill "$FAKE_PID" 2>/dev/null || true
  rm -f "$REPO/.env"
  echo "証拠: $OUT"
}
trap cleanup EXIT

LOG="$OUT/fake-yonabe.jsonl"; : > "$LOG"
bun "$HERE/fake-yonabe.ts" "$FPORT" "$LOG" > "$OUT/fake.log" 2>&1 &
FAKE_PID=$!
bun install --frozen-lockfile >/dev/null
bunx void db migrate > "$OUT/migrate.txt" 2>&1
bunx vite --port "$PORT" --strictPort > "$OUT/dev.log" 2>&1 &
DEV_PID=$!
for _ in $(seq 1 60); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/?state=all"); [ "$code" = 200 ] || fail "doctor $code"

RUN="y$(date +%s)"
NUM=$(( $(date +%s) % 100000 + 1 ))
# 1件の issues.labeled を作って送り、応答と送るのにかかった秒を出す
# send <名前> <owner/repo> <sender> <label> <state> <delivery>
send() {
  local name=$1 repo=$2 sender=$3 label=$4 state=$5 delivery=$6 file="$OUT/payload-$1.json"
  python3 - "$file" "$repo" "$sender" "$label" "$state" "$NUM" <<'PY'
import json, sys, datetime
path, repo, sender, label, state, num = sys.argv[1:7]
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
owner = repo.split("/")[0]
json.dump({"action": "labeled", "installation": {"id": 1}, "label": {"name": label},
  "repository": {"full_name": repo, "owner": {"login": owner}}, "sender": {"login": sender},
  "issue": {"number": int(num), "title": f"yonabe {repo}", "state": state, "updated_at": now,
            "html_url": f"https://github.com/{repo}/issues/{num}", "user": {"login": "example"},
            "labels": [{"name": label}, {"name": "yonabe"}], "assignees": [], "body": "b"}}, open(path, "w"))
PY
  local t0 t1 res
  t0=$(python3 -c 'import time;print(time.time())')
  res=$(WEBHOOK_SECRET="$SECRET" bun scripts/send-webhook.ts "$BASE/webhook/github" issues "$file" "$delivery")
  t1=$(python3 -c 'import time;print(time.time())')
  printf '## %s %s %s\n%s\nelapsed=%.2f\n' "$name" "$repo" "$delivery" "$res" "$(python3 -c "print($t1-$t0)")" >> "$OUT/webhook.txt"
}
R() { echo "example/yb-$RUN-$1"; }
: > "$OUT/webhook.txt"
send accept    "$(R accept)"   example yonabe open   "$RUN-accept"
send resend    "$(R accept)"   example yonabe open   "$RUN-accept"
send other-sender "$(R sender)" someone yonabe open  "$RUN-sender"
send other-label  "$(R label)"  example bug    open  "$RUN-label"
send closed    "$(R closed)"   example yonabe closed "$RUN-closed"
send foreign   "stranger/yb-$RUN-foreign" example yonabe open "$RUN-foreign"
for m in s401 s409 s422 s429 s500 s503 hang flaky done; do send "$m" "$(R $m)" example yonabe open "$RUN-$m"; done
send relabel-1 "$(R relabel)"  example yonabe open   "$RUN-relabel-1"
send relabel-2 "$(R relabel)"  example yonabe open   "$RUN-relabel-2"
cat "$OUT/webhook.txt"

# 応答はどれも呼び出しを待たずにすぐ返る（hang は偽の Yonabe が9秒×3回待たせる）
python3 - "$OUT/webhook.txt" <<'PY' || fail "webhook の応答が 2 秒を超えた"
import re, sys
xs = [float(x) for x in re.findall(r"elapsed=([\d.]+)", open(sys.argv[1]).read())]
print("max elapsed", max(xs)); sys.exit(0 if max(xs) < 2 else 1)
PY
grep -A1 '## resend ' "$OUT/webhook.txt" | grep -q 'duplicate delivery' || fail "再送が duplicate にならない"
grep -A1 '## foreign ' "$OUT/webhook.txt" | grep -q 'account not allowed' || fail "許可していないアカウントが積まれた"

# void db execute --json は [{"results":[行…]}] を返す
ROWS='import json,sys;d=json.load(sys.stdin);rows=d[0]["results"] if isinstance(d,list) and d and isinstance(d[0],dict) and "results" in d[0] else d
'
# 3回やり直す分（hang は 7 秒の時間切れ×3 と待ち 4 秒）が終わるまで待つ
for _ in $(seq 1 40); do
  n=$(bunx void db execute --json "SELECT count(*) AS n FROM yonabe_requests WHERE delivery_id LIKE '$RUN-%' AND outcome = 'pending'" 2>/dev/null | python3 -c "$ROWS"'print(rows[0]["n"])' 2>/dev/null || echo "?")
  [ "$n" = 0 ] && break; sleep 1
done
bunx void db execute --json "SELECT delivery_id, repo, number, target_repo, sender, outcome, http_status, attempts, run_id, run_state, branch, pr_number, pr_url, reason FROM yonabe_requests WHERE delivery_id LIKE '$RUN-%' ORDER BY delivery_id" > "$OUT/d1-yonabe.json" 2>&1

# PR の webhook（head.ref が run のブランチ）で、run の行に PR が結ばれる
BRANCH=$(python3 -c "$ROWS"'print(next(r["branch"] for r in rows if r["delivery_id"] == sys.argv[1]))' "$RUN-accept" < "$OUT/d1-yonabe.json")
[ -n "$BRANCH" ] || fail "accept の run のブランチが D1 に無い"
python3 - "$OUT/payload-pr.json" "$(R accept)" "$BRANCH" "$NUM" <<'PY'
import json, sys, datetime
path, repo, branch, num = sys.argv[1:5]
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
json.dump({"action": "opened", "installation": {"id": 1}, "repository": {"full_name": repo, "owner": {"login": "example"}},
  "sender": {"login": "example"}, "pull_request": {"number": 501, "title": "fix", "state": "open", "updated_at": now, "created_at": now,
  "html_url": f"https://github.com/{repo}/pull/501", "user": {"login": "example"}, "head": {"ref": branch},
  "body": f"Closes #{num}", "labels": [], "assignees": [], "merged_at": None}}, open(path, "w"))
PY
WEBHOOK_SECRET="$SECRET" bun scripts/send-webhook.ts "$BASE/webhook/github" pull_request "$OUT/payload-pr.json" "$RUN-pr" > "$OUT/webhook-pr.txt"

# 画面（/item）。done の run は開いたときに読み直して PR が出る
for m in accept sender label closed s401 s409 s422 s429 s500 s503 hang flaky done relabel; do
  curl -s "$BASE/item?repo=$(R $m)&number=$NUM" > "$OUT/item-$m.html"
done
bunx void db execute --json "SELECT delivery_id, outcome, http_status, run_id, run_state, pr_number, pr_url FROM yonabe_requests WHERE delivery_id LIKE '$RUN-%' ORDER BY delivery_id" > "$OUT/d1-yonabe-after.json" 2>&1

if ! bun "$HERE/yonabe-check.ts" "$RUN" "$OUT" "$LOG" | tee "$OUT/check.txt"; then fail "yonabe-check が落ちた（$OUT/check.txt）"; fi
echo "PASS yonabe-local $RUN" | tee "$OUT/result.txt"
