#!/bin/bash
set -euo pipefail

: "${SYNTHETIC_COUNTER:?}"
printf '%s:%s\n' "$PPID" "$$" >>"$SYNTHETIC_COUNTER"
sleep 120
