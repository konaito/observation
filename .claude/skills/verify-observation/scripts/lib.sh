# verify-observation の台本が source する。呼ぶ前に REPO と MAIN を置き、fail を定義しておく。
# 別の作業ツリーから同時に流した台本と、証拠の dir、RUN、ポートが重ならないようにする。
# 秒だけで dir と RUN を作り、curl が通るかだけでサーバーを待っていたころ、同時に流した2本が同じ dir に書き、片方の webhook が相手のサーバーに届いた（#16）

evidence_dir() {
  local base="$MAIN/artifacts/verify-observation"
  mkdir -p "$base"
  mktemp -d "$base/$(date -u +%Y%m%dT%H%M%SZ)-$1-XXXXXX"
}

# yonabe-check.ts の LIKE '<RUN>-%' で _ が任意の1文字になり、fake-yonabe.ts は repo の名前の最後の - の後で応え方を決めるので、英数字と - だけで作る
run_id() {
  echo "$1$(date +%s)-$$"
}

in_main_shell() {
  [ "$(exec sh -c 'echo $PPID')" = "$MAIN_SHELL" ]
}
MAIN_SHELL="$(exec sh -c 'echo $PPID')"

# .env と手元の D1（.void）は作業ツリーに1つなので、それを使う台本は同じ作業ツリーでは1本ずつしか流せない
lock_worktree() {
  local other
  LOCK="$(git -C "$REPO" rev-parse --absolute-git-dir)/verify-observation.lock"
  if ! mkdir "$LOCK" 2>/dev/null; then
    other="$(cat "$LOCK/pid" 2>/dev/null || true)"
    if [ -n "$other" ] && kill -0 "$other" 2>/dev/null; then
      LOCK=""
      fail "同じ作業ツリーで別の台本（pid ${other}）が走っている。.env と手元の D1 を使い合うので、終わってから流す"
    fi
    rm -rf "$LOCK"
    mkdir "$LOCK" || { LOCK=""; fail "$LOCK を作れない"; }
  fi
  echo $$ > "$LOCK/pid"
}
unlock_worktree() {
  [ -n "${LOCK:-}" ] && [ "$(cat "$LOCK/pid" 2>/dev/null)" = "$$" ] && rm -rf "$LOCK"
  return 0
}

PIDS=""
TAKEN=""
# 探し始めを pid でずらす。同じ下端から探すと、同時に流した台本が毎回同じポートを取り合う
pick_port() {
  local lo=$1 n=$(( $2 - $1 + 1 )) i p
  for i in $(seq 0 $(( n - 1 ))); do
    p=$(( lo + ( $$ + i ) % n ))
    case " $TAKEN " in *" $p "*) continue ;; esac
    lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1 && continue
    TAKEN="$TAKEN $p"
    PORT=$p
    return 0
  done
  return 1
}

only_listener() {
  [ "$(lsof -nP -t -iTCP:"$2" -sTCP:LISTEN 2>/dev/null | sort -u)" = "$1" ]
}

# stop_pid <pid> [dir]: pid を止める。dir を渡すと、pid の子のうち dir から動いているもの（vite の workerd）も止める
stop_pid() {
  local pid=$1 dir=${2:-} kids k
  kill -0 "$pid" 2>/dev/null || return 0
  kids="$(pgrep -P "$pid" || true)"
  kill "$pid" 2>/dev/null || true
  for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null
  if [ -n "$dir" ]; then
    for k in $kids; do
      ps -o command= -p "$k" 2>/dev/null | grep -qF "$dir" && kill "$k" 2>/dev/null
    done
  fi
  return 0
}
stop_all() {
  local pid
  for pid in $PIDS; do stop_pid "$pid" "${KIDS_UNDER:-}"; done
  PIDS=""
}

# launch <名前> <ログ> <dir> <下端> <上端> <コマンド…>: 範囲の空いたポートを選び、コマンドの {port} をそれに置き換えて、dir で裏に立てる。
# <名前>_PID と <名前>_PORT を置く。待つのは await_server
launch() {
  local name=$1 log=$2 dir=$3 lo=$4 hi=$5 a pid
  shift 5
  local args=()
  pick_port "$lo" "$hi" || return 1
  for a in "$@"; do args+=("${a//\{port\}/$PORT}"); done
  echo "== $name を port $PORT で立てる" >> "$log"
  (cd "$dir" && exec "${args[@]}") >> "$log" 2>&1 &
  pid=$!
  disown "$pid"
  PIDS="$PIDS $pid"
  eval "${name}_PID=$pid ${name}_PORT=$PORT ${name}_ARGS=\"\$(printf '%q ' \"\$log\" \"\$dir\" \"\$lo\" \"\$hi\" \"\$@\")\""
}

# ready <pid> <port> <パス> <秒>: pid だけがそのポートで LISTEN し、パスを渡したときはそれが 200 を返すまで待つ。pid が落ちたら偽
ready() {
  local pid=$1 port=$2 path=$3 n=$(( $4 * 4 ))
  for _ in $(seq 1 "$n"); do
    kill -0 "$pid" 2>/dev/null || return 1
    if only_listener "$pid" "$port"; then
      [ -z "$path" ] && return 0
      [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port$path")" = 200 ] && return 0
    fi
    sleep 0.25
  done
  return 1
}

# await_server <名前> <パス> <秒>: ready を待ち、立たなければ別のポートで5回まで立て直す。立った後の <名前>_PORT を使う
await_server() {
  local name=$1 path=$2 secs=$3 tries pid port argsvar="${1}_ARGS"
  for tries in 1 2 3 4 5; do
    eval "pid=\$${name}_PID port=\$${name}_PORT"
    ready "$pid" "$port" "$path" "$secs" && return 0
    stop_pid "$pid" "${KIDS_UNDER:-}"
    echo "$name: port $port で立たないか、ほかの pid もそのポートで LISTEN している（${tries}回目）" >&2
    [ "$tries" = 5 ] && break
    eval "launch $name ${!argsvar}" || return 1
  done
  return 1
}
