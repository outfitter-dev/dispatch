# Native Codex delivery

DIS-103 adds one CLI-only provider submission path for messages already admitted
with `request_delivery`. It targets the exact Codex conversation, profile,
station, authority, and binding generation frozen on the durable message. It
does not discover sessions, change authority, address another station, or expose
provider controls to model input.

## Operator workflow

Configure the trusted Codex executable outside the authored trail input. The
default is the `codex` resolved on `PATH`; an absolute override is useful for a
pinned local installation or a test fixture:

```sh
export DISPATCH_CODEX_PATH=/absolute/path/to/codex
bun bin/cli.ts message deliver \
  --actor-id rs_EXACT_MESSAGE_OWNER_ID \
  --operator-reference local/native-delivery \
  --message-id EXACT_MESSAGE_ID \
  --idempotency-key delivery-001 \
  --local-station-id st_EXACT_LOCAL_STATION_ID
```

The acting actor must be the message sender or recipient. The message must have
requested delivery, belong to the selected local station, target Codex's
`default` profile, and retain a current `manage` binding for the exact native
UUID and generation captured at admission. These checks happen before provider
I/O. `codexPath` and provider selection are intentionally absent from CLI/model
input.

The operation reserves an idempotent `codex-native-queue` attempt, marks it
`submitting`, and then invokes `codex queue --thread ... --message ...` without a
shell. Repeating the same delivery idempotency key returns the existing attempt
instead of submitting again.

## Receipts and recovery

An exact queue receipt records `accepted_pending`. This proves only that the
native queue accepted the message for the frozen thread. It does not prove that
the recipient read it, acknowledged it, accepted responsibility, or completed
work. Those remain separate durable facts recorded through the actor-bound MCP
surface.

Ambiguous provider results become `unknown`; a process interruption can leave
an attempt durably `submitting`. Both states hold automatic retry. Inspect them
with `message attempts` and `attempt show`, then append operator evidence with
`attempt reconcile`. Dispatch Next never infers non-consumption or resends an
ambiguous attempt automatically. See [durable correspondence](messaging.md) for
the reconciliation and retry-disposition contract.

## Surface and proof boundary

`message.deliver` is present on the CLI only. It is absent from both the ordinary
read-only MCP allowlist and the actor-bound messaging MCP allowlist. Actors can
read and acknowledge a delivered message, but cannot initiate native delivery.

The automated process proof uses a disposable executable that emits the exact
Codex queue receipt grammar. It proves CLI wiring, argument transport, durable
state transitions, idempotency, pre-I/O authority checks, and MCP exclusion. It
does **not** prove a live installed Codex version, queue service availability,
native consumption, busy-owner behavior, or recipient ACK. The earlier
[bounded native provider probe](proofs/2026-10-26-native-provider-probe.md)
records the separate live queue/consumption experiment; an end-to-end proof
through this public contract remains a later gate.
