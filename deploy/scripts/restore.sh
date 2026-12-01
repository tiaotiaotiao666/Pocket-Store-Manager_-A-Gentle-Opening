#!/usr/bin/env bash
# Restore: verify backup SHA256, restore MySQL, restore artifact directory.
# Destructive: requires --confirm-restore. The database is not dropped; DROP TABLE in the dump
# overwrites same-named tables.
# Usage: restore.sh <backupDir> --confirm-restore
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

BACKUP_PATH="${1:-}"
[ -n "$BACKUP_PATH" ] || fail "USAGE" "usage: restore.sh <backupDir> --confirm-restore"
[ -d "$BACKUP_PATH" ] || fail "BACKUP_NOT_FOUND" "backup directory not found: $BACKUP_PATH"
[ "${2:-}" = "--confirm-restore" ] || fail "RESTORE_NOT_CONFIRMED" "restore is destructive; add --confirm-restore"

need_cmd mysql
need_cmd tar
need_cmd gzip
load_env

log "verifying backup checksums"
( cd "$BACKUP_PATH" && sha256sum -c SHA256SUMS )

DB_NAME="$(node "$SCRIPT_DIR/db-url.cjs" --database)"
CNF="$(mktemp)"
chmod 600 "$CNF"
trap 'rm -f "$CNF"' EXIT
node "$SCRIPT_DIR/db-url.cjs" --cnf "$CNF" >/dev/null

log "restore database: $DB_NAME (same-named tables are replaced by DROP TABLE in the dump)"
gunzip -c "$BACKUP_PATH/db.sql.gz" | mysql --defaults-extra-file="$CNF" --default-character-set=utf8mb4 "$DB_NAME"

log "restore artifacts: $CLOUD_EXPORT_ARTIFACT_ROOT"
mkdir -p "$CLOUD_EXPORT_ARTIFACT_ROOT"
if tar -tzf "$BACKUP_PATH/artifacts.tar.gz" | grep -Eq '^(/|.*(^|/)\.\.(/|$))'; then
  fail "BACKUP_ARCHIVE_UNSAFE" "artifacts.tar.gz contains an absolute path or ..; refusing to extract"
fi
tar -xzf "$BACKUP_PATH/artifacts.tar.gz" -C "$CLOUD_EXPORT_ARTIFACT_ROOT"

log "restore complete. Run deploy/scripts/healthcheck.sh and spot-check artifact download."
