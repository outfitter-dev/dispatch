# Dispatch Next: a Bun and Trails agent system backed by Rex

Status: accepted project direction, 2026-10-26. The private Dispatch Next repository
now exists, but no application runtime, service install, or migration has been
implemented. This document still contains proposed details that require proof.
Assumes Rex is the terminal workspace.

The repository and local folder were renamed from `rex-radio` to `dispatch-next`
on 2026-10-26. Matt reaffirmed this as a Trails dogfood project. Final product and
CLI names remain open. Radio terminology and `rexr` examples below preserve the
earlier design vocabulary; they are provisional and no CLI is implemented.

## Terminology decision (DIS-160, 2026-12-09)

Prior to cutting over `dispatch-next` to public `outfitter-dev/dispatch`, the
legacy `station` term was retired across SQLite schema (Migration 9: `stations` →
`hosts`, `station_id` → `host_id`), Trails (`host.ensure`), CLI/MCP fields
(`hostId`), environment variables (`DISPATCH_HOST_NAME`, `DISPATCH_HOST_ID`, with
backwards-compatible `DISPATCH_STATION_*` fallbacks), and docs:

- **`host`** (`ho_...`, accepting migrated `st_...` IDs): a machine/node identity
  owning a local Dispatch database, workspace bindings, and native agent sessions.
- **`server`**: the running local Dispatch daemon and HTTP MCP process on a host
  (`dispatch server start|stop|status`).

Detailed current hook research and first collector/inbox acceptance criteria:
[Claude and Codex hook capability map](hook-capability-map.md).

## Product direction

Build a local agent operations service with a human console and an agent API.
Rex supplies terminals, panes, process hosting, and terminal remote access.
The service supplies stable agent identity, an inspectable event history,
attention, addressed messages, and eventually bounded task delegation.

The useful experience: see every participating agent, understand what needs
attention, inspect why its state changed, jump to its Rex pane, send a directed
request, and inspect delivery and response evidence. Human and agent clients
use the same underlying records and operations, with appropriate access scopes.

## Implementation shape

Start as one Bun/TypeScript application with focused modules:

- A Rex adapter consumes `rex events --all --json` and uses the documented CLI
  API for inventory and explicit pane actions. Avoid recreating Rex's wire
  protocol or terminal emulator. Pin the intended server on every operation.
- Claude/Codex adapters ingest supported native hooks and read bounded native
  transcript evidence when needed. Integrate the existing session recorder;
  avoid adding competing sources of identity. Other providers follow later.
- One SQLite database owns event history, current projections, bindings, and
  later message intents/attempts. Use `bun:sqlite`, short synchronous
  transactions, WAL, and schema migrations. JSONL is a stream/export, not a
  second authoritative store.
- A local daemon owns writes and delivery attempts. A private Unix socket
  serves hook/CLI clients; a loopback authenticated endpoint can serve a small
  browser console. Keep filesystem/socket access scoped to the local owner.
- Zod and Trails define shared domain operations for CLI and MCP, following
  the existing Outfitter stack. Start with explicit tool exposure and fixed
  provider modules; no plugin framework is needed.
- A small browser console provides fleet, timeline, and attention views.
  Rex actions provide navigation and focused commands. Rich native Rex blocks
  remain a later option, not a dependency of the first interface.

Bun provides SQLite, subprocess streams, local servers, and standalone binary
packaging. No Rust/Go rewrite is indicated by this workload. Measure hook
startup cost and daemon resource use during the spike rather than promising
performance. A small native ingress helper is a later option only if measured
latency justifies it.

Sources: [Bun SQLite](https://bun.sh/docs/runtime/sqlite),
[subprocesses](https://bun.sh/docs/runtime/child-process),
[servers](https://bun.sh/docs/runtime/http/server),
[executables](https://bun.sh/docs/bundler/executables),
[Rex events](https://www.superlogical.com/rex/docs/reference/events),
[Rex API](https://www.superlogical.com/rex/docs/automate/server-api).

### Scoped permits on local trails

Every local trail declares one permit scope from `src/permits.ts`: `dispatch:local:read`, `dispatch:local:message`, `dispatch:local:runtime` or `dispatch:local:admin`. The `dispatch:local:` prefix keeps local scopes from satisfying hosted scopes such as `dispatch:inventory:read`. Trails rejects a call whose permit lacks the scope, so a trail that runs without one fails with `PermitError`.

Each local surface grants its permit when it builds the trail context. The CLI, the stdio MCP server, the lifecycle channels and the operator HTTP MCP server (after its bearer token checks out) grant all four scopes, so the operator keeps the access they had before scopes existed. An actor MCP process grants only `read` and `message`, which covers the six inbox operations it serves. `__tests__/trail-permits.test.ts` pins the scope of every trail.

Inbound webhooks stay outside Trails `webhook()` for now. The only receiver, the Outpost wake bridge in `src/events/outpost-bridge.ts`, rejects unsigned or stale requests and oversized bodies before buffering, deduplicates by `webhook-id`, and is not mounted by any Dispatch server, while a Trails webhook needs a trail, an HTTP surface that hosts its route, and a `verify` that sees the buffered body.

## Concepts to carry from Dispatch

Inspected local Dispatch main at `74fff0a`, version 0.13.0. It is Python 3.13
with asyncio/Pydantic/aiosqlite, not a Bun implementation to import directly.

1. **Identity has several levels.** Stable logical agent, provider/profile
   binding, native conversation, and current Rex host/instance/block/process
   are separate. Forks create new conversations; they do not silently inherit
   authority or a named program's role. Runtime generation fences stale sends.
2. **Capabilities describe reality.** Observing, reading a transcript, sending,
   waking, steering, resuming, forking, and responding to approvals are distinct.
   Each adapter declares what is supported and what evidence confirms it.
3. **Persist intent before effects.** Freeze message body, recipient binding,
   native destination, and idempotency key before provider I/O. Keep attempt
   outcomes accepted/rejected/unknown. Unknown never triggers blind fallback.
4. **Evidence has separate meanings.** Stored, handed to a provider, included
   in conversation context, explicitly acknowledged, task accepted, and task
   completed are distinct facts, not one universal success ladder.
5. **Observed topology is not management authority.** Discovering an existing
   conversation, pane, or child does not enroll it for control. Managed launch
   and observe-only attachment must remain distinguishable.

Evidence in Dispatch at release commit `74fff0a`:
- [Provider contracts](https://github.com/outfitter-dev/dispatch/blob/74fff0a70fdc5a196f401808fe0e5e3c40044495/src/outfitter/dispatch/core/providers.py#L70-L188)
  cover target identity, prepared requests, outcomes, and capabilities.
- [Delivery](https://github.com/outfitter-dev/dispatch/blob/74fff0a70fdc5a196f401808fe0e5e3c40044495/src/outfitter/dispatch/core/delivery.py#L46)
  defines the reservation/delivery contract.
- [Normalized events](https://github.com/outfitter-dev/dispatch/blob/74fff0a70fdc5a196f401808fe0e5e3c40044495/docs/adrs/0007-normalized-internal-lane-events.md#L17),
  [inbox versus delivery](https://github.com/outfitter-dev/dispatch/blob/74fff0a70fdc5a196f401808fe0e5e3c40044495/docs/adrs/0021-lane-inbox-and-delivery.md#L31),
  and [provider topology](https://github.com/outfitter-dev/dispatch/blob/74fff0a70fdc5a196f401808fe0e5e3c40044495/docs/adrs/0024-provider-thread-topology-is-independent-of-lane-authority.md#L21)
  record the relevant boundaries.
- [The authority ladder](https://github.com/outfitter-dev/dispatch/blob/74fff0a70fdc5a196f401808fe0e5e3c40044495/docs/adrs/0005-lane-authority-capability-ladder.md#L38): separate Codex
  App Server processes could read the same thread without shared live fan-out
  or a safe cross-process writer interlock. A Rex pane lookup cannot solve that.

Do not port the Python surface-generation framework; Trails fills that role.
Do not bring the large store/handler modules, compatibility migrations, Codex
public identity assumptions, scheduler, model catalog, cloud mesh, or approval
engine into the first build. Claude control is proposed in Dispatch; Hermes
durable execution has an unpublished gateway dependency. Their presence in
design documents is not provider parity.

## Reuse from the community

| Source | Borrow |
| --- | --- |
| Herdr | Fleet experience, attention, explicit agent operations, provider capability differences |
| cmux | Inspectable event stream, replay cursors, gap reporting, pane navigation |
| hcom | Directed messages, scoped participation, inbox inspection, subscriptions after basic messaging works |
| rexume | Exact Rex/conversation association and transcript-backed delivery evidence |
| AEP | Existing lifecycle vocabulary and source/correlation semantics; use compatible mappings without claiming protocol conformance prematurely |
| Run Kit / ccmux | Provider-specific hook, transcript, and identity edge cases |
| Dispatch | Frozen targets, durable intent, receipt semantics, ownership, stale-generation fencing |

See [community source inventory](community-research.md).
Reuse permissively licensed code with attribution where appropriate; cmux and
Swiz are design references unless their respective license terms fit the
intended distribution. Do not treat translating source into TypeScript as
removing license obligations.

## Minimal data and behavior

First slice: bindings, events, and current agent state. Store source/native event,
observed and received timestamps, local sequence, exact identities, and bounded
redacted evidence. Update event plus current state atomically before notifying
subscribers. Keep provider transcripts canonical and store references instead
of mirroring all content. Agents see explicitly shared operational facts and
messages; fleet visibility does not grant unrestricted transcript access.

Separate activity (working/waiting/idle/unknown), presence (connected/offline),
and task status. Preserve stale/unknown state when evidence is insufficient.
On Rex stream disconnect, record a gap; reconnect, reconcile an inventory
snapshot, and do not fabricate missing history. Hook ingestion should have a
bounded timeout and report failures without breaking the user's agent session.

Messaging adds durable message and attempt records, exact recipient resolution,
and explicit acknowledgements. Retrying admission with the same key must not
create another message. Provider side effects are not atomically committed with
SQLite; uncertain outcomes require reconciliation before any second attempt.

## Build sequence and proofs

1. **See and inspect.** Two manually started Claude/Codex Rex panes appear with
   correct native identities, current evidence, and a queryable event timeline.
   A browser view shows attention and opens the correct pane. Restarting the
   service preserves history and labels the observation gap. Fork/resume,
   nested agents, stale PID, and Rex restart must not alias identities.
2. **Communicate.** One directed request travels through a supported native
   provider path; the UI distinguishes persistence, provider admission, context
   delivery where provable, and explicit reply. Exercise duplicate send,
   disconnect, busy recipient, stale binding, and unknown outcome. Demonstrate
   one actual Claude/Codex exchange before generalizing provider coverage.
3. **Coordinate work.** Add bounded task assignment/acceptance/result, parent
   relationships, subscriptions, and selected managed launch/resume/fork actions.
   Keep task completion separate from idle state and turn completion.
4. **Extend reach.** Add one provider based on daily need, then remote host
   services and reconnect semantics. Rex remote terminal access does not by
   itself replicate or authorize access to this service's event/message data.

The first product milestone is a trustworthy activity/attention console with
inspectable evidence. The second is a real agent-to-agent exchange. This can
become a Dispatch pivot, but the prototype should stand alone until its value
and provider ownership model are proven.

Related prior design: an external historical Outpost architecture note distinguishes
delivery, acknowledgement, and responsibility, and keeps raw history local:
`research/notes/2026-10-20-outpost-product-spec/architecture.md:41-73` in the
Grid research workspace. It is background evidence rather than a required file
in this repository.
This proposal can later supply its local agent connector; it does not replace
or silently revise that hosted communication proposal.

## Cross-server coordination direction

Matt explicitly wants eventual coordination across Rex servers. Treat this as
an architectural requirement now, with implementation following the local proof.

Rex already supplies named remote targets and remote API/event access. Current
`rex hosts --help` also describes a home-backed shared host directory. These
features supply discovery candidates and terminal navigation, not an application
message bus or replication of the proposed service's database.

The first remote increment can be one service observing multiple explicitly
configured Rex servers. Connect to each with an exact server target, keep its
events/identity separate, and show offline/stale state plus observation gaps.
This does not require a daemon on every host, but local provider hooks and
transcript evidence are unavailable unless a local collector supplies them.

For durable cross-host coordination, run a station service in each participating
machine/account boundary. Each station owns its local database, provider
bindings, authorized operations, and delivery attempts. Stations exchange
addressed messages and selected events; a remote request is authorized and
executed by the recipient's owning station. A station may supervise explicitly
configured Rex servers; station identity and Rex server identity stay separate.

The implemented form is `mini/reviewer`, or `mini/claude/reviewer` when providers
share the alias ([DIS-155](https://linear.app/outfitter/issue/DIS-155)); see
[identity-store.md](identity-store.md). The `:` form below is the earlier plan and
is not parsed.

Model stable station and agent IDs from the first schema. Qualified addresses
use `station:@agent`, such as `studio:@reviewer`; local addresses use `@agent`.
Matt chose `:` as the station separator and `@` as the agent-name prefix.
An optional harness namespace uses `/`: `@claude/trails-reviewer` locally or
`mini:@claude/trails-reviewer` remotely. These addresses are aliases
for stable identities. Resolve/pin binding generation for execution,
preserve message IDs across retransmission, use per-origin event cursors, and
retain correlation/reply IDs. Do not require globally ordered events or shared
SQLite files. An offline station queues correspondence under an explicit policy;
it does not cause automatic task reassignment or imply that local work stopped.

Use the same permitted network where suitable, but do not assume Rex's embedded
Tailscale listener exposes arbitrary Bun services. The station protocol needs
its own authenticated endpoint/connection and scoped peer grants. Rex host
discovery does not automatically enroll a station or grant agent write access.
Keep raw transcripts local unless explicitly shared. This preserves the useful
boundary in Dispatch's proposed ADR-0013 without importing a network mesh now.

Remote acceptance proof: a Studio agent sends one request to a Mini agent;
Mini records and executes it locally; Studio disconnects; Mini continues; after
reconnect, the result and explicit acknowledgement appear once with provenance,
and the console can navigate to the correct remote Rex pane. A lost reply to a
send must not produce duplicate agent work. No remote-host test has been run.

Sources: live `rex hosts --help`,
[Rex remote access](https://www.superlogical.com/rex/docs/linux/remote-access),
and Dispatch's proposed [daemon federation ADR](https://github.com/outfitter-dev/dispatch/blob/74fff0a70fdc5a196f401808fe0e5e3c40044495/docs/adrs/0013-dispatch-mesh-is-daemon-federation.md).

## Inbox, queue, and provider commands

### Agent names and harness namespaces

Matt proposed using names assigned by the tools, qualified by harness when
useful. Address grammar is `[station:]@[harness/]name`. Examples:

- `@trails-reviewer`: local shorthand when uniquely resolvable.
- `@claude/trails-reviewer`: local Claude agent with that name.
- `@codex/trails-reviewer`: local Codex agent with that name.
- `mini:@claude/trails-reviewer`: explicitly qualified remote agent.

An adapter may discover a native name when the provider exposes one, and Radio
may register it as an alias. Explicit Radio names remain available. A display
name is not an immutable provider session ID: preserve exact native IDs and
binding generations behind every alias. A rename updates aliases without
changing stable identity. Duplicate names within a station/harness require
explicit disambiguation; missing harness/station qualifiers never justify
choosing the most recent or currently focused agent. Provider name discovery
must be verified separately for each harness; no uniform support is assumed.

### Durable session identity

Matt wants durable, immutable Radio session IDs with short everyday references.
Proposed implementation: mint a cryptographically random 128-bit canonical ID
once when a conversation is registered. Encode with a lowercase, unambiguous
base32 alphabet and an `rs_` type prefix. Show/use a 12-character abbreviation
where it resolves uniquely; require a longer prefix or full ID on ambiguity.
The short form is a resolver convenience, not a second identity and not a
globally collision-free promise. New records must never retarget an existing
reference silently. Persist canonical IDs in messages, delivery intents, URLs
that require permanent resolution, and cross-station envelopes.

The session ID survives rename, process restart, native resume, and Rex pane
replacement when continuity with the exact conversation is verified. A fork
or genuinely new conversation gets a new ID and an explicit parent relation.
Provider-specific clear/reset behavior must be mapped by the adapter rather
than assuming the same pane means the same conversation. Native conversation
IDs remain attached as provenance/bindings; history, cwd, or recency alone
cannot establish continuity. Names and logical agent roles are separate from
session identity, so one role can have multiple sessions over time.

Canonical IDs are location-independent. Station ownership and active binding
generation remain separate routing facts; a future authorized transfer must
fence the old writer. No automatic migration or concurrent multi-station owner
is implied. ID lookup may locate a session without granting access to it.
An imported session preserves its ID only with verified provenance; an ID
conflict with a different record fails visibly rather than merging histories.

Illustrative CLI (short token is an example, not a registered session):

```sh
rexr send rs_7k3m9q2wx8np "Review the current diff"
```

Bit length, encoding, abbreviation length, and command grammar are proposed
engineering choices, not yet implemented or separately approved decisions.

### Bringing existing conversations into Radio

Matt wants conversations started outside Radio to be registrable and resumable
under Radio. Support this as an onboarding path, using the harness's native
resume mechanism and existing conversation storage.

Proposed UX separates registration from activation:

```sh
rexr import claude <native-session-id> --name trails-reviewer
rexr import codex <native-session-id> --name trails-reviewer
rexr resume rs_7k3m9q2wx8np
```

Import resolves the exact native identity in its station/provider/profile/store
scope, records the source and available cwd/transcript metadata, and assigns a
Radio ID only if the conversation is not already registered. Repeated imports
return the existing mapping. Names are selection conveniences; persisted
bindings always use native IDs. Import does not itself start a turn, terminate
another process, rewrite provider transcripts, or grant remote control.

Resume launches or attaches through the provider's supported path in the
appropriate station/account/workspace, connects Radio instrumentation, and
confirms the actual native conversation ID before enabling queued delivery.
Reuse the existing Radio ID for proven continuation. If the provider creates a
copy/fork, register a new Radio ID with lineage and make the difference visible.

For an already-running conversation, prefer registering/observing its existing
owner and using a supported attach/send capability. If this is unavailable,
require an explicit handoff after the current owner exits. Do not launch a
competing resume process or silently stop a session. Detection can be incomplete;
unknown ownership is not permission to assume exclusive access.

Native resume preserves the context the harness itself can restore. Historical
transcript content may be viewed through bounded provider readers and labeled
as imported history; Radio cannot reconstruct past delivery receipts or claim
it observed earlier activity. Radio inbox integration/bootstrap must be verified
on resume, not assumed merely because a session opens successfully. Native
permissions/profile/workspace are revalidated rather than replaced with broader
defaults. Missing files/auth/context remain visible blockers.

For the first implementation, resume on the station that holds the conversation
and its workspace. Remote control can ask that station to resume it; transferring
conversation data to another host is a separate feature.

Evidence checked 2026-10-26: local `claude --help` exposes `--resume` and
`--fork-session`; local `codex resume --help` accepts a session ID or name.
Claude's live docs distinguish attaching a running background owner from a copy
or stopped-session resume. This is capability evidence, not an executed Radio
import/resume test. Sources: [Claude sessions](https://code.claude.com/docs/en/sessions),
[Codex CLI](https://learn.chatgpt.com/docs/codex/cli).

### Deferred import with `--when-idle`

Matt proposed `rexr import <harness> <native-session-id> --when-idle` so an
external session can finish its current work before continuing in Rex. Treat
the flag as scheduling a controlled handoff, not authorizing a second writer
as soon as a busy indicator disappears.

Register the conversation and persist a cancellable pending handoff. Observe
its existing owner through supported provider evidence. Wait for a settled
input-ready state: no active turn, continuing stop hook, pending approval or
question, or known queued provider work. If native readiness cannot be proved,
retain pending/unknown rather than infer safety from quiet terminal output.

After readiness, revalidate owner/conversation/generation and select a supported
handoff: attach the existing provider-owned session in a new Rex pane where
supported, or gracefully release the previous owner and confirm termination
before native resume. Attaching may preserve the original process; relocating
the original terminal itself is not promised. A local Radio lock coordinates
Radio only; unattended takeover also requires provider-level ownership/input
protection against concurrent users or external writers. If this protection or
a supported release path is absent, pause at ready-for-handoff and request that
the user close/release the original session. Never force-kill to satisfy the flag.

If new work begins before ownership transfers, return to waiting. Once attached
or resumed, confirm native session identity and hooks/inbox readiness before
delivering Radio messages. A provider-created copy is not successful takeover:
report it as a separate fork and do not silently change the original mapping.
Persist progress across Radio restarts and reconcile existing processes/panes
before attempting launch again. Cancellation before transfer leaves the original
session running. Report completed only after the correct Rex binding is verified.

Illustrative command:

```sh
rexr import claude <native-session-id> --name trails-reviewer --when-idle
```

This is a requested product behavior, not a claim that every harness currently
supports automatic transfer. Adapter capability tests must distinguish deferred
observation, live attach, and exclusive-owner stop/resume.

### Observing sessions started outside Radio

User/profile-level hooks can report native lifecycle evidence even when the
session was launched in another terminal, provided that process loaded and
enabled those hooks. Radio observation must not require `REX_BLOCK` or a
Radio-launch marker. A reporting session may have no Rex binding and remain
external/observe-only until explicitly imported for management.

The current local companion `~/.config/rex/agent_sessions.py` is narrower: it
records SessionStart only and returns without recording when REX_SERVER,
REX_SESSION, or REX_BLOCK is absent. It is not an external-session lifecycle
collector. Radio needs provider-scoped lifecycle hook coverage plus optional
Rex association, keeping external observation separate from write authority.

Metadata-only lifecycle observation should carry native identity, provider scope,
event, timestamp and process/owner evidence where available. Transcript bodies
and prompts are not needed merely to wait for idle. A previously running session
may not have loaded newly installed hooks; adapters must verify reporting and
document reload/restart requirements rather than promise retroactive coverage.
An observed Stop event is a candidate turn boundary; subsequent continuation,
background work and question/approval state can prevent safe handoff. Missing
events become stale/unknown. Unknown sessions are not automatically enrolled for
control or granted cross-agent transcript visibility.

Source checked: local recorder source lines 121-127 and 213-214; current
[Claude hook reference](https://code.claude.com/docs/en/hooks#stop).

### Delivery transport selection

Matt wants messaging/inbox behavior inspired by Dispatch, direct operations for
supported agent tools, and Rex terminal input as a fallback. These are design
requirements; exact command grammar and default activation policy remain proposed.

One recipient-addressed message is the canonical record regardless of transport.
The inbox exposes pending/acknowledged/archived correspondence. A delivery queue
tracks attempts to present selected messages; it is not the inbox itself. An
agent can fetch messages and reply without Radio starting another turn.

Proposed UX: `rexr send` persists a message and requests presentation at the
next supported safe opportunity. `--inbox-only` persists without activation.
Busy or offline agents retain queued messages; readiness is provider-specific,
and a permission prompt is not an available input prompt. `rexr inbox`, `read`,
`reply`, `ack`, and `queue` expose the underlying facts. Reading does not auto-ack;
acknowledgement is not task acceptance or completion. Queue ordering is per
recipient; later control messages should not become implicit interrupts.

Proposed command sketch (not implemented):

```sh
rexr run claude --name builder -- <native arguments>
rexr run codex --name reviewer -- <native arguments>
rexr send @reviewer "Review the current diff"
rexr send mini:@reviewer "Review commit abc123"
rexr send studio:@builder "Review notes are available" --inbox-only
rexr inbox
rexr read msg_123
rexr reply msg_123 "Reviewed; here are the findings"
rexr ack msg_123
rexr queue --to mini:@reviewer
```

Provider launch arguments pass through rather than being flattened into one
universal CLI. Common operations (resume/fork/interrupt/send) exist only where
the adapter can implement them with the required ownership and evidence.
Fresh resume processes must not compete with a live interactive conversation
owner. Unsupported operations return a clear capability result.

Select one delivery route before an attempt:

1. Supported native API/socket/CLI addressing the existing owner/conversation.
2. Hook/plugin inbox delivery at a supported context-insertion opportunity.
3. Rex terminal input where exact target identity and a suitable input state
   can be established, and terminal delivery is enabled for that agent.

Route choice may change before any side effect, or after evidence proves no
delivery occurred. An accepted or possibly submitted attempt must be reconciled
before switching routes. Rex input success proves a terminal write only; a
native prompt/transcript marker or explicit recipient reply provides stronger
delivery evidence. Keep submission and acknowledgement separate in the UI.

The terminal route targets exact server/session/block plus the current native
conversation and process generation. It must not type agent prompts into a
shell, permission dialog, or another user's draft. Current `rex send` help does
not establish conditional input/atomic human-interlock guarantees. If the
required input protection is unavailable, hold the message for a hook/pull or
explicit operator action instead of claiming unattended safe delivery.

When the recipient can use Radio tools, the wake-up may contain only a message
ID and a request to read its inbox. The complete message stays in the durable
record, and retries remain associated with that ID. This does not itself make
terminal injection idempotent. Cross-station transport preserves the same
message identity; the destination station chooses its local provider route.

Sources: Dispatch's proposed [inbox design](https://github.com/outfitter-dev/dispatch/blob/74fff0a70fdc5a196f401808fe0e5e3c40044495/docs/adrs/0021-lane-inbox-and-delivery.md)
(with the existing queue described in context), current `rex send --help`,
[Rex terminal input](https://www.superlogical.com/rex/docs/automate/shell-scripting#typing-into-a-terminal).
