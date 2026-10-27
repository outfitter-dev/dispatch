#!/bin/bash
set -euo pipefail

: "${CLAUDE_PATH:?}"
: "${CLAUDE_NATIVE_ID:?}"
: "${CLAUDE_OWNER_NAME:?}"
: "${MCP_CONFIG:?}"
: "${PRIVATE_SETTINGS:?}"
: "${LAUNCH_GATE:?}"

while [[ ! -f "$LAUNCH_GATE" ]]; do
  sleep 0.1
done

exec "$CLAUDE_PATH" \
  --resume "$CLAUDE_NATIVE_ID" \
  --name "$CLAUDE_OWNER_NAME" \
  --mcp-config "$MCP_CONFIG" \
  --strict-mcp-config \
  --settings "$PRIVATE_SETTINGS" \
  --setting-sources project,local \
  --permission-mode dontAsk \
  --dangerously-load-development-channels server:dispatch_next \
  --no-chrome
