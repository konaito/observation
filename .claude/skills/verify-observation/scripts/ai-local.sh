#!/usr/bin/env bash
# AI の判定の手元の検証（docs/design/phase-5-ai.md の14.2 の F）。版を一時ディレクトリに出し、空の D1、偽の宛先、偽の AI、開発サーバーを立て、webhook と API と MCP と tick で動かす。
# 流すのは ai-drive.ts、判定は ai-check.ts。意味の条件の Hook は README.ja.md の例をそのまま使う。
# --real は偽の AI の代わりに本物の AI を呼ぶ。鍵は環境変数 AI_API_KEY で渡し、ファイルにも引数にも書かない。
# --break は、判定の答えを1か所壊した版で流し、判定が外れることを見る。
set -euo pipefail
FAKE_SCENES="fire inject mcp retry paused limit overlap key"
REAL_SCENES="fire inject mcp"
BREAKS="outcome"
usage() {
  echo "usage: ai-local.sh [--real | --break <壊し方>] [--only <場面>[,<場面>…]] [版]"
  echo "  版はコミット（ref）か、git の作業ツリーのディレクトリ。既定はこの台本のある作業ツリーで、まだコミットしていない変更も写す"
  echo "  場面: ${FAKE_SCENES}（--real は $REAL_SCENES だけ）"
  echo "  壊し方: ${BREAKS}（既定の場面は fire だけ）"
  echo "  --real の鍵: AI_API_KEY=<鍵> ai-local.sh --real"
}
REAL=""
BREAK=""
ONLY=""
VERSION=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help) usage; exit 0 ;;
    --real) REAL=1; shift ;;
    --break) [ $# -ge 2 ] || { usage >&2; exit 2; }; BREAK="$2"; shift 2 ;;
    --only) [ $# -ge 2 ] || { usage >&2; exit 2; }; ONLY="$2"; shift 2 ;;
    -*) usage >&2; exit 2 ;;
    *) [ -z "$VERSION" ] || { usage >&2; exit 2; }; VERSION="$1"; shift ;;
  esac
done
[ -z "$REAL" ] || [ -z "$BREAK" ] || { echo "--real と --break は一緒に使えない。壊した版は偽の AI で見る" >&2; exit 2; }
[ -z "$BREAK" ] || case " $BREAKS " in *" $BREAK "*) ;; *) echo "壊し方 $BREAK は無い" >&2; usage >&2; exit 2 ;; esac
ALLOWED="${REAL:+$REAL_SCENES}"
ALLOWED="${ALLOWED:-$FAKE_SCENES}"
WANTED="${ONLY//,/ }"
for s in $WANTED; do
  case " $ALLOWED " in *" $s "*) ;; *) echo "場面 $s は${REAL:+ --real では}流せない" >&2; usage >&2; exit 2 ;; esac
done
if [ -z "$WANTED" ]; then
  if [ -n "$BREAK" ]; then WANTED="fire"; else WANTED="$ALLOWED"; fi
fi
wanted() { case " $WANTED " in *" $1 "*) return 0 ;; esac; return 1; }

# 鍵は、開発サーバーを立てるときだけ環境変数に置く。ほかの子のプロセスには渡さない
if [ -n "$REAL" ]; then
  RIGHT_KEY="${AI_API_KEY:-}"
  [ -n "$RIGHT_KEY" ] || { echo "--real には環境変数 AI_API_KEY が要る" >&2; exit 2; }
  WRONG_KEY=""
else
  RIGHT_KEY="fake-ai-key-$(openssl rand -hex 12)"
  WRONG_KEY="fake-ai-key-wrong-$(openssl rand -hex 12)"
fi
unset AI_API_KEY

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
MAIN="$(dirname "$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)")"
fail() { echo "FAIL: $*" | tee "$OUT/result.txt"; exit 1; }
. "$HERE/lib.sh"
OUT="$(evidence_dir "ai-local${REAL:+-real}${BREAK:+-break}")"
WORK="$(mktemp -d -t observation-ai)"
KIDS_UNDER="$WORK"
cleanup() {
  in_main_shell || return 0
  stop_all
  rm -rf "$WORK"
  echo "証拠: $OUT"
}
trap cleanup EXIT

export_version app "${VERSION:-$REPO}"
APP="$WORK/app"
# 判定で false の答えも true として扱う。守りがここ1か所なので、壊すと見送るはずの組が送られる
if [ "$BREAK" = outcome ]; then
  FILE="$APP/src/core/judgment.ts"
  FROM='return answer.match ? { kind: "done", outcome: "yes", errorCode: null }'
  [ "$(grep -cF "$FROM" "$FILE")" = 1 ] || fail "壊す所が $FILE に1つだけ無い。台本の --break を今のコードに合わせる"
  perl -0pi -e 's/return answer\.match \? \{ kind: "done", outcome: "yes"/return true ? { kind: "done", outcome: "yes"/' "$FILE"
  [ "$(grep -cF 'return true ? { kind: "done", outcome: "yes"' "$FILE")" = 1 ] || fail "壊せなかった"
  echo "壊した版: src/core/judgment.ts の outcomeOf で、AI の答えの match を見ずに yes にする" >> "$OUT/versions.txt"
fi
cat "$OUT/versions.txt"

mkdir "$OUT/served"
: > "$OUT/dest.jsonl"
: > "$OUT/ai.jsonl"
PORTS="5640 5699"
launch dest "$OUT/dest.log" "$WORK" $PORTS bun "$HERE/fake-target.ts" {port} "$OUT/dest.jsonl" "$OUT/served" || fail "5640-5699 に空きが無い"
await_server dest "" 10 || fail "偽の宛先を立てられない（$OUT/dest.log）"
export DEST_AT="http://127.0.0.1:$dest_PORT"
start_ai() {
  launch ai "$OUT/ai.log" "$WORK" $PORTS bun "$APP/scripts/fake-ai.ts" {port} "$OUT/ai.jsonl" || fail "5640-5699 に空きが無い"
  await_server ai "" 10 || fail "偽の AI を立てられない（$OUT/ai.log）"
}
if [ -z "$REAL" ]; then
  FAKE_AI_KEY="$RIGHT_KEY" start_ai
  BASE_URL=", \"baseUrl\": \"http://127.0.0.1:$ai_PORT\""
  LIMITS='{ "usdPerCall": 0.01, "usdPerDay": 0.5, "callsPerDay": 300, "callsPerHookPerDay": 50, "testCallsPerDay": 20 }'
else
  BASE_URL=""
  # 台本が空回りしても、本物の AI に使う額がこの上限で止まる
  LIMITS='{ "usdPerCall": 0.01, "usdPerDay": 0.03, "callsPerDay": 10, "callsPerHookPerDay": 6, "testCallsPerDay": 2 }'
fi
export AI_MODE="${REAL:+real}"
AI_MODE="${AI_MODE:-fake}"
export AI_SETTINGS_JSON="{ \"provider\": \"anthropic\", \"model\": \"claude-haiku-5-5\"$BASE_URL, \"price\": { \"inputPerMTok\": 0.1, \"outputPerMTok\": 0.5 }, \"limits\": $LIMITS }"
export OBSERVATION_CONFIG="$OUT/observation.config.json"
cat > "$OBSERVATION_CONFIG" <<EOF
{
  "name": "observation",
  "allowedAccounts": ["example"],
  "access": { "teamDomain": "https://example.cloudflareaccess.com", "aud": "$(printf '0%.0s' $(seq 64))", "mcp": { "aud": "$(printf '1%.0s' $(seq 64))" } },
  "ai": $AI_SETTINGS_JSON
}
EOF

(cd "$APP" && bun install --frozen-lockfile) > "$OUT/install.log" 2>&1 || fail "bun install が落ちた（$OUT/install.log）"
bun "$HERE/ai-drive.ts" "$OUT" "$APP" - env > "$APP/.env"
(cd "$APP" && bunx void db migrate) > "$OUT/migrate.txt" 2>&1 || fail "void db migrate が落ちた（$OUT/migrate.txt）"

start_dev() {
  launch dev "$OUT/dev.log" "$APP" $PORTS bunx vite --port {port} --strictPort || fail "5640-5699 に空きが無い"
  await_server dev "/?state=all" 90 || fail "開発サーバーを立てられない（$OUT/dev.log）"
}
drive() { bun "$HERE/ai-drive.ts" "$OUT" "$APP" "http://127.0.0.1:$dev_PORT" "$@"; }
# 鍵を変えて出し直す代わりに、開発サーバーに渡す鍵を変えて立て直す
redeploy() {
  [ -z "${dev_PID:-}" ] || stop_pid "$dev_PID" "$KIDS_UNDER"
  AI_API_KEY="$1" start_dev
}

KEY_SCENE=""
SCENES=""
for s in $WANTED; do if [ "$s" = key ]; then KEY_SCENE=1; else SCENES="$SCENES $s"; fi; done
redeploy "$RIGHT_KEY"
for s in $SCENES; do drive "$s"; done
if [ -n "$KEY_SCENE" ]; then
  redeploy "$WRONG_KEY"
  drive key:wrong
  redeploy "$RIGHT_KEY"
  drive key:fixed
fi
stop_all
AI_KEYS="$RIGHT_KEY${WRONG_KEY:+
$WRONG_KEY}" bun "$HERE/ai-drive.ts" "$OUT" "$APP" - finish
RIGHT_KEY=""
WRONG_KEY=""

checked=0
bun "$HERE/ai-check.ts" "$OUT/facts.json" $WANTED > "$OUT/check.txt" || checked=$?
if [ -n "$BREAK" ]; then
  cat "$OUT/check.txt"
  [ "$checked" != 0 ] || fail "壊した版（${BREAK}）でも判定が全部合った（$OUT/check.txt）"
  echo "PASS ai-local --break ${BREAK}（壊した版で $(grep -c '^FAIL' "$OUT/check.txt") 件の判定が外れた、場面 ${WANTED}、${SECONDS}秒）" | tee "$OUT/result.txt"
  exit 0
fi
cat "$OUT/check.txt"
[ "$checked" = 0 ] || fail "判定が外れた（$OUT/check.txt）: $(grep '^FAIL' "$OUT/check.txt" | head -3 | cut -c1-160 | tr '\n' ' ')"
bun "$HERE/ai-check.ts" --self-test "$OUT/facts.json" $WANTED > "$OUT/self-test.txt" || fail "証拠を変えても外れない判定がある（$OUT/self-test.txt）"
spent="$(bun -e "const f = JSON.parse(await Bun.file('$OUT/facts.json').text()); const l = f.end.ledger; console.log(\`台帳 \${l.calls} 回、\${(l.nusd / 1e9).toFixed(6)} ドル（入力 \${l.input}、出力 \${l.output} トークン）\`)")"
echo "PASS ai-local${REAL:+ --real}（判定 $(grep -c '^PASS' "$OUT/check.txt") 件、場面 $(echo $WANTED | wc -w | tr -d ' ') 個${ONLY:+だけ: $ONLY}、${spent}、${SECONDS}秒）" | tee "$OUT/result.txt"
