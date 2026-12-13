#!/usr/bin/env bash
# Start API + Worker as direct processes (pid files in .deploy-state/run).
# systemd units in deploy/systemd are an alternative; do not use both at once.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

need_cmd curl
load_env
require_production_env
ensure_state_dirs
TARGET="$(runtime_app_dir)"
[ -f "$TARGET/server/dist/main.js" ] || fail "BUILD_MISSING" "missing $TARGET/server/dist/main.js; run build.sh/release.sh"
[ -f "$TARGET/server/dist/worker/main.js" ] || fail "BUILD_MISSING" "missing worker build"

export CLOUD_DEMO_DIST_DIR="${CLOUD_DEMO_DIST_DIR:-$TARGET/server/public/cloud-demo}"
if [ "${CLOUD_DEMO_LOGIN_ENABLED:-false}" = "true" ] && [ ! -f "$CLOUD_DEMO_DIST_DIR/index.html" ]; then
  fail "DEMO_DIST_MISSING" "demo dist missing: $CLOUD_DEMO_DIST_DIR/index.html"
fi

# C5-A2：只读管理页 /admin 的静态目录；未显式配置时用 build.sh 复制出来的默认位置。
export CLOUD_ADMIN_DIST_DIR="${CLOUD_ADMIN_DIST_DIR:-$TARGET/server/public/cloud-admin}"
if [ ! -f "$CLOUD_ADMIN_DIST_DIR/index.html" ]; then
  fail "ADMIN_DIST_MISSING" "admin dist missing: $CLOUD_ADMIN_DIST_DIR/index.html"
fi
export CLOUD_EXPORT_WORKER_ID="${CLOUD_EXPORT_WORKER_ID:-worker-$(hostname)}"

for name in api worker; do
  if is_running "$name"; then
    fail "ALREADY_RUNNING" "$name is already running (pid $(read_pid "$name")); run stop.sh first"
  fi
done

start_one() {
  local name="$1" entry="$2"
  local log="$LOG_DIR/$name.log" pidfile
  pidfile="$(pid_file "$name")"
  log "starting $name: node $entry"
  (
    cd "$TARGET/server"
    nohup node "$entry" >>"$log" 2>&1 &
    echo $! >"$pidfile"
  )
}

start_one api dist/main.js
start_one worker dist/worker/main.js

ready=0
for _ in $(seq 1 60); do
  if node "$SCRIPT_DIR/healthcheck.mjs" >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done

if [ "$ready" -ne 1 ]; then
  warn "healthcheck did not pass; recent logs:"
  tail -n 40 "$LOG_DIR/api.log" 2>/dev/null || true
  tail -n 40 "$LOG_DIR/worker.log" 2>/dev/null || true
  bash "$SCRIPT_DIR/stop.sh" >/dev/null 2>&1 || true
  fail "START_FAILED" "API/Worker not ready within 60s (startup rolled back)"
fi

log "started: api pid=$(read_pid api), worker pid=$(read_pid worker)"
node "$SCRIPT_DIR/healthcheck.mjs" || true
