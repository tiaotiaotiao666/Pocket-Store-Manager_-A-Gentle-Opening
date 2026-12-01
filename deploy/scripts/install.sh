#!/usr/bin/env bash
# Install locked dependencies and generate Prisma Client.
# Writes only to $APP_DIR (default .deploy-state/current; falls back to the repo root before a release).
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

TARGET="$(runtime_app_dir)"
[ -d "$TARGET/server" ] || fail "APP_DIR_INVALID" "$TARGET/server does not exist"
[ -f "$TARGET/server/package-lock.json" ] || fail "LOCKFILE_MISSING" "missing server/package-lock.json; cannot guarantee repeatable install"

log "install dependencies: $TARGET/server"
cd "$TARGET/server"
npm ci --no-audit --no-fund
npx prisma generate --schema prisma/schema.prisma
log "dependencies installed (npm ci + prisma generate)"
