#!/usr/bin/env bash
# Shared helpers for deploy scripts. All scripts source this file.
# Conventions: scripts run from the repo root; override ENV_FILE / STATE_DIR / APP_DIR if needed.
set -euo pipefail

APP_ROOT="${APP_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
ENV_FILE="${ENV_FILE:-${DEPLOY_ENV_FILE:-$APP_ROOT/deploy/.env}}"
STATE_DIR="${STATE_DIR:-$APP_ROOT/.deploy-state}"
LOG_DIR="$STATE_DIR/logs"
RUN_DIR="$STATE_DIR/run"
RELEASES_DIR="$STATE_DIR/releases"
BACKUP_DIR="${BACKUP_DIR:-$STATE_DIR/backups}"
APP_DIR="${APP_DIR:-$STATE_DIR/current}"

log() { printf '[deploy] %s\n' "$*"; }
warn() { printf '[deploy][warn] %s\n' "$*" >&2; }
fail() {
  local code="$1"; shift
  printf '[deploy][FAIL] %s: %s\n' "$code" "$*" >&2
  exit 1
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || fail "DEPENDENCY_MISSING" "missing command: $1"
}

load_env() {
  [ -f "$ENV_FILE" ] || fail "ENV_FILE_MISSING" "env file not found: $ENV_FILE (copy deploy/env/cloud.env.example)"
  # shellcheck disable=SC1090
  set -a
  . "$ENV_FILE"
  set +a
  : "${SERVER_PROFILE:?SERVER_PROFILE is required}"
  : "${PORT:=3000}"
  : "${DATABASE_URL:?DATABASE_URL is required}"
}

require_production_env() {
  [ "$SERVER_PROFILE" = "cloud" ] || fail "PROFILE_INVALID" "SERVER_PROFILE must be cloud, got ${SERVER_PROFILE}"
  [ "${NODE_ENV:-}" = "production" ] || fail "NODE_ENV_INVALID" "NODE_ENV must be production, got ${NODE_ENV:-unset}"
}

runtime_app_dir() {
  if [ -d "$APP_DIR" ]; then printf '%s' "$APP_DIR"; else printf '%s' "$APP_ROOT"; fi
}

api_url() {
  printf 'http://127.0.0.1:%s/api/v1' "${PORT:-3000}"
}

ensure_state_dirs() {
  mkdir -p "$LOG_DIR" "$RUN_DIR" "$RELEASES_DIR" "$BACKUP_DIR"
}

pid_file() { printf '%s/%s.pid' "$RUN_DIR" "$1"; }

is_running() {
  local file
  file="$(pid_file "$1")"
  [ -f "$file" ] || return 1
  local pid
  pid="$(cat "$file" 2>/dev/null || true)"
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null
}

read_pid() {
  local file
  file="$(pid_file "$1")"
  [ -f "$file" ] && cat "$file" || true
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}';
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

switch_current() {
  local sha="$1"
  local target="$RELEASES_DIR/$sha"
  [ -d "$target" ] || fail "RELEASE_NOT_FOUND" "release directory not found: $target"
  local tmp="$STATE_DIR/.current.$$"
  ln -sfn "$target" "$tmp"
  # Atomic replacement of the current symlink (GNU coreutils on Linux).
  mv -Tf "$tmp" "$STATE_DIR/current"
  log "current -> $target"
}
