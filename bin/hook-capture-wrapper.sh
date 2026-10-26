#!/bin/sh

# Native hook runner: bounded, silent, and always fail-open.
bun_path=$1
collector_path=$2
source_name=$3

case "$bun_path" in
  /*) ;;
  *) exit 0 ;;
esac
case "$collector_path" in
  /*) ;;
  *) exit 0 ;;
esac
case "$source_name" in
  claude | codex) ;;
  *) exit 0 ;;
esac

[ -x "$bun_path" ] || exit 0
[ -f "$collector_path" ] && [ -r "$collector_path" ] || exit 0

if [ -n "${DISPATCH_HOOK_TIMEOUT_PATH-}" ]; then
  case "$DISPATCH_HOOK_TIMEOUT_PATH" in
    /*) ;;
    *) exit 0 ;;
  esac
  [ -x "$DISPATCH_HOOK_TIMEOUT_PATH" ] || exit 0
  timeout_path=$DISPATCH_HOOK_TIMEOUT_PATH
elif [ -x /opt/homebrew/bin/gtimeout ]; then
  timeout_path=/opt/homebrew/bin/gtimeout
elif [ -x /usr/local/bin/gtimeout ]; then
  timeout_path=/usr/local/bin/gtimeout
elif command -v gtimeout >/dev/null 2>&1; then
  timeout_path=$(command -v gtimeout)
elif command -v timeout >/dev/null 2>&1; then
  timeout_path=$(command -v timeout)
else
  exit 0
fi

"$timeout_path" --kill-after=.2s 1s \
  "$bun_path" --no-env-file "$collector_path" --source "$source_name" \
  >/dev/null 2>&1 || :

exit 0
