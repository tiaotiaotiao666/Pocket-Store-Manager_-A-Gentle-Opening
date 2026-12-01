#!/usr/bin/env bash
# Layered healthcheck entrypoint: load deploy env, then query only the loopback API.
# Exit codes match healthcheck.mjs: 0 ready / 3 not-ready / 4 unreachable.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

load_env
exec node "$SCRIPT_DIR/healthcheck.mjs"
