#!/usr/bin/env bash
# Restart API + Worker. Never starts if the stop phase failed.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$SCRIPT_DIR/lib.sh"

status=0
bash "$SCRIPT_DIR/stop.sh" || status=$?
if [ "$status" -ne 0 ]; then
  fail "RESTART_STOP_FAILED" "stop phase failed; not starting"
fi
bash "$SCRIPT_DIR/start.sh"
