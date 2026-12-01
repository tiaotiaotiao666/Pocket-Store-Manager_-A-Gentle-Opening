#!/usr/bin/env bash
# Production build: Nest API + Worker, migration/contract checks, same-origin demo assets, build identity.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

TARGET="$(runtime_app_dir)"
[ -d "$TARGET/server/node_modules" ] || fail "DEPENDENCIES_MISSING" "run install.sh first"
[ -d "$TARGET/cloud-demo" ] || fail "DEMO_SOURCE_MISSING" "$TARGET/cloud-demo does not exist"

log "build API/Worker: $TARGET/server"
cd "$TARGET/server"
npm run build
node scripts/migration-manifest.cjs --check
cd "$TARGET"
node scripts/cloud-export-contract.cjs --check

SHA="${BUILD_COMMIT_SHA:-}"
if [ -z "$SHA" ] && command -v git >/dev/null 2>&1 && git -C "$TARGET" rev-parse --git-dir >/dev/null 2>&1; then
  SHA="$(git -C "$TARGET" rev-parse HEAD)"
fi
case "$SHA" in
  [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*) ;;
  *) fail "BUILD_SHA_INVALID" "cannot determine build commit; set BUILD_COMMIT_SHA" ;;
esac
node -e '
const fs = require("node:fs");
const [file, sha] = process.argv.slice(1);
fs.writeFileSync(file, JSON.stringify({ commitSha: sha, builtAt: new Date().toISOString() }, null, 2) + "\n");
' "$TARGET/server/build-info.json" "$SHA"
log "build identity: $SHA"

rm -rf "$TARGET/server/public/cloud-demo"
mkdir -p "$TARGET/server/public"
cp -R "$TARGET/cloud-demo" "$TARGET/server/public/cloud-demo"
[ -f "$TARGET/server/public/cloud-demo/index.html" ] || fail "DEMO_BUILD_FAILED" "demo static copy failed"
log "demo static: $TARGET/server/public/cloud-demo"
log "build complete (no Vite/ts-node runtime dependency)"
