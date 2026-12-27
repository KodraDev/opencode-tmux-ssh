#!/usr/bin/env bash
# Remote half of opencode-tmux-ssh.
# Invoked over SSH as: bash -s -- <mode> <session> [args...]
# Every value arrives as base64, digits, or [A-Za-z0-9_-], so nothing needs quoting.
set -u

mode=${1:?mode}
name=${2:?session}
shift 2

S="oc-$name"
ROOT="$HOME/.cache/opencode-tmux"
D="$ROOT/$S"
LOCK="$ROOT/$S.lock"
LOG="$D/out.log"
STATUS="$D/status"
MAX_LOG=$((64 * 1024 * 1024))
# Seconds a viewer that was just launched gets to attach before another may open.
VIEWER_GRACE=20
STATE=unknown
CREATED=0

fail() {
  echo "ERROR=$*"
  exit 0
}

# 9>&- keeps the lock out of the tmux server, which outlives this script.
tm() { tmux -L opencode "$@" 9>&-; }

b64() { base64 -w0 2>/dev/null || base64 | tr -d '\n'; }

lines_of() { echo $(($(wc -l 2>/dev/null <"$1"))); }

foreground() { tm display-message -p -t "=$S:" '#{pane_current_command}' 2>/dev/null; }

session_open() { tm has-session -t "=$S" 2>/dev/null; }

require_session() {
  session_open || fail "session $S is not open; call tmux_ssh_open first"
}

# Serializes setup and typing across every OpenCode process and SSH alias that
# reaches this account. It is not held while a command runs.
lock() {
  mkdir -p "$ROOT" && chmod 700 "$ROOT" || fail "cannot create $ROOT"
  command -v flock >/dev/null 2>&1 || return 0
  exec 9>"$LOCK"
  flock -w 20 9 || fail "session $S is being used by another call; try again"
}

unlock() {
  command -v flock >/dev/null 2>&1 || return 0
  flock -u 9
  exec 9>&-
}

write_rc() {
  cat >"$D/rc" <<'RC'
# Shell used by opencode-tmux-ssh. Customize with ~/.opencode-tmux.bashrc.
# ~/.bashrc is skipped on purpose (Debian still reads /etc/bash.bashrc): line
# editors such as ble.sh replace the PS0/PROMPT_COMMAND and paste handling
# this shell relies on. BLESH_DISABLE=1 is set when the shell starts.
[ -r "$HOME/.opencode-tmux.bashrc" ] && . "$HOME/.opencode-tmux.bashrc"
__oc_dir=$(dirname "${BASH_SOURCE[0]}")
__oc_session=$(basename "$__oc_dir")
__oc_tmux=$(command -v tmux)
HISTFILE="$__oc_dir/history"
HISTSIZE=10000
HISTFILESIZE=10000
export PAGER=cat GIT_PAGER=cat SYSTEMD_PAGER=cat MANPAGER=cat LESS=-FRX
# Shown in the status bar and read by remote.sh to know whether it may type.
__oc_state() { "$__oc_tmux" -L opencode set-option -t "$__oc_session" @oc_state "$1" >/dev/null 2>&1; }
__oc_prompt() {
  local rc=$?
  printf '\033]133;D;%s\007' "$rc"
  __oc_state idle
  printf '%s\n' "$rc" >>"$__oc_dir/status"
  history -a
  return $rc
}
PROMPT_COMMAND="__oc_prompt${PROMPT_COMMAND:+; $PROMPT_COMMAND}"
PS0='\e]133;C\a$(__oc_state running)'
PS1='\[\e[1;35m\]opencode\[\e[0m\] \[\e[1;32m\]\u@\h\[\e[0m\]:\[\e[1;34m\]\w\[\e[0m\]\$ '
bind 'set enable-bracketed-paste on' 2>/dev/null
RC
}

# Says where this shell is and whether the agent is running something in it.
style_session() {
  local who
  who="$(id -un)@$(hostname)"
  tm set-option -t "$S" mouse on \; \
    set-option -t "$S" status on \; \
    set-option -t "$S" status-style 'bg=colour236,fg=colour250' \; \
    set-option -t "$S" status-left-length 80 \; \
    set-option -t "$S" status-left "#[bg=colour61,fg=colour231,bold] SSH $who #[bg=colour236,fg=colour250,nobold] $name " \; \
    set-option -t "$S" status-right-length 80 \; \
    set-option -t "$S" status-right '#{?#{==:#{@oc_state},running},#[bg=colour214]#[fg=colour16] running: #{pane_current_command} ,#{?#{==:#{@oc_state},idle},#[bg=colour71]#[fg=colour16] idle ,}}#[bg=colour236]#[fg=colour245] Ctrl-b d: close view ' \; \
    set-option -w -t "$S" window-status-format '' \; \
    set-option -w -t "$S" window-status-current-format '' >/dev/null 2>&1
}

ensure() {
  command -v tmux >/dev/null 2>&1 || fail "tmux is not installed on $(hostname)"
  command -v base64 >/dev/null 2>&1 || fail "base64 is not installed on $(hostname)"
  mkdir -p "$D" && chmod 700 "$D" || fail "cannot create $D"
  if ! session_open; then
    write_rc
    : >"$LOG"
    : >"$STATUS"
    rm -f "$D/run_offset" "$D/run_before" "$D/run_id" "$D/viewer_at" "$D/viewer_seen"
    tm new-session -d -s "$S" -x 200 -y 50 "exec env BLESH_DISABLE=1 bash --rcfile '$D/rc' -i" ||
      fail "cannot start tmux session $S"
    tm set-option -t "$S" history-limit 50000 >/dev/null
    CREATED=1
  fi
  style_session
  # pipe-pane -o toggles an existing pipe off, so only open one when none is running.
  if [ "$(tm display-message -p -t "=$S:" '#{pane_pipe}')" != 1 ]; then
    tm pipe-pane -t "=$S:" "exec cat >>'$LOG'"
  fi
  if [ "$CREATED" = 1 ]; then
    for _ in $(seq 1 50); do
      [ -s "$STATUS" ] && break
      sleep 0.1
    done
  fi
}

# The process name is not enough: a running bash script is also called bash.
is_busy() {
  local pid group
  case "$(tm show-options -qv -t "$S" @oc_state)" in
  running) return 0 ;;
  idle) return 1 ;;
  esac
  # Sessions created by an older version do not report their state.
  [ "$(foreground)" = bash ] || return 0
  if [ -r "$D/run_before" ] && [ "$(lines_of "$STATUS")" -le "$(cat "$D/run_before")" ]; then
    return 0
  fi
  pid=$(tm display-message -p -t "=$S:" '#{pane_pid}')
  group=$(ps -o tpgid= -p "$pid" 2>/dev/null | tr -d ' ')
  [ -n "$group" ] && [ "$group" != "$pid" ]
}

clients() { echo $(($(tm list-clients -t "=$S" 2>/dev/null | wc -l))); }

# Decides whether the caller should open a viewer. Deciding here, under the lock,
# gives one answer to every OpenCode process and SSH alias.
#   want:  auto (once per OpenCode process), force (whenever nobody watches), none
#   token: identifies the OpenCode process
claim_viewer() {
  local want=$1 token=$2 now at
  if [ "$want" = none ]; then
    echo "VIEWER=none"
    return
  fi
  if [ "$(clients)" -gt 0 ]; then
    echo "$token" >>"$D/viewer_seen"
    echo "VIEWER=attached"
    return
  fi
  now=$(date +%s)
  at=$(cat "$D/viewer_at" 2>/dev/null || echo 0)
  if [ $((now - at)) -lt "$VIEWER_GRACE" ] && [ "$want" = auto ]; then
    echo "VIEWER=pending"
    return
  fi
  # The user closed the one this process opened: respect that.
  if [ "$want" = auto ] && grep -qxF -- "$token" "$D/viewer_seen" 2>/dev/null; then
    echo "VIEWER=closed"
    return
  fi
  echo "$now" >"$D/viewer_at"
  echo "$token" >>"$D/viewer_seen"
  echo "VIEWER=open"
  OPENING=1
}

# Gives a viewer that is opening time to attach, so the user sees the command start.
await_viewer() {
  for _ in $(seq 1 30); do
    if [ "$(clients)" -gt 0 ]; then
      sleep 0.3
      return
    fi
    sleep 0.2
  done
}

# Wait until the prompt returns (status grows), the shell ends, or the timeout expires.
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
    if ! session_open; then
      sleep 0.2
      STATE=ended
      return
    fi
    [ "$SECONDS" -ge "$end" ] && return
    sleep 0.2
  done
}

emit() {
  local off=$1 max=$2 size total head tail
  size=$(stat -c %s "$LOG" 2>/dev/null || echo 0)
  total=$((size - off))
  [ "$total" -lt 0 ] && total=0
  echo "STATE=$STATE"
  echo "FOREGROUND=$(foreground)"
  echo "BYTES=$total"
  [ "$total" -eq 0 ] && return
  if [ "$total" -le "$max" ]; then
    echo "RAW=$(tail -c +"$((off + 1))" "$LOG" | head -c "$total" | b64)"
  else
    head=$((max / 4))
    tail=$((max - head))
    echo "RAW=$(tail -c +"$((off + 1))" "$LOG" | head -c "$head" | b64)"
    echo "RAWTAIL=$(tail -c +"$((off + 1))" "$LOG" | head -c "$total" | tail -c "$tail" | b64)"
  fi
}

leave_copy_mode() {
  if [ "$(tm display-message -p -t "=$S:" '#{pane_in_mode}')" = 1 ]; then
    tm send-keys -t "=$S:" -X cancel
  fi
}

run_cmd() {
  local cmd=${1:?command} timeout=${2:?timeout} max=${3:?max} want=${4:?viewer} token=${5:?token} id=${6:?run id}
  local size before
  OPENING=0
  lock
  ensure
  claim_viewer "$want" "$token"
  if [ "$OPENING" = 1 ]; then
    unlock
    await_viewer
    lock
    require_session
  fi
  if [ "$(cat "$D/cancelled" 2>/dev/null)" = "$id" ]; then
    echo "STATE=cancelled"
    exit 0
  fi
  if is_busy; then
    echo "STATE=busy"
    echo "FOREGROUND=$(foreground)"
    exit 0
  fi
  leave_copy_mode
  # Drop anything left on the line (a viewer's wheel scroll arrives as Up keys).
  tm send-keys -t "=$S:" C-e C-u
  sleep 0.1
  size=$(stat -c %s "$LOG")
  if [ "$size" -gt "$MAX_LOG" ]; then
    : >"$LOG"
    size=0
  fi
  before=$(lines_of "$STATUS")
  printf %s "$cmd" | base64 -d >"$D/cmd" || fail "invalid command encoding"
  echo "$size" >"$D/run_offset"
  echo "$before" >"$D/run_before"
  echo "$id" >"$D/run_id"
  # Set before typing, so a second caller sees the shell taken as soon as the lock is free.
  # Skipped for sessions of an older version: their prompt would never set it back to idle.
  [ -n "$(tm show-options -qv -t "$S" @oc_state)" ] && tm set-option -t "$S" @oc_state running
  tm load-buffer -b oc-cmd "$D/cmd"
  tm paste-buffer -p -d -b oc-cmd -t "=$S:"
  tm send-keys -t "=$S:" Enter
  unlock
  wait_done "$size" "$before" "$timeout"
  emit "$size" "$max"
}

# Interrupts one specific run, and only while it is still the one in the shell.
cancel_run() {
  local id=${1:?run id}
  lock
  mkdir -p "$D"
  # Also stops a run that has not typed its command yet.
  echo "$id" >"$D/cancelled"
  if session_open && [ "$(cat "$D/run_id" 2>/dev/null)" = "$id" ] &&
    [ "$(lines_of "$STATUS")" -le "$(cat "$D/run_before")" ]; then
    leave_copy_mode
    tm send-keys -t "=$S:" C-c
  fi
  echo "STATE=cancelled"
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
  echo "RAW=$(tm capture-pane -p -J -t "=$S:" -S "-$lines" | b64)"
}

keys_in() {
  local text=${1:?text} enter=${2:?enter}
  shift 2
  require_session
  leave_copy_mode
  if [ "$text" != "-" ]; then
    printf %s "$text" | base64 -d >"$D/keys" || fail "invalid text encoding"
    tm load-buffer -b oc-keys "$D/keys"
    tm paste-buffer -d -b oc-keys -t "=$S:"
  fi
  local key
  for key in "$@"; do
    tm send-keys -t "=$S:" "$key"
  done
  [ "$enter" = 1 ] && tm send-keys -t "=$S:" Enter
  sleep 0.8
  screen_out 40
}

open_s() {
  local want=${1:?viewer} token=${2:?token}
  lock
  ensure
  claim_viewer "$want" "$token"
  unlock
  echo "STATE=open"
  echo "CREATED=$CREATED"
  echo "FOREGROUND=$(foreground)"
}

close_s() {
  lock
  tm kill-session -t "=$S" 2>/dev/null
  rm -rf -- "$D"
  echo "STATE=closed"
}

case "$mode" in
open) open_s "$@" ;;
run) run_cmd "$@" ;;
cancel) cancel_run "$@" ;;
wait) wait_last "$@" ;;
screen) screen_out "$@" ;;
keys) keys_in "$@" ;;
close) close_s ;;
*) fail "unknown mode $mode" ;;
esac
