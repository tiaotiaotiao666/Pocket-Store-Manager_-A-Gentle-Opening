#!/usr/bin/env bash
# Read-only status: processes, layered healthcheck, migration status, current release.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

load_env
TARGET="$(runtime_app_dir)"
printf '== processes ==\n'
for name in api worker; do
  if is_running "$name"; then printf '%s: running (pid %s)\n' "$name" "$(read_pid "$name")";
  else printf '%s: stopped\n' "$name"; fi
done
printf '\n== release ==\n'
if [ -L "$STATE_DIR/current" ]; then readlink -f "$STATE_DIR/current"; else printf 'no release symlink (APP_DIR=%s)\n' "$TARGET"; fi
printf '\n== healthcheck ==\n'
node "$SCRIPT_DIR/healthcheck.mjs" || true
printf '\n== migrations ==\n'
( cd "$TARGET/server" && node scripts/migrate.cjs --status --json ) || true
