#!/usr/bin/env bash
# Backup: MySQL consistent dump + artifact directory tar + SHA256SUMS + manifest.json.
# Default location: .deploy-state/backups/<UTC timestamp>/ ; keep the newest 7 backups.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

need_cmd mysqldump
need_cmd mysql
need_cmd tar
need_cmd gzip
load_env
ensure_state_dirs

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="$BACKUP_DIR/$STAMP"
[ ! -e "$OUT" ] || fail "BACKUP_EXISTS" "backup directory already exists: $OUT"
mkdir -p "$OUT"

DB_NAME="$(node "$SCRIPT_DIR/db-url.cjs" --database)"
CNF="$(mktemp)"
chmod 600 "$CNF"
trap 'rm -f "$CNF"' EXIT
node "$SCRIPT_DIR/db-url.cjs" --cnf "$CNF" >/dev/null

log "backup database: $DB_NAME"
if ! mysqldump --defaults-extra-file="$CNF" --single-transaction --quick --skip-lock-tables \
  --default-character-set=utf8mb4 "$DB_NAME" | gzip -c >"$OUT/db.sql.gz"; then
  rm -rf "$OUT"
  fail "BACKUP_DB_FAILED" "mysqldump failed; removed incomplete backup"
fi

log "backup artifacts: $CLOUD_EXPORT_ARTIFACT_ROOT"
if ! tar -czf "$OUT/artifacts.tar.gz" -C "$CLOUD_EXPORT_ARTIFACT_ROOT" .; then
  rm -rf "$OUT"
  fail "BACKUP_ARTIFACTS_FAILED" "artifact archive failed; removed incomplete backup"
fi

( cd "$OUT" && sha256sum db.sql.gz artifacts.tar.gz >SHA256SUMS )
node -e '
const fs = require("node:fs");
const [dir, database, artifactRoot] = process.argv.slice(1);
const manifest = {
  schemaVersion: "deploy-backup.v1",
  createdAt: new Date().toISOString(),
  database,
  artifactRoot,
  files: ["db.sql.gz", "artifacts.tar.gz"],
};
fs.writeFileSync(dir + "/manifest.json", JSON.stringify(manifest, null, 2) + "\n");
' "$OUT" "$DB_NAME" "$CLOUD_EXPORT_ARTIFACT_ROOT"

# Keep the newest 7 backup directories created by this script.
mapfile -t OLD < <(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '20??????T??????Z' -printf '%f\n' | sort | head -n -7)
for name in "${OLD[@]:-}"; do
  [ -n "$name" ] || continue
  rm -rf "$BACKUP_DIR/$name"
done

log "backup complete: $OUT"
( cd "$OUT" && sha256sum -c SHA256SUMS )
