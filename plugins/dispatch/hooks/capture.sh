#!/bin/sh

# Sends a client's hook events to the collector of the installed Dispatch.
# Like that collector, it is silent and never fails the client's turn.
source_name=$1

# A client opened from a desktop may not have the login shell's PATH.
PATH=${PATH:+$PATH:}$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/home/linuxbrew/.linuxbrew/bin:/usr/bin:/bin

# `dispatch setup codex` registers the same events in the client's own
# settings. Leave them to it, so that no event is captured twice.
case "$source_name" in
  claude) settings=${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json ;;
  codex) settings=${CODEX_HOME:-$HOME/.codex}/hooks.json ;;
  *) exit 0 ;;
esac
installed=.local/share/dispatch-next/hooks/hook-capture-wrapper.sh
[ -f "$HOME/$installed" ] && grep -qsF "$installed" "$settings" && exit 0

dispatch=$(command -v dispatch) || exit 0
while [ -L "$dispatch" ]; do
  link=$(readlink "$dispatch") || exit 0
  case "$link" in
    /*) dispatch=$link ;;
    *) dispatch=${dispatch%/*}/$link ;;
  esac
done
bin=$(CDPATH='' cd -- "${dispatch%/*}" 2>/dev/null && pwd -P) || exit 0
[ -f "$bin/hook-capture-wrapper.sh" ] || exit 0

exec /bin/sh "$bin/hook-capture-wrapper.sh" \
  "$(command -v bun)" "$bin/hook-capture.ts" "$source_name" \
  "$(command -v gtimeout || command -v timeout)"
