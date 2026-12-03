#!/bin/bash
set -euo pipefail

: "${SYNTHETIC_COUNTER:?}"
count=0
if [[ -f "$SYNTHETIC_COUNTER" ]]; then
  count="$(<"$SYNTHETIC_COUNTER")"
fi
printf '%s\n' "$((count + 1))" >"$SYNTHETIC_COUNTER"

# Intentionally omit the exact Codex queue receipt. This models a locally lost
# result without claiming whether any real provider consumed the request.
printf '%s\n' 'synthetic lost provider response'
