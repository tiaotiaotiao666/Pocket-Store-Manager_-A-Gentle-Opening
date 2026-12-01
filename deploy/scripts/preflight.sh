#!/usr/bin/env bash
# Preflight: env file, required vars, commands, writable dirs, port occupancy.
# Read-only: does not modify the database or start services.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

log "repo root: $APP_ROOT"
need_cmd node
need_cmd npm
need_cmd mysql
need_cmd mysqldump
need_cmd curl
need_cmd tar
need_cmd gzip

node -e 'const major=Number(process.versions.node.split(".")[0]); if(major<22){console.error("Node >= 22 required, got "+process.version);process.exit(1)}'
load_env
require_production_env

node "$SCRIPT_DIR/preflight.cjs"

PORT="${PORT:-3000}"
if command -v ss >/dev/null 2>&1; then
  if ss -ltn "( sport = :$PORT )" 2>/dev/null | grep -q LISTEN; then
    warn "port $PORT is already listening; run stop.sh first if replacing an old process"
  fi
fi

for dir in "$CLOUD_EXPORT_ARTIFACT_ROOT" "$CLOUD_EXPORT_WORK_ROOT"; do
  case "$dir" in
    /*) ;;
    *) fail "DIR_NOT_ABSOLUTE" "directory must be absolute: $dir" ;;
  esac
  mkdir -p "$dir"
  [ -w "$dir" ] || fail "DIR_NOT_WRITABLE" "directory is not writable: $dir"
done

log "preflight passed (no processes started, database unchanged)"
