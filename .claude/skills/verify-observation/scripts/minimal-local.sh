#!/usr/bin/env bash
# 必須の値だけの設定（name と allowedAccounts）で開発サーバーを立て、省ける機能が無い状態の動きを確かめる。
# yonabe ラベルに何もしない、改名の別名が無い、/api/links の repo の既定が無い、番号だけの参照を読まない、許可していないアカウントを積まない。
# 使い方: .claude/skills/verify-observation/scripts/minimal-local.sh
set -euo pipefail
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
MAIN="$(dirname "$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)")"
OUT="$MAIN/artifacts/verify-observation/$(date -u +%Y%m%dT%H%M%SZ)-minimal-local"
mkdir -p "$OUT"
cd "$REPO"
fail() { echo "FAIL: $*" | tee "$OUT/result.txt"; exit 1; }
[ -f .env ] && fail ".env がある。YONABE_URL などが入っていると結果が変わるので、退けてから走らせる"
echo '{ "name": "observation", "allowedAccounts": ["example"] }' > "$OUT/observation.config.json"
export OBSERVATION_CONFIG="$OUT/observation.config.json"

PORT=""
for p in $(seq 5320 5340); do lsof -i ":$p" >/dev/null 2>&1 || { PORT=$p; break; }; done
[ -n "$PORT" ] || fail "5320-5340 に空きが無い"
BASE="http://127.0.0.1:$PORT"
SECRET="local-test-secret"
printf 'DEV_NO_AUTH=1\nGITHUB_WEBHOOK_SECRET=%s\n' "$SECRET" > .env
DEV_PID=""
cleanup() {
  [ -n "$DEV_PID" ] && kill "$DEV_PID" 2>/dev/null || true
  rm -f "$REPO/.env"
  echo "証拠: $OUT"
}
trap cleanup EXIT

bun install --frozen-lockfile >/dev/null
bunx void db migrate > "$OUT/migrate.txt" 2>&1
bunx vite --port "$PORT" --strictPort > "$OUT/dev.log" 2>&1 &
DEV_PID=$!
for _ in $(seq 1 60); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/?state=all"); [ "$code" = 200 ] || fail "doctor $code"

RUN="m$(date +%s)"
R="example/obs-minimal-$RUN"
post() {  # $1=名前 $2=event $3=payload
  echo "$3" > "$OUT/payload-$1.json"
  { echo "## $1"; WEBHOOK_SECRET="$SECRET" bun scripts/send-webhook.ts "$BASE/webhook/github" "$2" "$OUT/payload-$1.json" "$RUN-$1"; } >> "$OUT/webhook.txt"
}
repo_of() { printf '"installation":{"id":1},"repository":{"full_name":"%s","owner":{"login":"%s"}},"sender":{"login":"example"}' "$1" "${1%%/*}"; }
post labeled issues "{\"action\":\"labeled\",\"label\":{\"name\":\"yonabe\"},$(repo_of "$R"),\"issue\":{\"number\":1,\"title\":\"t\",\"state\":\"open\",\"updated_at\":\"2026-12-01T00:00:00Z\",\"labels\":[{\"name\":\"yonabe\"}]}}"
post pr pull_request "{\"action\":\"opened\",$(repo_of "$R"),\"pull_request\":{\"number\":2,\"title\":\"p\",\"state\":\"open\",\"updated_at\":\"2026-12-01T00:00:00Z\",\"body\":\"Closes #1\\n#3\\n前の #4\"}}"
post foreign issues "{\"action\":\"opened\",$(repo_of "stranger/obs-$RUN"),\"issue\":{\"number\":1,\"title\":\"t\",\"state\":\"open\",\"updated_at\":\"2026-12-01T00:00:00Z\"}}"
cat "$OUT/webhook.txt"
[ "$(grep -c '"stored":true' "$OUT/webhook.txt")" = 2 ] || fail "webhook が2件積まれていない"
grep -A1 '## foreign' "$OUT/webhook.txt" | grep -q 'account not allowed' || fail "許可していないアカウントが積まれた"

bunx void db execute --json "SELECT count(*) AS n FROM yonabe_requests WHERE delivery_id LIKE '$RUN-%'" > "$OUT/d1-yonabe.json" 2>&1
grep -q '"n": *0' "$OUT/d1-yonabe.json" || fail "yonabe の設定が無いのに yonabe_requests に行がある"
curl -s "$BASE/item?repo=$R&number=1" > "$OUT/item.html"
grep -q 'data-testid="history"' "$OUT/item.html" || fail "履歴が出ない"
! grep -q 'data-testid="yonabe"' "$OUT/item.html" || fail "yonabe の設定が無いのに Yonabe の表が出る"

api() { echo "## $1"; curl -s -w '\n%{http_code}\n' "$BASE/api/links?$1"; }
{ api "issue=1"; api "issue=1&repo=$R"; api "pr=$R%232"; } > "$OUT/links.txt"
cat "$OUT/links.txt"
sec() { awk -v h="## $1" '$0==h{f=1;next} /^## /{f=0} f' "$OUT/links.txt"; }
sec "issue=1" | tail -1 | grep -q '^400$' || fail "repo の既定が無いのに、repo= の無い /api/links?issue= が 400 でない"
sec "issue=1&repo=$R" | grep -q '"number":2,"kind":"closes"' || fail "repo= を付けた /api/links?issue= で PR を引けない"
sec "pr=$R%232" | grep -q "\"issues\":\[{\"repo\":\"$R\",\"number\":1,\"kind\":\"closes\"}\]" || fail "番号だけの行か文の途中の #N を数えている"
echo "PASS minimal-local $RUN" | tee "$OUT/result.txt"
