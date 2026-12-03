#!/bin/bash
set -euo pipefail

: "${CODEX_PATH:?}"
: "${CODEX_NATIVE_ID:?}"
: "${BUN_PATH:?}"
: "${PRODUCT_ROOT:?}"
: "${RUN_ROOT:?}"
: "${DATABASE:?}"
: "${ACTOR_ID:?}"
: "${ACTOR_GENERATION:?}"
: "${LAUNCH_GATE:?}"

while [[ ! -f "$LAUNCH_GATE" ]]; do
  sleep 0.1
done

exec "$CODEX_PATH" resume \
  --no-alt-screen \
  -a never \
  -s read-only \
  -C "$RUN_ROOT" \
  -c "mcp_servers.dispatch_next.command=\"$BUN_PATH\"" \
  -c "mcp_servers.dispatch_next.args=[\"$PRODUCT_ROOT/bin/mcp-actor.ts\"]" \
  -c 'mcp_servers.dispatch_next.default_tools_approval_mode="approve"' \
  -c "mcp_servers.dispatch_next.env.DISPATCH_NEXT_DB=\"$DATABASE\"" \
  -c "mcp_servers.dispatch_next.env.DISPATCH_NEXT_ACTOR_ID=\"$ACTOR_ID\"" \
  -c "mcp_servers.dispatch_next.env.DISPATCH_NEXT_ACTOR_NATIVE_ID=\"$CODEX_NATIVE_ID\"" \
  -c "mcp_servers.dispatch_next.env.DISPATCH_NEXT_ACTOR_GENERATION=\"$ACTOR_GENERATION\"" \
  -c 'mcp_servers.dispatch_next.env.DISPATCH_NEXT_ACTOR_PROVIDER="codex"' \
  -c 'mcp_servers.dispatch_next.env.DISPATCH_NEXT_ACTOR_PROFILE="default"' \
  "$CODEX_NATIVE_ID"
