#!/bin/bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

usage() {
  printf '%s\n' \
    'DIS-105 fixture is inert unless explicitly enabled.' \
    'Usage:' \
    '  ./run.sh' \
    '  DIS105_EXECUTE=1 ./run.sh bootstrap /absolute/private-inputs.json' \
    '  DIS105_EXECUTE=1 ./run.sh authorize /absolute/private-inputs.json /absolute/runtime-inputs.json'
}

die() {
  printf 'Error: %s\n' "$1" >&2
  exit "${2:-64}"
}

require_execute() {
  [[ "${DIS105_EXECUTE:-}" == '1' ]] || die 'set DIS105_EXECUTE=1 after reviewing the inputs'
}

require_commands() {
  local name
  for name in git jq realpath; do
    command -v "$name" >/dev/null 2>&1 || die "missing required command: $name" 69
  done
}

load_inputs() {
  local raw_inputs="$1" artifact_raw output_name actual_head status executable
  [[ "$raw_inputs" == /* && -f "$raw_inputs" && ! -L "$raw_inputs" ]] || die 'inputs must be an absolute, regular, non-symlink file'
  inputs_path="$(realpath "$raw_inputs")"

  product_root="$(realpath "$(jq -er '.productRoot | select(startswith("/"))' "$inputs_path")")"
  expected_commit="$(jq -er '.expectedCommit | strings | select(test("^[0-9a-f]{40}$"))' "$inputs_path")"
  artifact_raw="$(jq -er '.artifactRoot | select(startswith("/"))' "$inputs_path")"
  [[ -d "$artifact_raw" && ! -L "$artifact_raw" ]] || die 'artifactRoot must be an existing, non-symlink directory'
  artifact_root="$(realpath "$artifact_raw")"
  output_name="$(jq -er '.outputName | strings | select(test("^run-[A-Za-z0-9._-]+$"))' "$inputs_path")"
  run_root="$artifact_root/$output_name"
  [[ "$(dirname "$run_root")" == "$artifact_root" ]] || die 'outputName escaped artifactRoot'

  [[ -f "$product_root/bin/cli.ts" && -f "$product_root/bin/mcp-actor.ts" && -f "$product_root/bin/claude-channel.ts" ]] || die 'productRoot lacks Dispatch Next entry points' 66
  actual_head="$(git -C "$product_root" rev-parse HEAD)"
  [[ "$actual_head" == "$expected_commit" ]] || die "source pin mismatch: expected $expected_commit, found $actual_head" 65
  status="$(git -C "$product_root" status --porcelain)"
  [[ -z "$status" ]] || die 'productRoot must be clean' 65

  station_name="$(jq -er '.stationName | strings | select(length > 0)' "$inputs_path")"
  rex_path="$(jq -er '.rex.executable | select(startswith("/"))' "$inputs_path")"
  rex_server="$(jq -er '.rex.server | strings | select(length > 0)' "$inputs_path")"
  rex_server_label="$(jq -er '.rex.serverLabel | strings | select(length > 0)' "$inputs_path")"
  rex_instance_id="$(jq -er '.rex.instanceId | strings | select(length > 0)' "$inputs_path")"
  rex_session_id="$(jq -er '.rex.sessionId | strings | select(startswith("session:"))' "$inputs_path")"
  rex_session_name="$(jq -er '.rex.sessionName' "$inputs_path")"
  [[ "$rex_session_name" == 'radio-test' ]] || die 'rex.sessionName must be exactly radio-test; no default or fallback is allowed'

  bun_path="$(jq -er '.executables.bun | select(startswith("/"))' "$inputs_path")"
  claude_path="$(jq -er '.executables.claude | select(startswith("/"))' "$inputs_path")"
  codex_path="$(jq -er '.executables.codex | select(startswith("/"))' "$inputs_path")"
  for executable in "$rex_path" "$bun_path" "$claude_path" "$codex_path"; do
    [[ -x "$executable" ]] || die "not executable: $executable" 69
  done

  claude_uuid="$(jq -er '.claude.nativeSessionId | strings' "$inputs_path")"
  codex_uuid="$(jq -er '.codex.nativeSessionId | strings' "$inputs_path")"
  claude_alias="$(jq -er '.claude.alias | strings | select(length > 0)' "$inputs_path")"
  codex_alias="$(jq -er '.codex.alias | strings | select(length > 0)' "$inputs_path")"
  uuid_pattern='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$'
  [[ "$claude_uuid" =~ $uuid_pattern && "$codex_uuid" =~ $uuid_pattern && "$claude_uuid" != "$codex_uuid" ]] || die 'provider native IDs must be distinct UUIDs'

  rex_whoami="$("$rex_path" -S "$rex_server" whoami --json)"
  [[ "$(jq -er '.instance_id' <<<"$rex_whoami")" == "$rex_instance_id" ]] || die 'Rex instance mismatch' 65
  rex_sessions="$("$rex_path" -S "$rex_server" list --json)"
  jq -e --arg id "$rex_session_id" --arg name 'radio-test' '.sessions | any(.session_id == $id and .label == $name)' <<<"$rex_sessions" >/dev/null || die 'the exact radio-test Rex session tuple was not found' 65
}

run_cli() {
  (cd "$product_root" && "$bun_path" bin/cli.ts "$@")
}

directory_identity() {
  # Bun evaluates this program; shell expansion must remain disabled.
  # shellcheck disable=SC2016
  "$bun_path" -e '
    import { lstatSync } from "node:fs";
    const stats = lstatSync(process.argv[1], { bigint: true });
    if (!stats.isDirectory() || stats.isSymbolicLink()) process.exit(65);
    process.stdout.write(`${stats.dev}:${stats.ino}`);
  ' -- "$1"
}

render_claude_mcp() {
  local actor_id="$1" generation="$2" socket="$3" output="$4"
  jq -n --arg bun "$bun_path" --arg channel "$product_root/bin/claude-channel.ts" --arg db "$run_root/dispatch.db" --arg actor "$actor_id" --arg native "$claude_uuid" --arg generation "$generation" --arg socket "$socket" \
    '{mcpServers:{dispatch_next:{type:"stdio",command:$bun,args:[$channel],env:{DISPATCH_NEXT_DB:$db,DISPATCH_NEXT_ACTOR_ID:$actor,DISPATCH_NEXT_ACTOR_NATIVE_ID:$native,DISPATCH_NEXT_ACTOR_GENERATION:$generation,DISPATCH_NEXT_ACTOR_PROVIDER:"claude",DISPATCH_NEXT_ACTOR_PROFILE:"default",DISPATCH_CLAUDE_CHANNEL_SOCKET:$socket}}}}' >"$output"
  chmod 600 "$output"
}

bootstrap() {
  [[ ! -e "$run_root" ]] || die 'derived runRoot already exists'
  umask 077
  mkdir -m 700 "$run_root"
  run_root_identity="$(directory_identity "$run_root")"
  export DISPATCH_NEXT_DB="$run_root/dispatch.db"

  station_json="$(run_cli station ensure --name "$station_name")"
  station_id="$(jq -er '.id' <<<"$station_json")"
  claude_registration="$(run_cli agent register --station-id "$station_id" --provider claude --profile-key default --native-session-id "$claude_uuid" --alias "$claude_alias")"
  codex_registration="$(run_cli agent register --station-id "$station_id" --provider codex --profile-key default --native-session-id "$codex_uuid" --alias "$codex_alias")"

  jq -n --arg productRoot "$product_root" --arg expectedCommit "$expected_commit" --arg database "$DISPATCH_NEXT_DB" --arg runRoot "$run_root" --arg runRootIdentity "$run_root_identity" --arg rexServer "$rex_server" --arg rexServerLabel "$rex_server_label" --arg rexInstanceId "$rex_instance_id" --arg rexSessionId "$rex_session_id" --arg rexSessionName 'radio-test' --argjson station "$station_json" --argjson claude "$claude_registration" --argjson codex "$codex_registration" \
    '{productRoot:$productRoot,expectedCommit:$expectedCommit,database:$database,runRoot:$runRoot,runRootIdentity:$runRootIdentity,rex:{server:$rexServer,serverLabel:$rexServerLabel,instanceId:$rexInstanceId,sessionId:$rexSessionId,sessionName:$rexSessionName},station:$station,claude:{registration:$claude},codex:{registration:$codex}}' >"$run_root/bootstrap.json"

  cp "$script_dir/claude-settings.template.json" "$run_root/claude-settings.json"
  cp "$script_dir/claude-launch.sh" "$script_dir/codex-launch.sh" "$run_root/"
  chmod 600 "$run_root/bootstrap.json" "$run_root/dispatch.db" "$run_root/claude-settings.json" "$run_root/claude-launch.sh" "$run_root/codex-launch.sh"
  printf 'Prepared isolated registration receipt: %s\n' "$run_root/bootstrap.json"
  printf 'Next: launch one owner in the exact radio-test session, record its full tuple, then run authorize.\n'
}

authorize() {
  local runtime_path="$1" provider expected_generation binding_generation block_id window_id process_pid block_inventory process_json actor_id native_id socket
  [[ -d "$run_root" && ! -L "$run_root" && "$(realpath "$run_root")" == "$run_root" ]] || die 'run root is missing, replaced, or a symlink'
  [[ -f "$run_root/bootstrap.json" && ! -L "$run_root/bootstrap.json" ]] || die 'bootstrap receipt is missing or replaced by a symlink'
  [[ "$(jq -er '.runRoot' "$run_root/bootstrap.json")" == "$run_root" ]] || die 'bootstrap receipt run-root mismatch' 65
  [[ "$(jq -er '.runRootIdentity' "$run_root/bootstrap.json")" == "$(directory_identity "$run_root")" ]] || die 'run root directory identity changed after bootstrap' 65
  jq -e \
    --arg productRoot "$product_root" \
    --arg expectedCommit "$expected_commit" \
    --arg rexServer "$rex_server" \
    --arg rexServerLabel "$rex_server_label" \
    --arg rexInstanceId "$rex_instance_id" \
    --arg rexSessionId "$rex_session_id" \
    --arg rexSessionName "$rex_session_name" \
    '.productRoot == $productRoot and
     .expectedCommit == $expectedCommit and
     .rex.server == $rexServer and
     .rex.serverLabel == $rexServerLabel and
     .rex.instanceId == $rexInstanceId and
     .rex.sessionId == $rexSessionId and
     .rex.sessionName == $rexSessionName' \
    "$run_root/bootstrap.json" >/dev/null || die 'current source or Rex tuple differs from bootstrap receipt' 65
  [[ "$runtime_path" == /* && -f "$runtime_path" && ! -L "$runtime_path" ]] || die 'runtime inputs must be an absolute, regular, non-symlink file'
  runtime_path="$(realpath "$runtime_path")"
  provider="$(jq -er '.provider | select(. == "claude" or . == "codex")' "$runtime_path")"
  expected_generation="$(jq -er '.expectedGeneration | numbers | select(. >= 0 and floor == .)' "$runtime_path")"
  binding_generation="$(jq -er '.bindingGeneration | numbers | select(. > 0 and floor == .)' "$runtime_path")"
  [[ "$binding_generation" -eq $((expected_generation + 1)) ]] || die 'bindingGeneration must equal expectedGeneration + 1'
  [[ "$expected_generation" -eq 0 && "$binding_generation" -eq 1 ]] || die 'authorize helper is intentionally limited to initial generation 1; perform reviewed renewals explicitly'
  block_id="$(jq -er '.blockId | strings | select(startswith("block:"))' "$runtime_path")"
  window_id="$(jq -er '.windowId | strings | select(startswith("window:"))' "$runtime_path")"
  process_pid="$(jq -er '.processPid | numbers | select(. > 0 and floor == .)' "$runtime_path")"

  block_inventory="$("$rex_path" -S "$rex_server" block list -s "$rex_session_id" --json)"
  jq -e --arg block "$block_id" --arg window "$window_id" '.blocks | any(.block_id == $block and .window_id == $window)' <<<"$block_inventory" >/dev/null || die 'Rex block/window tuple mismatch' 65
  process_json="$("$rex_path" -S "$rex_server" block call -s "$rex_session_id" -b "$block_id" process)"
  [[ "$(jq -er '.child.pid' <<<"$process_json")" -eq "$process_pid" ]] || die 'Rex process PID mismatch' 65
  [[ "$(realpath "$(jq -er '.child.cwd' <<<"$process_json")")" == "$run_root" ]] || die 'Rex process cwd is not the private run root' 65

  export DISPATCH_NEXT_DB="$run_root/dispatch.db"
  actor_id="$(jq -er --arg p "$provider" '.[$p].registration.canonicalConversationId' "$run_root/bootstrap.json")"
  native_id="$(jq -er --arg p "$provider" '.[$p].nativeSessionId' "$inputs_path")"
  [[ ! -e "$run_root/launch-${provider}.go" ]] || die 'provider launch gate already exists; refusing reuse' 65
  if [[ "$provider" == 'claude' ]]; then
    socket="$run_root/claude-generation-${binding_generation}.sock"
    [[ ! -e "$socket" ]] || die 'fresh Claude socket path already exists'
    render_claude_mcp "$actor_id" "$binding_generation" "$socket" "$run_root/claude-mcp.json"
  fi

  run_cli agent authorize --canonical-conversation-id "$actor_id" --station-id "$(jq -er '.station.id' "$run_root/bootstrap.json")" --provider "$provider" --profile-key default --native-session-id "$native_id" --expected-generation "$expected_generation" --operator-reference "dis105:fixture:${provider}:generation:${binding_generation}" --process-pid "$process_pid" --rex-block-id "$block_id" --rex-instance-id "$rex_instance_id" --rex-server "$rex_server_label" --rex-session-id "$rex_session_id" --confirm >"$run_root/authorization-${provider}-generation-${binding_generation}.json"
  chmod 600 "$run_root/authorization-${provider}-generation-${binding_generation}.json"
  : >"$run_root/launch-${provider}.go"
  chmod 600 "$run_root/launch-${provider}.go"
  printf 'Authorized %s generation %s and opened its launch gate.\n' "$provider" "$binding_generation"
}

if [[ "${1:-}" != 'bootstrap' && "${1:-}" != 'authorize' ]]; then
  usage
  exit 0
fi
require_execute
require_commands
[[ -n "${2:-}" ]] || die 'private inputs path is required'
load_inputs "$2"

case "$1" in
  bootstrap) bootstrap ;;
  authorize)
    [[ -n "${3:-}" ]] || die 'runtime inputs path is required'
    authorize "$3"
    ;;
esac
