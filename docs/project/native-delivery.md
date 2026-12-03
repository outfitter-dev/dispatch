# Native provider delivery

DIS-103 and DIS-104 add CLI-only provider submission for messages already
admitted with `request_delivery`. `message.deliver` selects Codex or Claude from
the provider frozen on the message. It targets the exact conversation, profile,
station, authority, and binding generation recorded at admission. It does not
discover sessions, change authority, address another station, or expose provider
selection or transport paths to model input.

## Operator workflow

Configure the trusted provider transport outside the authored trail input.
Codex defaults to the `codex` resolved on `PATH`; an absolute override is useful
for a pinned local installation or test fixture. Claude requires an absolute
path to the private actor-bound channel socket:

```sh
export DISPATCH_CODEX_PATH=/absolute/path/to/codex
# Required only when the frozen recipient provider is Claude:
export DISPATCH_CLAUDE_CHANNEL_SOCKET=/private/dispatch-next/channel.sock
bun bin/cli.ts message deliver \
  --actor-id rs_EXACT_MESSAGE_OWNER_ID \
  --operator-reference local/native-delivery \
  --message-id EXACT_MESSAGE_ID \
  --idempotency-key delivery-001 \
  --local-station-id st_EXACT_LOCAL_STATION_ID
```

The acting actor must be the message sender or recipient. The message must have
requested delivery, belong to the selected local station, target Codex's
or Claude's `default` profile, and retain a current `manage` binding for the
exact native identity and generation captured at admission. A Claude native
identity must also be a UUID accepted by the channel protocol. These checks
happen before attempt reservation or provider I/O. Missing, empty, or relative
Claude socket configuration is also rejected before reserving a new attempt.
Provider and transport selection are intentionally absent from CLI/model input.

The operation reserves an idempotent provider-scoped attempt, marks it
`submitting`, and then invokes either `codex queue --thread ... --message ...`
without a shell or the private Claude Unix-socket bridge. Repeating the same
delivery idempotency key returns the existing attempt instead of submitting
again. This remains true for accepted, unknown, or interrupted attempts if the
local transport configuration is later removed. A held `reserved` attempt must
pass current configuration and the store's exact-target claim before it can
resume.

## Experimental Claude channel

Claude delivery requires `bin/claude-channel.ts` to be configured as the MCP
server for the exact managed owner. Its trusted environment must contain
`DISPATCH_NEXT_DB`, `DISPATCH_CLAUDE_CHANNEL_SOCKET`, and the exact
`DISPATCH_NEXT_ACTOR_ID`, `DISPATCH_NEXT_ACTOR_NATIVE_ID`,
`DISPATCH_NEXT_ACTOR_GENERATION`, `DISPATCH_NEXT_ACTOR_PROVIDER=claude`, and
`DISPATCH_NEXT_ACTOR_PROFILE=default` values. The channel revalidates that bound
owner before startup and delivery. Before publishing any notification, it also
requires an existing `submitting` attempt in the same durable inbox store. The
attempt scope, Claude provider, default profile, owner, native UUID, generation,
and canonical content rendered from the stored message must all match the
request. Unknown, reserved, completed, or tampered requests are rejected before
native notification. The channel then commits one immutable notification claim
for that attempt before calling the external MCP notification. Concurrent,
sequential, reopened-store, and restarted-server replays cannot claim again and
are rejected without another notification. The claim remains durable if the
native notification throws because delivery may already have occurred.

Databases upgraded with a pre-existing Claude `submitting` attempt record a
`legacy_unresolved` hold instead of granting its first post-upgrade request a
new claim. `attempt show` exposes the hold or actual-dispatch kind, timestamp,
and scope without treating either as read or ACK evidence.

Use a private `0700` directory and a fresh socket filename scoped to the owner
generation and launch, for example
`/private/dispatch-next/OWNER/generation-N-LAUNCH.sock`. Normal stdin EOF,
SIGINT, and SIGTERM remove the process-owned socket automatically. SIGKILL or a
host crash cannot run cleanup, so startup reports a socket conflict and leaves
the existing path untouched. Do not unlink an unverified path: configure a new
private socket filename, update the trusted local channel configuration, and
start the same exact owner binding there. This also preserves a live unrelated
owner if the apparent conflict is not stale.

Claude Code must also be launched with Channels explicitly enabled for that
configured server, using its development-only native channel option:

```text
--dangerously-load-development-channels server:YOUR_CONFIGURED_SERVER_NAME
```

Without both the actor-bound environment and that explicit native enablement,
the route is unavailable. This is an experimental local-development channel,
not an approved or installed production Claude plugin. The MCP channel carries
the actor inbox tools, while `message.deliver` itself remains CLI-only.

## Receipts and recovery

An exact Codex queue receipt or Claude HTTP 202 response records
`accepted_pending`. This proves only that the selected native transport accepted
the message for the frozen owner. It does not prove that the recipient read it,
acknowledged it, accepted responsibility, or completed work. Those remain
separate durable facts recorded through the actor-bound MCP surface.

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

The automated process proofs use a disposable Codex executable and an owned
private Unix-socket bridge. They prove CLI routing, exact-target request
transport, durable state transitions, idempotency, pre-I/O authority and
configuration checks, and MCP exclusion. They do **not** prove a live installed
provider version, native consumption, busy-owner behavior, or recipient ACK.
The earlier
[bounded native provider probe](proofs/2026-10-26-native-provider-probe.md)
and [Claude native-channel proof](proofs/2026-10-26-claude-native-channel.md)
record separate live experiments. The later
[complete local exchange proof](proofs/2026-10-27-local-exchange.md) qualifies
public CLI delivery with actual native actor-MCP read/ACK/reply, durable one-shot
Claude notification claims, busy Codex consumption, and isolated recovery and
cleanup. It records exact source/version pins and distinguishes synthetic lost
results from actual native consumption. The accompanying
[opt-in fixture](../../fixtures/local-exchange/README.md) is an operator runbook;
every new run still requires exact target ownership and fresh preflight.
