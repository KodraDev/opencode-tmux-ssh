#!/usr/bin/env bash
# Remote half of opencode-tmux-ssh.
# Invoked over SSH as: bash -s -- <mode> <session> [args...]
# Every value arrives as base64, digits, or [A-Za-z0-9_-], so nothing needs quoting.
set -u

mode=${1:?mode}
name=${2:?session}
shift 2

T=(tmux -L opencode)
S="oc-$name"
D="$HOME/.cache/opencode-tmux/$S"
LOG="$D/out.log"
STATUS="$D/status"
MAX_LOG=$((64 * 1024 * 1024))
STATE=unknown
CREATED=0

fail() {
  echo "ERROR=$*"
  exit 0
}

b64() { base64 -w0 2>/dev/null || base64 | tr -d '\n'; }

lines_of() { echo $(($(wc -l <"$1"))); }

foreground() { "${T[@]}" display-message -p -t "=$S:" '#{pane_current_command}' 2>/dev/null; }

require_session() {
  "${T[@]}" has-session -t "=$S" 2>/dev/null || fail "session $S is not open; call tmux_ssh_open first"
}

write_rc() {
  cat >"$D/rc" <<'RC'
# Shell used by opencode-tmux-ssh. Customize with ~/.opencode-tmux.bashrc.
# ~/.bashrc is skipped on purpose (Debian still reads /etc/bash.bashrc): line
# editors such as ble.sh replace the PS0/PROMPT_COMMAND and paste handling
# this shell relies on. BLESH_DISABLE=1 is set when the shell starts.
[ -r "$HOME/.opencode-tmux.bashrc" ] && . "$HOME/.opencode-tmux.bashrc"
__oc_dir=$(dirname "${BASH_SOURCE[0]}")
HISTFILE="$__oc_dir/history"
HISTSIZE=10000
HISTFILESIZE=10000
export PAGER=cat GIT_PAGER=cat SYSTEMD_PAGER=cat MANPAGER=cat LESS=-FRX
__oc_prompt() {
  local rc=$?
  printf '\033]133;D;%s\007' "$rc"
  printf '%s\n' "$rc" >>"$__oc_dir/status"
  history -a
  return $rc
}
PROMPT_COMMAND="__oc_prompt${PROMPT_COMMAND:+; $PROMPT_COMMAND}"
PS0='\e]133;C\a'
PS1='\[\e[1;35m\]opencode\[\e[0m\] \[\e[1;32m\]\u@\h\[\e[0m\]:\[\e[1;34m\]\w\[\e[0m\]\$ '
bind 'set enable-bracketed-paste on' 2>/dev/null
RC
}

ensure() {
  command -v tmux >/dev/null 2>&1 || fail "tmux is not installed on $(hostname)"
  command -v base64 >/dev/null 2>&1 || fail "base64 is not installed on $(hostname)"
  mkdir -p "$D" && chmod 700 "$D" || fail "cannot create $D"
  if ! "${T[@]}" has-session -t "=$S" 2>/dev/null; then
    write_rc
    : >"$LOG"
    : >"$STATUS"
    rm -f "$D/run_offset" "$D/run_before"
    "${T[@]}" new-session -d -s "$S" -x 200 -y 50 "exec env BLESH_DISABLE=1 bash --rcfile '$D/rc' -i" ||
      fail "cannot start tmux session $S"
    "${T[@]}" set-option -t "$S" history-limit 50000 >/dev/null
    CREATED=1
  fi
  # Wheel scrolls tmux history instead of sending arrow keys to bash.
  "${T[@]}" set-option -t "$S" mouse on >/dev/null
  # pipe-pane -o toggles an existing pipe off, so only open one when none is running.
  if [ "$("${T[@]}" display-message -p -t "=$S:" '#{pane_pipe}')" != 1 ]; then
    "${T[@]}" pipe-pane -t "=$S:" "exec cat >>'$LOG'"
  fi
  if [ "$CREATED" = 1 ]; then
    for _ in $(seq 1 50); do
      [ -s "$STATUS" ] && break
      sleep 0.1
    done
  fi
}

# Wait until the prompt returns (status grows) or the timeout expires.
wait_done() {
  local off=$1 before=$2 end=$((SECONDS + $3))
  STATE=running
  while :; do
    if [ "$(lines_of "$STATUS")" -gt "$before" ]; then
      # The status line can land before pipe-pane flushes the end marker.
      for _ in $(seq 1 30); do
        tail -c +"$((off + 1))" "$LOG" | grep -aq $'\e]133;D;' && break
        sleep 0.1
      done
      STATE=done
      return
    fi
    [ "$SECONDS" -ge "$end" ] && return
    sleep 0.2
  done
}

emit() {
  local off=$1 max=$2 size total head tail
  size=$(stat -c %s "$LOG")
  total=$((size - off))
  [ "$total" -lt 0 ] && total=0
  echo "STATE=$STATE"
  echo "FOREGROUND=$(foreground)"
  echo "BYTES=$total"
  if [ "$total" -le "$max" ]; then
    echo "RAW=$(tail -c +"$((off + 1))" "$LOG" | head -c "$total" | b64)"
  else
    head=$((max / 4))
    tail=$((max - head))
    echo "RAW=$(tail -c +"$((off + 1))" "$LOG" | head -c "$head" | b64)"
    echo "RAWTAIL=$(tail -c +"$((off + 1))" "$LOG" | head -c "$total" | tail -c "$tail" | b64)"
  fi
}

run_cmd() {
  local cmd=${1:?command} timeout=${2:?timeout} max=${3:?max} fg size before
  ensure
  fg=$(foreground)
  if [ "$fg" != bash ]; then
    echo "STATE=busy"
    echo "FOREGROUND=$fg"
    exit 0
  fi
  if [ "$("${T[@]}" display-message -p -t "=$S:" '#{pane_in_mode}')" = 1 ]; then
    "${T[@]}" send-keys -t "=$S:" -X cancel
  fi
  # Drop anything left on the line (a viewer's wheel scroll arrives as Up keys).
  "${T[@]}" send-keys -t "=$S:" C-e C-u
  sleep 0.1
  size=$(stat -c %s "$LOG")
  if [ "$size" -gt "$MAX_LOG" ]; then
    : >"$LOG"
    size=0
  fi
  before=$(lines_of "$STATUS")
  echo "$size" >"$D/run_offset"
  echo "$before" >"$D/run_before"
  printf %s "$cmd" | base64 -d >"$D/cmd" || fail "invalid command encoding"
  "${T[@]}" load-buffer -b oc-cmd "$D/cmd"
  "${T[@]}" paste-buffer -p -d -b oc-cmd -t "=$S:"
  "${T[@]}" send-keys -t "=$S:" Enter
  wait_done "$size" "$before" "$timeout"
  emit "$size" "$max"
}

wait_last() {
  local timeout=${1:?timeout} max=${2:?max} off before
  require_session
  [ -r "$D/run_offset" ] && [ -r "$D/run_before" ] || fail "no command has been run in $S"
  off=$(cat "$D/run_offset")
  before=$(cat "$D/run_before")
  wait_done "$off" "$before" "$timeout"
  emit "$off" "$max"
}

screen_out() {
  local lines=${1:?lines}
  require_session
  echo "STATE=open"
  echo "FOREGROUND=$(foreground)"
  echo "RAW=$("${T[@]}" capture-pane -p -J -t "=$S:" -S "-$lines" | b64)"
}

keys_in() {
  local text=${1:?text} enter=${2:?enter}
  shift 2
  require_session
  if [ "$("${T[@]}" display-message -p -t "=$S:" '#{pane_in_mode}')" = 1 ]; then
    "${T[@]}" send-keys -t "=$S:" -X cancel
  fi
  if [ "$text" != "-" ]; then
    printf %s "$text" | base64 -d >"$D/keys" || fail "invalid text encoding"
    "${T[@]}" load-buffer -b oc-keys "$D/keys"
    "${T[@]}" paste-buffer -d -b oc-keys -t "=$S:"
  fi
  local key
  for key in "$@"; do
    "${T[@]}" send-keys -t "=$S:" "$key"
  done
  [ "$enter" = 1 ] && "${T[@]}" send-keys -t "=$S:" Enter
  sleep 0.8
  screen_out 40
}

close_s() {
  "${T[@]}" kill-session -t "=$S" 2>/dev/null
  rm -rf -- "$D"
  echo "STATE=closed"
}

case "$mode" in
open)
  ensure
  echo "STATE=open"
  echo "CREATED=$CREATED"
  echo "FOREGROUND=$(foreground)"
  ;;
run) run_cmd "$@" ;;
wait) wait_last "$@" ;;
screen) screen_out "$@" ;;
keys) keys_in "$@" ;;
close) close_s ;;
*) fail "unknown mode $mode" ;;
esac
