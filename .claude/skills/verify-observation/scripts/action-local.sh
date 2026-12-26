#!/usr/bin/env bash
# action に PR を頼むラベルの手元の検証。偽の action（fake-action.ts）を立て、開発サーバーの ACTION_URL をそこへ向けて、
# 条件（他人のラベル、別のラベル、大文字のラベル、閉じた issue、許可していないアカウント、再送、付け直し）と応答（401、409、422、429、5xx、時間切れ）ごとに
# 署名つきの issues.labeled を送る。偽の action が受けた回数、D1 の action_requests の行、/item の [data-testid=action-requests] の行で判定する。
# --label <名前> を渡すと、設定の action.label をその名前にして同じ場合を送り、action という名前のラベルが何も起こさないことも見る。
# --names で、設定の節、変数と secret、run のブランチの接頭辞を、新旧のどちらの名前にするかを選ぶ。
#   action（既定）: 全部が新しい名前。yonabe: 全部が前の名前。mixed: 節と変数とブランチは新しい名前で、secret だけ前の名前
# 使い方: .claude/skills/verify-observation/scripts/action-local.sh [--label <名前>] [--names action|yonabe|mixed]
set -euo pipefail
LABEL="action"
NAMES="action"
usage() { echo "usage: action-local.sh [--label <名前>] [--names action|yonabe|mixed]" >&2; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --label) [ -n "${2:-}" ] || usage; LABEL="$2"; shift 2 ;;
    --names) case "${2:-}" in action|yonabe|mixed) NAMES="$2" ;; *) usage ;; esac; shift 2 ;;
    *) usage ;;
  esac
done
case "$NAMES" in
  yonabe) SECTION=yonabe; VAR=YONABE; SECRET_VAR=YONABE; BRANCH_PREFIX=yonabe ;;
  action) SECTION=action; VAR=ACTION; SECRET_VAR=ACTION; BRANCH_PREFIX=action ;;
  mixed) SECTION=action; VAR=ACTION; SECRET_VAR=YONABE; BRANCH_PREFIX=action ;;
esac
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
MAIN="$(dirname "$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)")"
fail() { echo "FAIL: $*" | tee "$OUT/result.txt"; exit 1; }
. "$HERE/lib.sh"
OUT="$(evidence_dir action-local)"
cd "$REPO"
# 自分の observation.config.json があってもなくても同じ値で確かめるため、例の設定ファイルを使わせる。--label のときは、例の action.label だけを変えた写しを使わせる
export OBSERVATION_CONFIG="$REPO/observation.config.example.json"
if [ "$LABEL" != action ] || [ "$SECTION" != action ]; then
  export OBSERVATION_CONFIG="$OUT/observation.config.json"
  python3 - "$REPO/observation.config.example.json" "$OBSERVATION_CONFIG" "$LABEL" "$SECTION" <<'PY'
import json, sys
src, dst, label, section = sys.argv[1:5]
config = json.load(open(src))
config["action"]["label"] = label
if section != "action":
    config = {section if key == "action" else key: value for key, value in config.items()}
json.dump(config, open(dst, "w"), ensure_ascii=False, indent=2)
PY
fi
echo "$LABEL" > "$OUT/label.txt"
echo "$NAMES 節=$SECTION 変数=${VAR}_ secret=${SECRET_VAR}_ ブランチ=$BRANCH_PREFIX/" > "$OUT/names.txt"
KIDS_UNDER="$REPO"
CREATED_ENV=0
cleanup() {
  in_main_shell || return 0
  stop_all
  [ "$CREATED_ENV" = 1 ] && rm -f "$REPO/.env"
  unlock_worktree
  echo "証拠: $OUT"
}
trap cleanup EXIT
lock_worktree

# .env は検証用に作り、終わりに消す。.env が既にあれば上書きしない
[ -f .env ] && fail ".env がある。ACTION_URL を偽の action に向けられないので、退けてから走らせる"
LOG="$OUT/fake-action.jsonl"; : > "$LOG"
launch fake "$OUT/fake.log" "$REPO" 5341 5360 bun "$HERE/fake-action.ts" {port} "$LOG" "$BRANCH_PREFIX" || fail "5341-5360 に空きが無い"
await_server fake "" 10 || fail "偽の action を立てられない（$OUT/fake.log）"
SECRET="local-test-secret"
CREATED_ENV=1
cat > .env <<EOF
DEV_NO_AUTH=1
GITHUB_WEBHOOK_SECRET=$SECRET
${VAR}_URL=http://127.0.0.1:$fake_PORT
${SECRET_VAR}_ACCESS_CLIENT_ID=fake-client.access
${SECRET_VAR}_ACCESS_CLIENT_SECRET=fake-secret
${SECRET_VAR}_API_TOKEN=yon_fake
EOF

bun install --frozen-lockfile >/dev/null
bunx void db migrate > "$OUT/migrate.txt" 2>&1
launch dev "$OUT/dev.log" "$REPO" 5320 5340 bunx vite --port {port} --strictPort || fail "5320-5340 に空きが無い"
await_server dev "/?state=all" 60 || fail "開発サーバーを立てられない（$OUT/dev.log）"
BASE="http://127.0.0.1:$dev_PORT"

RUN="$(run_id y)"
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
  "issue": {"number": int(num), "title": f"action {repo}", "state": state, "updated_at": now,
            "html_url": f"https://github.com/{repo}/issues/{num}", "user": {"login": "example"},
            "labels": [{"name": label}, {"name": "action"}], "assignees": [], "body": "b"}}, open(path, "w"))
PY
  local t0 t1 res
  t0=$(python3 -c 'import time;print(time.time())')
  res=$(WEBHOOK_SECRET="$SECRET" bun scripts/send-webhook.ts "$BASE/webhook/github" issues "$file" "$delivery")
  t1=$(python3 -c 'import time;print(time.time())')
  printf '## %s %s %s\n%s\nelapsed=%.2f\n' "$name" "$repo" "$delivery" "$res" "$(python3 -c "print($t1-$t0)")" >> "$OUT/webhook.txt"
}
R() { echo "example/yb-$RUN-$1"; }
: > "$OUT/webhook.txt"
send accept    "$(R accept)"   example "$LABEL" open   "$RUN-accept"
send resend    "$(R accept)"   example "$LABEL" open   "$RUN-accept"
send other-sender "$(R sender)" someone "$LABEL" open  "$RUN-sender"
send other-label  "$(R label)"  example bug    open  "$RUN-label"
send upper     "$(R upper)"    example "$(printf %s "$LABEL" | tr '[:lower:]' '[:upper:]')" open "$RUN-upper"
[ "$LABEL" = action ] || send default "$(R default)" example action open "$RUN-default"
send closed    "$(R closed)"   example "$LABEL" closed "$RUN-closed"
send foreign   "stranger/yb-$RUN-foreign" example "$LABEL" open "$RUN-foreign"
for m in s401 s409 s422 s429 s500 s503 hang flaky done; do send "$m" "$(R $m)" example "$LABEL" open "$RUN-$m"; done
send relabel-1 "$(R relabel)"  example "$LABEL" open   "$RUN-relabel-1"
send relabel-2 "$(R relabel)"  example "$LABEL" open   "$RUN-relabel-2"
cat "$OUT/webhook.txt"

# 応答はどれも呼び出しを待たずにすぐ返る（hang は偽の action が9秒×3回待たせる）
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
  n=$(bunx void db execute --json "SELECT count(*) AS n FROM action_requests WHERE delivery_id LIKE '$RUN-%' AND outcome = 'pending'" 2>/dev/null | python3 -c "$ROWS"'print(rows[0]["n"])' 2>/dev/null || echo "?")
  [ "$n" = 0 ] && break; sleep 1
done
bunx void db execute --json "SELECT delivery_id, repo, number, target_repo, sender, outcome, http_status, attempts, run_id, run_state, branch, pr_number, pr_url, reason FROM action_requests WHERE delivery_id LIKE '$RUN-%' ORDER BY delivery_id" > "$OUT/d1-action.json" 2>&1

# PR の webhook（head.ref が run のブランチ）で、run の行に PR が結ばれる
BRANCH=$(python3 -c "$ROWS"'print(next((r["branch"] or "" for r in rows if r["delivery_id"] == sys.argv[1]), ""))' "$RUN-accept" < "$OUT/d1-action.json")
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
for m in accept sender label upper default closed s401 s409 s422 s429 s500 s503 hang flaky done relabel; do
  curl -s "$BASE/item?repo=$(R $m)&number=$NUM" > "$OUT/item-$m.html"
done
bunx void db execute --json "SELECT delivery_id, outcome, http_status, run_id, run_state, pr_number, pr_url FROM action_requests WHERE delivery_id LIKE '$RUN-%' ORDER BY delivery_id" > "$OUT/d1-action-after.json" 2>&1

if ! bun "$HERE/action-check.ts" "$RUN" "$OUT" "$LOG" "$LABEL" "$BRANCH_PREFIX" | tee "$OUT/check.txt"; then fail "action-check が落ちた（$OUT/check.txt）"; fi
echo "PASS action-local ${RUN}（ラベル ${LABEL}、名前 ${NAMES}）" | tee "$OUT/result.txt"
