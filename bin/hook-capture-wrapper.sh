#!/bin/sh

# Native hook runner: bounded, silent, and always fail-open.
bun_path=$1
collector_path=$2
source_name=$3
timeout_path=$4
runtime_directory=${collector_path%/*}
[ -n "$runtime_directory" ] || runtime_directory=/
runtime_config=$runtime_directory/hook-capture.bunfig.toml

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
case "$timeout_path" in
  /*) ;;
  *) exit 0 ;;
esac

[ -x "$bun_path" ] || exit 0
[ -f "$collector_path" ] && [ -r "$collector_path" ] || exit 0
[ -d "$runtime_directory" ] || exit 0
[ -f "$runtime_config" ] && [ -r "$runtime_config" ] || exit 0
[ -x "$timeout_path" ] || exit 0

{
  "$timeout_path" --kill-after=.2s 1s \
    "$bun_path" --no-env-file --cwd "$runtime_directory" \
      --config="$runtime_config" "$collector_path" --source "$source_name" || :
} >/dev/null 2>&1

exit 0
