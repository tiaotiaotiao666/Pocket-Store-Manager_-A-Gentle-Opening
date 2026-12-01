#!/usr/bin/env bash
# Gracefully stop API + Worker. Force-kill after 30s and exit non-zero so shutdown failures are visible.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

ensure_state_dirs
failed=0

stop_one() {
  local name="$1" pidfile
  pidfile="$(pid_file "$name")"
  if ! is_running "$name"; then
    log "$name is not running"
    rm -f "$pidfile"
    return 0
  fi
  local pid
  pid="$(read_pid "$name")"
  log "stopping $name (pid $pid, SIGTERM)"
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 30); do
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$pidfile"
      log "$name stopped"
      return 0
    fi
    sleep 1
  done
  warn "$name did not exit in 30s; sending SIGKILL"
  kill -KILL "$pid" 2>/dev/null || true
  rm -f "$pidfile"
  failed=1
  return 0
}

stop_one worker
stop_one api
[ "$failed" -eq 0 ] || fail "STOP_TIMEOUT" "a process had to be force-killed; graceful shutdown failed"
log "all stopped"
