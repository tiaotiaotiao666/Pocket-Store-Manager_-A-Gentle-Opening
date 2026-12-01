#!/usr/bin/env bash
# Create an immutable release with git worktree --detach. It never touches the working tree or history.
# Usage: release.sh [commitSha]   (default: current HEAD)
# Layout:
#   .deploy-state/releases/<sha>/   full checkout (including node_modules/dist)
#   .deploy-state/current -> releases/<sha>
# Rollback only repoints current to an older release (see rollback.sh).
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

ensure_state_dirs
need_cmd git
SHA="${1:-}"
if [ -z "$SHA" ]; then
  SHA="$(git -C "$APP_ROOT" rev-parse HEAD)"
fi
case "$SHA" in
  *[!0-9a-f]*) fail "RELEASE_SHA_INVALID" "commit SHA must be lowercase hexadecimal: $SHA" ;;
esac
git -C "$APP_ROOT" cat-file -e "$SHA^{commit}" 2>/dev/null || fail "RELEASE_COMMIT_MISSING" "local repo has no commit $SHA"

TARGET="$RELEASES_DIR/$SHA"
[ ! -e "$TARGET" ] || fail "RELEASE_EXISTS" "release already exists: $TARGET"

log "create release worktree: $TARGET"
git -C "$APP_ROOT" worktree add --detach "$TARGET" "$SHA" >/dev/null

log "install and build release"
STATE_DIR="$STATE_DIR" APP_DIR="$TARGET" ENV_FILE="$ENV_FILE" \
  bash "$TARGET/deploy/scripts/install.sh"
STATE_DIR="$STATE_DIR" APP_DIR="$TARGET" ENV_FILE="$ENV_FILE" BUILD_COMMIT_SHA="$SHA" \
  bash "$TARGET/deploy/scripts/build.sh"

switch_current "$SHA"
log "release complete: $SHA (database unchanged; run migrate.sh separately)"
