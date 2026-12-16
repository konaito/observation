#!/usr/bin/env bash
# verify-observation の手元の検証。開発サーバーを空いたポートで立て、署名つき webhook を送り、
# 行が積まれたこと（D1）と画面（HTML とスクショ）を artifacts/ に残して、立てたものだけ止める。
# 使い方: .claude/skills/verify-observation/scripts/local.sh
set -euo pipefail
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
# 証拠は本体の checkout の artifacts/（worktree から走らせても本体に残す）
MAIN="$(dirname "$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)")"
OUT="$MAIN/artifacts/verify-observation/$(date -u +%Y%m%dT%H%M%SZ)-local"
mkdir -p "$OUT"
cd "$REPO"
# 自分の observation.config.json があってもなくても同じ値で確かめるため、例の設定ファイルを使わせる
export OBSERVATION_CONFIG="$REPO/observation.config.example.json"

# 手元の Access 飛ばしと webhook secret は .env から読む。無ければ検証用に作り、終わりに消す
CREATED_ENV=0
if [ ! -f .env ]; then
  printf 'DEV_NO_AUTH=1\nGITHUB_WEBHOOK_SECRET=local-test-secret\n' > .env
  CREATED_ENV=1
fi
grep -q '^DEV_NO_AUTH=1$' .env || { echo "FAIL: .env に DEV_NO_AUTH=1 が無い" | tee "$OUT/result.txt"; exit 1; }
SECRET="$(sed -n 's/^GITHUB_WEBHOOK_SECRET=//p' .env)"
[ -n "$SECRET" ] || { echo "FAIL: .env に GITHUB_WEBHOOK_SECRET が無い" | tee "$OUT/result.txt"; exit 1; }

PORT=""
for p in $(seq 5320 5340); do lsof -i ":$p" >/dev/null 2>&1 || { PORT=$p; break; }; done
[ -n "$PORT" ] || { echo "FAIL: 5320-5340 に空きが無い"; exit 1; }
BASE="http://127.0.0.1:$PORT"
SESSION="verify-observation-local-$$"

DEV_PID=""
cleanup() {
  [ -n "$DEV_PID" ] && kill "$DEV_PID" 2>/dev/null || true
  agent-browser --session "$SESSION" close >/dev/null 2>&1 || true
  [ "$CREATED_ENV" = 1 ] && rm -f .env
  echo "証拠: $OUT"
}
trap cleanup EXIT

bun install --frozen-lockfile >/dev/null
bunx void db migrate > "$OUT/migrate.txt" 2>&1
bunx vite --port "$PORT" --strictPort > "$OUT/dev.log" 2>&1 &
DEV_PID=$!
for _ in $(seq 1 60); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
# doctor: 一覧が 200 で、見出しが出ること
code=$(curl -s -o "$OUT/index-before.html" -w '%{http_code}' "$BASE/?state=all")
[ "$code" = 200 ] && grep -q '<h1><a href="/">observation</a></h1>' "$OUT/index-before.html" || { echo "FAIL: doctor $code" | tee "$OUT/result.txt"; exit 1; }

RUN="local-$(date +%s)-$$"
NUM=$(( $(date +%s) % 100000 + 1 ))
FIX="$OUT/issue.json"
python3 - "$FIX" "$NUM" "$RUN" <<'PY'
import json, sys, datetime
path, num, run = sys.argv[1], int(sys.argv[2]), sys.argv[3]
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
json.dump({"action": "opened", "installation": {"id": 1},
  "repository": {"full_name": "example/obs-local", "owner": {"login": "example"}},
  "sender": {"login": "example"},
  "issue": {"number": num, "title": f"verify {run} <b>esc</b>", "state": "open", "updated_at": now,
            "html_url": f"https://github.com/example/obs-local/issues/{num}", "user": {"login": "example"}}}, open(path, "w"))
PY
U="$BASE/webhook/github"
{
  echo "## unsigned";  bun scripts/send-webhook.ts "$U" issues "$FIX" --unsigned
  echo "## bad";       WEBHOOK_SECRET="$SECRET" bun scripts/send-webhook.ts "$U" issues "$FIX" --bad-signature
  echo "## signed";    WEBHOOK_SECRET="$SECRET" bun scripts/send-webhook.ts "$U" issues "$FIX" "$RUN"
  echo "## duplicate"; WEBHOOK_SECRET="$SECRET" bun scripts/send-webhook.ts "$U" issues "$FIX" "$RUN"
} > "$OUT/webhook.txt" 2>&1
cat "$OUT/webhook.txt"
grep -A1 '## unsigned' "$OUT/webhook.txt" | grep -q '^401 ' || { echo "FAIL: 署名なしが 401 でない" | tee "$OUT/result.txt"; exit 1; }
grep -A1 '## bad' "$OUT/webhook.txt" | grep -q '^401 ' || { echo "FAIL: 違う署名が 401 でない" | tee "$OUT/result.txt"; exit 1; }
grep -A1 '## signed' "$OUT/webhook.txt" | grep -q '"stored":true' || { echo "FAIL: 署名つきが積まれていない" | tee "$OUT/result.txt"; exit 1; }
grep -A1 '## duplicate' "$OUT/webhook.txt" | grep -q 'duplicate delivery' || { echo "FAIL: 再送を重複として扱っていない" | tee "$OUT/result.txt"; exit 1; }

bunx void db execute --json "SELECT id, delivery_id, event, action, repo, number, state FROM events WHERE delivery_id = '$RUN'" > "$OUT/d1-events.json" 2>&1
grep -q "\"delivery_id\": *\"$RUN\"" "$OUT/d1-events.json" || { echo "FAIL: D1 に行が無い" | tee "$OUT/result.txt"; exit 1; }

curl -s "$BASE/?state=open" > "$OUT/index-after.html"
grep -q "data-key=\"example/obs-local#$NUM\"" "$OUT/index-after.html" || { echo "FAIL: 一覧に出ない" | tee "$OUT/result.txt"; exit 1; }
# style の中身がエスケープされると状態の色の属性セレクタが壊れる
grep -q '.state\[data-state="open"\]' "$OUT/index-after.html" || { echo "FAIL: style がエスケープされている" | tee "$OUT/result.txt"; exit 1; }
grep -q '&lt;b&gt;esc&lt;/b&gt;' "$OUT/index-after.html" || { echo "FAIL: 題がエスケープされていない" | tee "$OUT/result.txt"; exit 1; }
curl -s "$BASE/item?repo=example%2Fobs-local&number=$NUM" > "$OUT/item.html"
grep -q 'data-testid="history"' "$OUT/item.html" && grep -q '>issues.opened<' "$OUT/item.html" || { echo "FAIL: 履歴に出ない" | tee "$OUT/result.txt"; exit 1; }

agent-browser --session "$SESSION" open "$BASE/?state=open" >/dev/null
agent-browser --session "$SESSION" screenshot "$OUT/index.png" >/dev/null
agent-browser --session "$SESSION" open "$BASE/item?repo=example%2Fobs-local&number=$NUM" >/dev/null
agent-browser --session "$SESSION" screenshot "$OUT/item.png" >/dev/null

# links: PR の本文の Closes を links に積み、/api/links で読む。本文の編集で参照が消えたら外れ、遅れて届いた古い opened では戻らない
PR_REPO="example/obs-links"
PRN=$(( NUM + 1 ))
ISSUE=$(( 900000 + NUM % 100000 ))
pr_fixture() {  # $1=action $2=updated_at $3=body（null は JSON の null） $4=出力先
  python3 - "$4" "$PRN" "$1" "$2" "$3" "$PR_REPO" <<'PY2'
import json, sys
path, num, action, upd, body, repo = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6]
json.dump({"action": action, "installation": {"id": 1},
  "repository": {"full_name": repo, "owner": {"login": "example"}}, "sender": {"login": "example"},
  "pull_request": {"number": num, "title": "links verify", "state": "open", "updated_at": upd, "created_at": "2026-12-01T00:00:00Z",
    "closed_at": None, "merged_at": None, "html_url": f"https://github.com/{repo}/pull/{num}", "user": {"login": "example"},
    "body": None if body == "null" else body}}, open(path, "w"))
PY2
}
pr_fixture opened 2026-12-01T00:00:00Z "Closes example/old-name#$ISSUE"$'\r\n\r\n'"前の example/old-name#$(( ISSUE + 1 )) の続き" "$OUT/pr-opened.json"
pr_fixture edited 2026-12-01T00:05:00Z "書き直して参照を消した" "$OUT/pr-edited.json"
api() { curl -s -w '\n%{http_code}\n' "$BASE/api/links?$1"; }
{
  echo "## opened";      WEBHOOK_SECRET="$SECRET" bun scripts/send-webhook.ts "$U" pull_request "$OUT/pr-opened.json" "$RUN-pr-1"
  echo "## api-issue";   api "issue=$ISSUE"
  echo "## api-mention"; api "issue=$(( ISSUE + 1 ))"
  echo "## api-pr";      api "pr=${PR_REPO/\//%2F}%23$PRN"
  echo "## edited";      WEBHOOK_SECRET="$SECRET" bun scripts/send-webhook.ts "$U" pull_request "$OUT/pr-edited.json" "$RUN-pr-2"
  echo "## api-after-edit"; api "issue=$ISSUE"
  echo "## late-opened"; WEBHOOK_SECRET="$SECRET" bun scripts/send-webhook.ts "$U" pull_request "$OUT/pr-opened.json" "$RUN-pr-3"
  echo "## api-after-late"; api "issue=$ISSUE"
  echo "## api-bad";     api "issue=abc"
} > "$OUT/links.txt" 2>&1
cat "$OUT/links.txt"
lfail() { echo "FAIL: links: $*（$OUT/links.txt）" | tee "$OUT/result.txt"; exit 1; }
sec() { awk -v h="## $1" '$0==h{f=1;next} /^## /{f=0} f' "$OUT/links.txt"; }
sec api-issue | grep -q "\"repo\":\"$PR_REPO\",\"number\":$PRN,\"kind\":\"closes\",\"title\":\"links verify\",\"state\":\"open\"" || lfail "Closes の PR が issue $ISSUE で返らない"
sec api-issue | tail -1 | grep -q '^200$' || lfail "issue の API が 200 でない"
sec api-mention | grep -q '"kind":"mention"' || lfail "文の途中の番号が mention で返らない"
sec api-pr | grep -q "\"issues\":\[{\"repo\":\"example/new-name\",\"number\":$ISSUE,\"kind\":\"closes\"}" || lfail "PR から issue を引けない"
sec api-after-edit | grep -q '"prs":\[\]' || lfail "本文の編集で参照を消しても links に残る"
sec late-opened | grep -q '"stored":true' || lfail "遅れた opened が積まれていない"
sec api-after-late | grep -q '"prs":\[\]' || lfail "遅れて届いた古い opened で参照が戻った"
sec api-bad | tail -1 | grep -q '^400$' || lfail "issue=abc が 400 でない"

# 改名（example/old-name → example/new-name）: 旧名で届いた PR に新名で edited が届いても、同じ PR・同じ issue として引ける。
# 旧名の opened（Closes #N）→ 新名の edited（Refs example/new-name#N、closed）→ 新名の edited（参照なし）の順に送る
RPRN=$(( NUM + 2 ))
RISSUE=$(( ISSUE + 2 ))
rename_fixture() {  # $1=repo $2=action $3=updated_at $4=state $5=body $6=出力先
  python3 - "$6" "$RPRN" "$1" "$2" "$3" "$4" "$5" <<'PY3'
import json, sys
path, num, repo, action, upd, state, body = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6], sys.argv[7]
json.dump({"action": action, "installation": {"id": 1},
  "repository": {"full_name": repo, "owner": {"login": "example"}}, "sender": {"login": "example"},
  "pull_request": {"number": num, "title": f"rename verify {state}", "state": state, "updated_at": upd, "created_at": "2026-12-01T00:00:00Z",
    "closed_at": None if state == "open" else upd, "merged_at": None, "html_url": f"https://github.com/{repo}/pull/{num}",
    "user": {"login": "example"}, "body": body}}, open(path, "w"))
PY3
}
rename_fixture example/old-name opened 2026-12-01T00:00:00Z open "Closes #$RISSUE" "$OUT/rename-old-opened.json"
rename_fixture example/new-name edited 2026-12-01T00:05:00Z closed "Refs example/new-name#$RISSUE" "$OUT/rename-new-edited.json"
rename_fixture example/new-name edited 2026-12-01T00:10:00Z closed "参照を消した" "$OUT/rename-new-cleared.json"
{
  echo "## old-opened";   WEBHOOK_SECRET="$SECRET" bun scripts/send-webhook.ts "$U" pull_request "$OUT/rename-old-opened.json" "$RUN-rn-1"
  echo "## api-old";      api "issue=$RISSUE"
  echo "## new-edited";   WEBHOOK_SECRET="$SECRET" bun scripts/send-webhook.ts "$U" pull_request "$OUT/rename-new-edited.json" "$RUN-rn-2"
  echo "## api-new";      api "issue=$RISSUE"
  echo "## api-new-oldrepo"; api "issue=$RISSUE&repo=example%2Fold-name"
  echo "## api-pr-old";   api "pr=example%2Fold-name%23$RPRN"
  echo "## api-pr-new";   api "pr=example%2Fnew-name%23$RPRN"
  echo "## new-cleared";  WEBHOOK_SECRET="$SECRET" bun scripts/send-webhook.ts "$U" pull_request "$OUT/rename-new-cleared.json" "$RUN-rn-3"
  echo "## api-cleared";  api "issue=$RISSUE"
} > "$OUT/rename.txt" 2>&1
cat "$OUT/rename.txt"
curl -s "$BASE/item?repo=example%2Fnew-name&number=$RPRN" > "$OUT/rename-item.html"
curl -s "$BASE/?state=all" > "$OUT/rename-index.html"
rfail() { echo "FAIL: rename: $*（$OUT/rename.txt）" | tee "$OUT/result.txt"; exit 1; }
rsec() { awk -v h="## $1" '$0==h{f=1;next} /^## /{f=0} f' "$OUT/rename.txt"; }
RPR="\"repo\":\"example/new-name\",\"number\":$RPRN"
rsec api-old | grep -q "\"issue\":{\"repo\":\"example/new-name\",\"number\":$RISSUE}" || rfail "issue の repo が example/new-name で返らない"
rsec api-old | grep -q "$RPR,\"kind\":\"closes\"" || rfail "旧名の PR の Closes #N が example/new-name の PR として返らない"
[ "$(rsec api-new | grep -o "\"number\":$RPRN," | wc -l | tr -d ' ')" = 1 ] || rfail "新名の edited の後、同じ PR が1件でない"
rsec api-new | grep -q "$RPR,\"kind\":\"refs\",\"title\":\"rename verify closed\",\"state\":\"closed\"" || rfail "新名の edited の後、PR が refs と新しい状態で返らない"
rsec api-new-oldrepo | grep -q "$RPR,\"kind\":\"refs\"" || rfail "&repo=example/old-name で引けない"
for s in api-pr-old api-pr-new; do
  rsec "$s" | grep -q "\"pr\":{$RPR,\"title\":\"rename verify closed\",\"state\":\"closed\"" || rfail "$s が同じ PR を引かない"
  rsec "$s" | grep -q "\"issues\":\[{\"repo\":\"example/new-name\",\"number\":$RISSUE,\"kind\":\"refs\"}\]" || rfail "$s が issue を1件で返さない"
done
rsec api-cleared | grep -q '"prs":\[\]' || rfail "新名の edited で参照を消しても旧名の行が残る"
grep -q '>pull_request.opened<' "$OUT/rename-item.html" && grep -q '>pull_request.edited<' "$OUT/rename-item.html" || rfail "/item?repo=example/new-name の履歴に旧名の opened と新名の edited が両方出ない"
[ "$(grep -oE "data-key=\"example/(old-name|new-name)#$RPRN\"" "$OUT/rename-index.html" | wc -l | tr -d ' ')" = 1 ] || rfail "一覧に同じ PR が1行でない"

# /api/items と item_meta、issues.transferred、番号だけの参照を読まない repo の links。判定は items-check.ts が JSON で行う
bun "$(dirname "$0")/items-check.ts" "$BASE" "$SECRET" "$OUT" > /dev/null 2>&1 || { grep -E '^(FAIL|PASS)' "$OUT/items.txt"; echo "FAIL: /api/items（$OUT/items.txt）" | tee "$OUT/result.txt"; exit 1; }
grep -E '^PASS' "$OUT/items.txt"

# 統計: 毎回違う repo に issue と PR の webhook を13件送り、/stats?repo= の表をブラウザで読んで期待値と突き合わせる。
# 手元の D1 には前の回の行が残るので、repo で絞って比べる。JST 0:00〜1:30 は fixture が日をまたぐので確かめない
SCRIPTS="$(cd "$(dirname "$0")" && pwd)"
STATS_REPO="example/obs-stats-$RUN"
set +e
WEBHOOK_SECRET="$SECRET" bun "$SCRIPTS/stats-fixtures.ts" "$U" "$STATS_REPO" "$OUT/stats-expected.json" > "$OUT/stats-webhook.txt" 2>&1
fx=$?
set -e
if [ "$fx" = 3 ]; then
  echo "PASS local $RUN（統計は JST 0:00〜1:30 のため確かめていない）" | tee "$OUT/result.txt"
  exit 0
fi
[ "$fx" = 0 ] || { echo "FAIL: 統計の fixture を送れない（$OUT/stats-webhook.txt）" | tee "$OUT/result.txt"; exit 1; }
agent-browser --session "$SESSION" open "$BASE/stats?repo=${STATS_REPO/\//%2F}" >/dev/null
agent-browser --session "$SESSION" eval "$(cat "$SCRIPTS/stats-extract.js")" > "$OUT/browser-stats.json"
agent-browser --session "$SESSION" screenshot --full "$OUT/stats.png" >/dev/null
bun "$SCRIPTS/stats-check.ts" "$OUT/stats-expected.json" "$OUT/browser-stats.json" > "$OUT/stats-check.txt" 2>&1 || { cat "$OUT/stats-check.txt"; echo "FAIL: /stats の数字が fixture と合わない（$OUT/stats-check.txt）" | tee "$OUT/result.txt"; exit 1; }
cat "$OUT/stats-check.txt"
echo "PASS local $RUN" | tee "$OUT/result.txt"
