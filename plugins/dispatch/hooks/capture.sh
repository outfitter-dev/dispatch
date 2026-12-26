#!/bin/sh

# Sends a client's hook events to the collector of the installed Dispatch.
# Like that collector, it is silent and never fails the client's turn.
source_name=$1

# A client opened from a desktop may not have the login shell's PATH.
PATH=${PATH:+$PATH:}$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/home/linuxbrew/.linuxbrew/bin:/usr/bin:/bin

case "$source_name" in
  claude)
    # `dispatch setup codex` registers the same events in Claude Code's own
    # settings. Leave them to it, so that no event is captured twice.
    installed=.local/share/dispatch-next/hooks
    if [ -f "$HOME/$installed/hook-capture-wrapper.sh" ] &&
      [ -f "$HOME/$installed/hook-capture.js" ] &&
      [ -f "$HOME/$installed/hook-capture.bunfig.toml" ] &&
      grep -qsF "$installed/hook-capture-wrapper.sh" \
        "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"; then
      exit 0
    fi
    ;;
  # Codex runs a hook only after its user has reviewed it, so registered hooks
  # may not run. The user picks one set in `/hooks`; this one always captures.
  codex) ;;
  *) exit 0 ;;
esac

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
