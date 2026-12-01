#!/usr/bin/env bash
# Roll back to an already-built release: switch current symlink and restart.
# Never runs git reset / git checkout and never rolls back the database.
# Usage: rollback.sh <commitSha>
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

SHA="${1:-}"
[ -n "$SHA" ] || fail "USAGE" "usage: rollback.sh <commitSha>"
TARGET="$RELEASES_DIR/$SHA"
[ -d "$TARGET" ] || fail "RELEASE_NOT_FOUND" "no built release at $TARGET (run release.sh first)"

PREVIOUS=""
if [ -L "$STATE_DIR/current" ]; then PREVIOUS="$(basename "$(readlink -f "$STATE_DIR/current")")"; fi
[ "$PREVIOUS" != "$SHA" ] || fail "ROLLBACK_NOOP" "current is already $SHA"

log "rollback: ${PREVIOUS:-none} -> $SHA"
bash "$SCRIPT_DIR/stop.sh" || fail "ROLLBACK_STOP_FAILED" "old processes did not stop cleanly; aborting rollback"
switch_current "$SHA"
if bash "$SCRIPT_DIR/start.sh"; then
  log "rollback complete: $SHA (database not rolled back; assess migration compatibility manually)"
  exit 0
fi

warn "new release failed to start; restoring previous=$PREVIOUS"
if [ -n "$PREVIOUS" ]; then
  switch_current "$PREVIOUS"
  bash "$SCRIPT_DIR/start.sh" || true
fi
fail "ROLLBACK_FAILED" "target release failed to start; attempted to restore previous release"
