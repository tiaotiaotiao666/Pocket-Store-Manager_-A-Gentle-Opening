#!/usr/bin/env bash
# Database migration: repo-local dependency-free migrator; records Prisma-compatible _prisma_migrations.
# Empty DB is supported; repeated runs are idempotent; pending/checksum mismatch exits non-zero.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

load_env
TARGET="$(runtime_app_dir)"
[ -d "$TARGET/server/dist" ] || warn "server/dist missing; migrator does not require compiled output"

cd "$TARGET/server"
log "running migrations in $TARGET/server"
node scripts/migrate.cjs
log "migration status:"
node scripts/migrate.cjs --status --json
