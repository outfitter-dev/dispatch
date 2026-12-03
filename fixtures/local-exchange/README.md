# DIS-105 opt-in native-delivery fixture

This is a minimum complete operator fixture for qualifying Dispatch Next's local Claude channel and Codex native queue. It is inert by default and is not a production installer, service, or one-click test.

The operator retains every authority-bearing decision: source pin, disposable native UUIDs, exact Rex server/session, full runtime tuple, launch approval, recipient prompts, reconciliation evidence, and cleanup.

## Hard boundaries

- Use only a dedicated Rex session named exactly `radio-test`. There is no default session, fuzzy lookup, recent-session selection, or label-only block cleanup.
- Use synthetic messages and disposable provider conversations. Never target a user-owned conversation.
- Use a clean checkout at the exact `expectedCommit` in the input file.
- `artifactRoot` must be an existing non-symlink directory. `run.sh` derives one new private directory from `outputName`; callers cannot supply an arbitrary output path or escape the provided root.
- Do not change authentication, global provider settings, hooks, services, or shared processes.
- Queue/channel acceptance is not read or ACK evidence. Require actor-bound MCP facts from the addressed recipient.

## Files

- `inputs.example.json` — source pin, private output parent, exact Rex tuple, executables, and verified disposable native UUIDs.
- `runtime.example.json` — block, window, PID, and generation tuple captured after launching one gated owner.
- `claude-settings.template.json` — minimal private settings consumed by bootstrap. `claude-mcp.template.json` is an illustrative environment shape; `run.sh` renders the same fields directly with validated values rather than performing string substitution on that file.
- `synthetic-codex-lost.sh` / `synthetic-codex-block.sh` — labeled injected transport producers for unknown and interrupted-ledger qualification only.
- `run.sh` — inert bootstrap and exact-tuple authorization helper.
- `claude-launch.sh` / `codex-launch.sh` — the provider flags used by the qualified run; both wait for authorization gates.
- `verify-receipts.ts` — read-only offline assertions for a completed evidence directory.
- `PROOF.md` — sanitized result from the completed reference run.

## 1. Prepare inputs and bootstrap

Copy `inputs.example.json` to a private `0600` file and replace every placeholder.

### Independent native-ID creation and verification

Do this before bootstrap in a separate private discovery directory. Never use the most recent session, a process scan, or a transcript filename as identity.

- Claude: generate a new UUID yourself, start one disposable Claude process with `--session-id "$CLAUDE_NATIVE_ID"`, and record that exact supplied UUID alongside its Rex block/window/PID/cwd. Exit it, then verify `claude --resume "$CLAUDE_NATIVE_ID"` reopens that same synthetic transcript.
- Codex: start one disposable `codex exec --json` bootstrap in `radio-test` and retain its JSONL. Extract the `thread.started` thread ID from that process's own output, then verify `codex resume "$CODEX_NATIVE_ID"` reopens the same synthetic thread. Do not select an ID from `resume --last` or by recency.

Example Codex discovery command, still scoped to `radio-test` and a private discovery cwd:

```sh
"$REX_PATH" -S "$REX_SERVER" run \
  -s "$REX_SESSION_ID" -c "$DISCOVERY_ROOT" \
  --label dis105-codex-id-discovery --keep-open --focus=false --json -- \
  "$CODEX_PATH" exec --json -a never -s read-only -C "$DISCOVERY_ROOT" \
  'Reply exactly DIS105 CODEX ID BOOTSTRAP.'
```

Capture that exact block's output and extract only its own `thread.started` ID. The fixture never performs this discovery automatically because identity selection is an operator evidence decision.

The default invocation is inert:

```sh
./run.sh
```

After reviewing the inputs:

```sh
chmod 600 /absolute/private-inputs.json
DIS105_EXECUTE=1 ./run.sh bootstrap /absolute/private-inputs.json
```

Bootstrap verifies the exact clean commit, Rex instance, and the exact `radio-test` session ID/name pair. It creates a `0700` run directory, station, database, and provider registrations through public CLI contracts. It does not authorize, launch, deliver, reconcile, or clean up a provider.

Export the receipt fields for subsequent commands:

```sh
export RUN_ROOT=/absolute/artifact-root/run-...
export PRODUCT_ROOT=/absolute/path/to/dispatch-next-checkout
export PRIVATE_INPUTS=/absolute/private-inputs.json
export DISPATCH_NEXT_DB="$RUN_ROOT/dispatch.db"
export BUN_PATH=/absolute/path/to/bun
export REX_PATH=/absolute/path/to/rex
export REX_SERVER='unix:///absolute/path/to/rex/server.sock'
export REX_SESSION_ID='session:exact-radio-test-id'
export REX_INSTANCE_ID="$(jq -er '.rex.instanceId' "$PRIVATE_INPUTS")"
export REX_SERVER_LABEL="$(jq -er '.rex.serverLabel' "$PRIVATE_INPUTS")"
export STATION_ID="$(jq -er '.station.id' "$RUN_ROOT/bootstrap.json")"
export CLAUDE_ACTOR_ID="$(jq -er '.claude.registration.canonicalConversationId' "$RUN_ROOT/bootstrap.json")"
export CODEX_ACTOR_ID="$(jq -er '.codex.registration.canonicalConversationId' "$RUN_ROOT/bootstrap.json")"
```

## 2. Launch a gated Claude owner and authorize the full tuple

The launch helper waits until authorization creates `launch-claude.go`. Start it in the exact session and private cwd:

```sh
export CLAUDE_PATH=/absolute/path/to/claude
export CLAUDE_NATIVE_ID=00000000-0000-4000-8000-000000000001
export CLAUDE_OWNER_NAME=dis105-fixture-claude-generation-1
export MCP_CONFIG="$RUN_ROOT/claude-mcp.json"
export PRIVATE_SETTINGS="$RUN_ROOT/claude-settings.json"
export LAUNCH_GATE="$RUN_ROOT/launch-claude.go"

"$REX_PATH" -S "$REX_SERVER" run \
  -s "$REX_SESSION_ID" \
  -c "$RUN_ROOT" \
  --label dis105-fixture-claude-gen1 \
  --keep-open --focus=false --json -- \
  /bin/bash "$RUN_ROOT/claude-launch.sh"
```

Read back the returned block/window and the waiting process:

```sh
"$REX_PATH" -S "$REX_SERVER" block list -s "$REX_SESSION_ID" --json
"$REX_PATH" -S "$REX_SERVER" block call -s "$REX_SESSION_ID" -b block:EXACT process
```

Copy `runtime.example.json` to a private file with provider `claude`, expected generation 0, binding generation 1, and those exact block/window/PID values. Then authorize:

```sh
DIS105_EXECUTE=1 ./run.sh authorize \
  /absolute/private-inputs.json \
  /absolute/claude-runtime.json
```

Authorization rechecks server instance, session ID/name, block/window, PID, cwd, clean source pin, and fresh socket path. It renders the actor-bound MCP environment, records the full binding tuple through `agent authorize`, then opens the launch gate. Confirm the child PID is unchanged after the shell `exec`s Claude and that the socket is mode `0600` beneath `RUN_ROOT`.

Codex follows the same authorization pattern. This is the concrete gated launch used by the fixture:

```sh
export CODEX_PATH=/absolute/path/to/codex
export CODEX_NATIVE_ID=00000000-0000-4000-8000-000000000002
export BUN_PATH=/absolute/path/to/bun
export PRODUCT_ROOT=/absolute/path/to/dispatch-next-checkout
export RUN_ROOT=/absolute/artifact-root/run-...
export DATABASE="$RUN_ROOT/dispatch.db"
export ACTOR_ID="$CODEX_ACTOR_ID"
export ACTOR_GENERATION=1
export LAUNCH_GATE="$RUN_ROOT/launch-codex.go"

"$REX_PATH" -S "$REX_SERVER" run \
  -s "$REX_SESSION_ID" \
  -c "$RUN_ROOT" \
  --label dis105-fixture-codex-gen1 \
  --keep-open --focus=false --json -- \
  /bin/bash "$RUN_ROOT/codex-launch.sh"
```

`codex-launch.sh` executes the exact native command: `codex resume --no-alt-screen -a never -s read-only -C "$RUN_ROOT"`, with one explicit actor-bound Dispatch MCP command, database, actor ID, native UUID, generation, provider, and profile. Record the waiting shell's block/window/PID in a `codex` runtime JSON, run `run.sh authorize`, and only then let the launch gate open.

## 3. Public correspondence and delivery

Send a synthetic request from Claude to Codex:

```sh
cd "$PRODUCT_ROOT"
"$BUN_PATH" bin/cli.ts message send \
  --actor-id "$CLAUDE_ACTOR_ID" \
  --recipient-reference dis105-codex \
  --recipient-provider codex \
  --activation request_delivery \
  --idempotency-key fixture-c2x-message-v1 \
  --body 'Synthetic fixture request: read, ACK, and reply through Dispatch MCP.' \
  --operator-reference fixture:c2x:send >"$RUN_ROOT/c2x-send.json"

MESSAGE_ID="$(jq -er '.message.id' "$RUN_ROOT/c2x-send.json")"
export DISPATCH_CODEX_PATH=/absolute/path/to/codex
"$BUN_PATH" bin/cli.ts message deliver \
  --actor-id "$CLAUDE_ACTOR_ID" \
  --message-id "$MESSAGE_ID" \
  --local-station-id "$STATION_ID" \
  --idempotency-key fixture-c2x-delivery-v1 \
  --operator-reference fixture:c2x:deliver >"$RUN_ROOT/c2x-deliver.json"
```

Repeat both commands with identical inputs. Require the same message, attempt, and receipt IDs and exactly one row for each idempotency scope.

For Claude delivery, send from `CODEX_ACTOR_ID`, then set only the trusted socket configuration and invoke the same public delivery trail:

```sh
"$BUN_PATH" bin/cli.ts message send \
  --actor-id "$CODEX_ACTOR_ID" \
  --recipient-reference dis105-claude \
  --recipient-provider claude \
  --activation request_delivery \
  --idempotency-key fixture-x2c-message-v1 \
  --body 'Synthetic fixture request: read, ACK, and reply through Dispatch MCP.' \
  --operator-reference fixture:x2c:send >"$RUN_ROOT/x2c-send.json"

CLAUDE_MESSAGE_ID="$(jq -er '.message.id' "$RUN_ROOT/x2c-send.json")"
export DISPATCH_CLAUDE_CHANNEL_SOCKET="$RUN_ROOT/claude-generation-1.sock"
"$BUN_PATH" bin/cli.ts message deliver \
  --actor-id "$CODEX_ACTOR_ID" \
  --message-id "$CLAUDE_MESSAGE_ID" \
  --local-station-id "$STATION_ID" \
  --idempotency-key fixture-x2c-delivery-v1 \
  --operator-reference fixture:x2c:deliver >"$RUN_ROOT/x2c-deliver.json"
```

## 4. Require recipient MCP evidence

In the addressed recipient, explicitly authorize only these actor-bound MCP calls for the exact delivered message:

```text
message.show({ messageId })
message.read({ messageId })
message.ack({ messageId })
message.reply({
  messageId,
  activation: "request_delivery",
  idempotencyKey: "fixture-native-reply-v1",
  body: "Synthetic fixture ACK reply"
})
```

Capture the returned read fact, ACK fact, reply fact, and reply message IDs. Receiving a channel event or Codex queue receipt is not sufficient.

Reopen the store and inspect the attempt through the public CLI:

```sh
"$BUN_PATH" bin/cli.ts attempt show \
  --actor-id "$CODEX_ACTOR_ID" \
  --attempt-id "$(jq -er '.id' "$RUN_ROOT/x2c-deliver.json")" \
  --operator-reference fixture:attempt:show
```

For a fresh Claude submission, require exactly one `actual_dispatch` claim. Exact raw replay after acceptance must be rejected with no new claim or native notification. Do not mutate the attempt to manufacture a live race.

## 5. Recovery commands

Only reconcile from real evidence. An ambiguous attempt stays held until an operator records what was actually established:

```sh
"$BUN_PATH" bin/cli.ts attempt reconcile \
  --actor-id "$SENDER_ACTOR_ID" \
  --attempt-id "$ATTEMPT_ID" \
  --result unknown \
  --operator-reference fixture:reconcile:unknown
```

### Synthetic lost-result hold

This uses the labeled fake producer, not Codex. Start from a new synthetic message and count producer invocations:

```sh
export FIXTURE_ROOT=/absolute/path/to/dis105-fixture
export SYNTHETIC_COUNTER="$RUN_ROOT/synthetic-lost-count.txt"
printf '0\n' >"$SYNTHETIC_COUNTER"
export DISPATCH_CODEX_PATH="$FIXTURE_ROOT/synthetic-codex-lost.sh"

"$BUN_PATH" bin/cli.ts message send \
  --actor-id "$CLAUDE_ACTOR_ID" --recipient-reference dis105-codex \
  --recipient-provider codex --activation request_delivery \
  --idempotency-key fixture-synthetic-lost-message-v1 \
  --body 'Synthetic lost-result ledger fixture.' \
  --operator-reference fixture:synthetic-lost:send >"$RUN_ROOT/synthetic-lost-message.json"
LOST_MESSAGE_ID="$(jq -er '.message.id' "$RUN_ROOT/synthetic-lost-message.json")"

"$BUN_PATH" bin/cli.ts message deliver \
  --actor-id "$CLAUDE_ACTOR_ID" --message-id "$LOST_MESSAGE_ID" \
  --local-station-id "$STATION_ID" \
  --idempotency-key fixture-synthetic-lost-delivery-v1 \
  --operator-reference fixture:synthetic-lost:first >"$RUN_ROOT/synthetic-lost-first.json"
[[ "$(<"$SYNTHETIC_COUNTER")" == 1 ]]

# Exact duplicate: same attempt/state and counter still 1.
"$BUN_PATH" bin/cli.ts message deliver \
  --actor-id "$CLAUDE_ACTOR_ID" --message-id "$LOST_MESSAGE_ID" \
  --local-station-id "$STATION_ID" \
  --idempotency-key fixture-synthetic-lost-delivery-v1 \
  --operator-reference fixture:synthetic-lost:duplicate >"$RUN_ROOT/synthetic-lost-duplicate.json"
[[ "$(jq -r '.id' "$RUN_ROOT/synthetic-lost-first.json")" == "$(jq -r '.id' "$RUN_ROOT/synthetic-lost-duplicate.json")" ]]
[[ "$(jq -r '.status' "$RUN_ROOT/synthetic-lost-duplicate.json")" == unknown ]]
[[ "$(<"$SYNTHETIC_COUNTER")" == 1 ]]

LOST_ATTEMPT_ID="$(jq -er '.id' "$RUN_ROOT/synthetic-lost-first.json")"
"$BUN_PATH" bin/cli.ts attempt reconcile --actor-id "$CLAUDE_ACTOR_ID" \
  --attempt-id "$LOST_ATTEMPT_ID" --result unknown \
  --operator-reference fixture:synthetic-lost:reconcile
"$BUN_PATH" bin/cli.ts attempt show --actor-id "$CLAUDE_ACTOR_ID" \
  --attempt-id "$LOST_ATTEMPT_ID" \
  --operator-reference fixture:synthetic-lost:reopen
```

### Synthetic interrupted-submission hold

Send a second new synthetic message. Run delivery in a new exactly recorded Rex block with the blocking producer, wait until its counter records one call, then close only that block to simulate process interruption:

```sh
export SYNTHETIC_COUNTER="$RUN_ROOT/synthetic-block-invocations.txt"
: >"$SYNTHETIC_COUNTER"
export DISPATCH_CODEX_PATH="$FIXTURE_ROOT/synthetic-codex-block.sh"
"$BUN_PATH" bin/cli.ts message send \
  --actor-id "$CLAUDE_ACTOR_ID" --recipient-reference dis105-codex \
  --recipient-provider codex --activation request_delivery \
  --idempotency-key fixture-synthetic-interrupted-message-v1 \
  --body 'Synthetic interrupted-submission ledger fixture.' \
  --operator-reference fixture:synthetic-interrupted:send >"$RUN_ROOT/synthetic-interrupted-message.json"
INTERRUPTED_MESSAGE_ID="$(jq -er '.message.id' "$RUN_ROOT/synthetic-interrupted-message.json")"

"$REX_PATH" -S "$REX_SERVER" run -s "$REX_SESSION_ID" -c "$PRODUCT_ROOT" \
  --label dis105-synthetic-interrupted --keep-open --focus=false --json -- \
  /usr/bin/env DISPATCH_NEXT_DB="$DISPATCH_NEXT_DB" \
  DISPATCH_CODEX_PATH="$DISPATCH_CODEX_PATH" \
  SYNTHETIC_COUNTER="$SYNTHETIC_COUNTER" \
  "$BUN_PATH" bin/cli.ts message deliver \
  --actor-id "$CLAUDE_ACTOR_ID" --message-id "$INTERRUPTED_MESSAGE_ID" \
  --local-station-id "$STATION_ID" \
  --idempotency-key fixture-synthetic-interrupted-delivery-v1 \
  --operator-reference fixture:synthetic-interrupted:first

# After the counter has exactly one line, capture process state and close the
# exact returned SYNTHETIC_BLOCK_ID. Never close by label.
"$REX_PATH" -S "$REX_SERVER" block call -s "$REX_SESSION_ID" -b "$SYNTHETIC_BLOCK_ID" process
"$REX_PATH" -S "$REX_SERVER" block close -s "$REX_SESSION_ID" "$SYNTHETIC_BLOCK_ID"

# Reopen through a new CLI process and invoke the identical delivery key.
# Require status submitting, the same attempt ID, and an unchanged one-line
# counter before recording explicit unknown reconciliation.
"$BUN_PATH" bin/cli.ts message deliver \
  --actor-id "$CLAUDE_ACTOR_ID" --message-id "$INTERRUPTED_MESSAGE_ID" \
  --local-station-id "$STATION_ID" \
  --idempotency-key fixture-synthetic-interrupted-delivery-v1 \
  --operator-reference fixture:synthetic-interrupted:duplicate >"$RUN_ROOT/synthetic-interrupted-duplicate.json"
[[ "$(wc -l <"$SYNTHETIC_COUNTER" | tr -d ' ')" == 1 ]]
INTERRUPTED_ATTEMPT_ID="$(jq -er '.id' "$RUN_ROOT/synthetic-interrupted-duplicate.json")"
[[ "$(jq -r '.status' "$RUN_ROOT/synthetic-interrupted-duplicate.json")" == submitting ]]
"$BUN_PATH" bin/cli.ts attempt reconcile --actor-id "$CLAUDE_ACTOR_ID" \
  --attempt-id "$INTERRUPTED_ATTEMPT_ID" --result unknown \
  --operator-reference fixture:synthetic-interrupted:reconcile
```

### Stale frozen generation

While Claude generation 1 is current, admit a new message to it but do not deliver. Confirm `message attempts` is empty. Re-read the existing disposable Claude owner's exact process/block tuple and renew that same association to generation 2. This fences the old message and the generation-1 actor MCP. The stale-message check needs no new native launch or generation-2 channel: it must fail before attempting transport. Do this after all recipient consumption checks, then exit the fenced generation-1 owner during cleanup. The helper refuses renewals; use the explicit public authorization below:

```sh
"$BUN_PATH" bin/cli.ts message send \
  --actor-id "$CODEX_ACTOR_ID" --recipient-reference dis105-claude \
  --recipient-provider claude --activation request_delivery \
  --idempotency-key fixture-stale-gen1-message-v1 \
  --body 'Synthetic frozen-generation fixture; provider must not receive it after renewal.' \
  --operator-reference fixture:stale-gen1:send >"$RUN_ROOT/stale-gen1-message.json"
FROZEN_GEN1_MESSAGE_ID="$(jq -er '.message.id' "$RUN_ROOT/stale-gen1-message.json")"
"$BUN_PATH" bin/cli.ts message attempts --actor-id "$CODEX_ACTOR_ID" \
  --message-id "$FROZEN_GEN1_MESSAGE_ID" \
  --operator-reference fixture:stale-gen1:before >"$RUN_ROOT/stale-gen1-before.json"
[[ "$(jq '.attempts | length' "$RUN_ROOT/stale-gen1-before.json")" == 0 ]]

CLAUDE_BLOCK_ID="$(jq -er '.blockId' /absolute/claude-runtime.json)"
"$REX_PATH" -S "$REX_SERVER" block call -s "$REX_SESSION_ID" \
  -b "$CLAUDE_BLOCK_ID" process >"$RUN_ROOT/stale-owner-process.json"
CLAUDE_PID="$(jq -er '.child.pid' "$RUN_ROOT/stale-owner-process.json")"
[[ "$(jq -er '.child.cwd' "$RUN_ROOT/stale-owner-process.json")" == "$RUN_ROOT" ]]

"$BUN_PATH" bin/cli.ts agent authorize \
  --canonical-conversation-id "$CLAUDE_ACTOR_ID" --station-id "$STATION_ID" \
  --provider claude --profile-key default --native-session-id "$CLAUDE_NATIVE_ID" \
  --expected-generation 1 --operator-reference fixture:claude:renew-gen2 \
  --process-pid "$CLAUDE_PID" --rex-block-id "$CLAUDE_BLOCK_ID" \
  --rex-instance-id "$REX_INSTANCE_ID" --rex-server "$REX_SERVER_LABEL" \
  --rex-session-id "$REX_SESSION_ID" --confirm

export DISPATCH_CLAUDE_CHANNEL_SOCKET="$RUN_ROOT/claude-generation-1.sock"
set +e
"$BUN_PATH" bin/cli.ts message deliver \
  --actor-id "$CODEX_ACTOR_ID" --message-id "$FROZEN_GEN1_MESSAGE_ID" \
  --local-station-id "$STATION_ID" \
  --idempotency-key fixture-stale-gen1-delivery-v1 \
  --operator-reference fixture:stale-gen1:deliver
STALE_EXIT=$?
set -e
[[ "$STALE_EXIT" == 3 ]]
"$BUN_PATH" bin/cli.ts message attempts --actor-id "$CODEX_ACTOR_ID" \
  --message-id "$FROZEN_GEN1_MESSAGE_ID" \
  --operator-reference fixture:stale-gen1:after >"$RUN_ROOT/stale-gen1-after.json"
[[ "$(jq '.attempts | length' "$RUN_ROOT/stale-gen1-after.json")" == 0 ]]
```

Re-list attempts and require zero before/after. Compare recipient captures and require zero additional channel notifications.

### Actual busy Codex recipient

This is native evidence, not a fake producer. With the exact bound Codex block idle, send it this operator input through the Rex write API:

```text
Run /bin/sleep 20 using the shell tool. After it returns, reply exactly BUSY INITIAL DONE.
```

While that turn is active, admit and deliver a new addressed Codex message with fresh public CLI idempotency keys:

```sh
"$BUN_PATH" bin/cli.ts message send \
  --actor-id "$CLAUDE_ACTOR_ID" --recipient-reference dis105-codex \
  --recipient-provider codex --activation request_delivery \
  --idempotency-key fixture-busy-message-v1 \
  --body 'Busy fixture: show, read, ACK, and reply through Dispatch MCP.' \
  --operator-reference fixture:busy:send >"$RUN_ROOT/busy-message.json"
BUSY_MESSAGE_ID="$(jq -er '.message.id' "$RUN_ROOT/busy-message.json")"
export DISPATCH_CODEX_PATH="$CODEX_PATH"
"$BUN_PATH" bin/cli.ts message deliver \
  --actor-id "$CLAUDE_ACTOR_ID" --message-id "$BUSY_MESSAGE_ID" \
  --local-station-id "$STATION_ID" \
  --idempotency-key fixture-busy-delivery-v1 \
  --operator-reference fixture:busy:deliver >"$RUN_ROOT/busy-deliver.json"
```

Require one accepted queue receipt. After the sleep turn ends and the queued message starts, explicitly authorize the bound recipient to call `message.show`, `message.read`, `message.ack`, and one idempotent `message.reply` for that exact ID. The proof passes only after those native facts are durable; acceptance during the busy turn alone is insufficient.

Import bounded hook metadata through the public contract, replace the source file to create a generation gap, reopen and inspect degraded health, then import valid later evidence from that same source and require recovery:

```sh
"$BUN_PATH" bin/cli.ts observation import \
  --path "$RUN_ROOT/observation-capture.jsonl" \
  --provider codex --profile default --station local
"$BUN_PATH" bin/cli.ts agent show --id "$CODEX_ACTOR_ID"
```

Injected transport fixtures must be labeled synthetic. A fake producer may qualify unknown/no-resend bookkeeping, but it is not native-provider failure evidence. Busy-recipient claims require an actual provider owner and later native read/ACK facts.

## 6. Exact cleanup

Capture each owned process tuple again. Gracefully exit the provider, verify the child exited, and close only the exact recorded block ID:

```sh
"$REX_PATH" -S "$REX_SERVER" block call -s "$REX_SESSION_ID" -b "$BLOCK_ID" process
"$REX_PATH" -S "$REX_SERVER" block close -s "$REX_SESSION_ID" "$BLOCK_ID"
```

Never close the shared `radio-test` session or a label-only match. Require:

- every owned PID exited;
- every owned socket disappeared;
- protected pre-existing blocks remain;
- global settings hashes match preflight;
- database integrity is `ok`;
- all artifact directories are `0700` and regular files are `0600`.

Generate a final manifest and checksums, then run the offline verifier:

```sh
"$BUN_PATH" ./verify-receipts.ts /absolute/completed-run-root
```

The verifier is read-only and intentionally validates the completed reference run's `FINAL-MANIFEST.json` and evidence layout. A new operator run does not automatically produce those exact proof files; assemble its receipts into the same documented layout before using this checker, or adapt a copied checker as an explicitly reviewed fixture change. It checks final IDs, one claim, duplicate holds, synthetic unknown/interrupted evidence, gap/recovery, busy native facts, cleanup, modes, sockets, settings integrity, and retained stable checksums. After every checksum path is confirmed to remain within the run root, only the top-level `dispatch.db-shm` and `dispatch.db-wal` bytes are treated as transient because an independent reader may rewrite them; their closeout verification remains in the retained checksum receipt.
