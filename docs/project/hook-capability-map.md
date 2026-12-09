# Rex Radio: Claude and Codex hook capability map

Later bounded evidence: [DIS-98 native provider probe](proofs/2026-10-26-native-provider-probe.md)
proves idle Codex native queue delivery and Claude observation. It does not prove
the full hook matrix below; automatic binding was not established in that probe.

Machine-readable legend adoption (2026-12-09, DIS-136): Dispatch Next pins
`@skillset/legend@0.1.0` as its source for provider hook event inventories,
event-scoped payload field mappings (`readHookPayload` with `{ content: false }`),
session environment detection (`readSessionEnv` with `{ personal: false }`), and
host/multiplexer environment detection (`readHostEnv`). See
[global-hook-capture.md](global-hook-capture.md) for current registered events
and sanitization behavior; the 2026-10-26 research snapshot below is preserved
as dated audit context.

Date: 2026-10-26. Read-only documentation/source audit. Installed CLI versions:
Claude Code 2.1.310 and Codex 0.164.0. No new hooks installed, sessions started,
messages sent, or broad runtime conformance tests run. Earlier exploratory
SessionStart and Codex-fork observations lack a reproducible evidence packet
here and remain unqualified. This map records documented coverage; runtime
claims require a dated proof with exact targets, expected/observed results,
and cleanup evidence.

## Scope and sources

- [Claude hooks](https://code.claude.com/docs/en/hooks) and
  [guide](https://code.claude.com/docs/en/hooks-guide): fetched current docs.
- [Codex hooks](https://learn.chatgpt.com/docs/hooks): current official page and
  local library snapshot `research/library/codex/docs--hooks.md`, scraped today.
- Local `claude --version`, `codex --version`, `codex queue --help`.
- [Existing community inventory](community-research.md).

Local Codex/Work execution can use supported user/project/plugin hooks.
Cloud-orchestrated Work/dots have a different enterprise-managed remote MCP
hook contract and availability conditions. Ordinary ChatGPT conversations must
not be assumed to expose local Codex hooks. A local tool invocation within a
cloud-orchestrated conversation does not move hook ownership to the local CLI.
Validate each client/config path independently.

## Native event inventory

Shared: `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `PreToolUse`,
`PermissionRequest`, `PostToolUse`, `SubagentStart`, `SubagentStop`, `Stop`,
`PreCompact`, `PostCompact`.

Codex additionally documents `Interrupt`, for 12 event types total.

Claude additionally documents `Setup`, `UserPromptExpansion`,
`PostToolUseFailure`, `PostToolBatch`, `PermissionDenied`, `Notification`,
`MessageDisplay`, `TaskCreated`, `TaskCompleted`, `StopFailure`, `TeammateIdle`,
`InstructionsLoaded`, `ConfigChange`, `CwdChanged`, `DirectoryAdded`,
`FileChanged`, `WorktreeCreate`, `WorktreeRemove`, `PreModelSwitch`,
`PostModelSwitch`, `Elicitation`, `ElicitationResult`.

The current Claude reference table totals 33 event types. This is documented
coverage; each installed client still needs a representative payload probe.

## What Radio should build from these

| Radio feature | Inputs | Proposed behavior |
| --- | --- | --- |
| External and managed session registry | SessionStart; native identity and owner evidence | Register before requiring Rex association. Bind to a pane only when independently verified. |
| Activity timeline | UserPromptSubmit, tool events, Stop; failure/interrupt events where exposed | Preserve native facts; derive activity conservatively. Submitted is not processing or completion. |
| Attention inbox | PermissionRequest; Claude notification/elicitation events; native runtime state | Track approval routing; corroborate actual human attention before alerting. |
| Agent family view | SubagentStart/Stop, child identity, optional task events | Keep parent/child activity separate; a child callback must never overwrite the root binding. |
| Compaction continuity | PreCompact/PostCompact and SessionStart source | Reestablish Radio identity/inbox instructions without presenting old messages twice. |
| Message context delivery | SessionStart/UserPromptSubmit; Claude PostToolBatch; Codex PostToolUse | Present a reserved, bounded inbox batch during a supported context-insertion opportunity. |
| Deferred handoff | Turn boundaries plus native owner/input state | Use hooks to trigger a readiness check, not as permission to kill or resume a competing owner. |
| Session retirement | SessionEnd plus process/runtime reconciliation | Track session lifecycle and presence separately; shutdown callbacks can be late or absent. |

## Contracts that matter

Both supply session and tool identity fields. Claude supplies prompt correlation;
Codex supplies turn correlation. Keep those namespaces distinct. Preserve child
agent identity and the native event even after deriving Radio state. Codex
subagent hooks may carry the parent session ID, so session ID alone is not a
sufficient subject key.

Claude's custom `session_title` is available on relevant startup/prompt hooks;
automatically generated titles are not equivalent. Radio's native-name aliases
may need a separate provider index lookup. Cwd is routing context, never identity.

Do not deduplicate every Stop with the same prompt/turn: continuation cycles can
be real distinct events. Give each collector receipt its own ID and retain
native correlation for interpretation. Avoid duplicate hook registrations at
installation time; serialize inbox reservations transactionally per recipient.

### Readiness and completion

Stop is an observed boundary. Sibling hooks can continue the turn. Claude adds
background-task and scheduled-work facts; its idle notification is delayed and
conditioned on user activity, so it is not the primary readiness signal. Codex
Interrupt supplies a separate interruption fact. Codex SessionEnd can arrive
long after a client leaves a conversation. None proves release of ownership.

Radio should maintain separate activity, presence, attention and handoff state.
An approval event can precede automatic review; it does not necessarily mean
the human is blocked. In particular, hcom removed Codex PermissionRequest from
its human-attention projection for this reason. Collect the fact without
automatically promoting it to a human decision request.
When a deferred import is pending, Radio's own inbox delivery must not keep
starting more work before the transfer. Other harness activity still wins over
an attempted handoff. If native quiescence cannot be established, show unknown
or awaiting release.

### Inbox presentation versus waking

Proposed first integration: a short synchronous hook adapter sends metadata to
the local Radio daemon and may receive a small reserved inbox envelope. Return
only provider-valid JSON on stdout; diagnostics use stderr. Keep the critical
path local and bounded. An unavailable Radio service should not break an
ordinary agent turn. Pending messages remain durable in Radio.

Use UserPromptSubmit as a shared catch-up point. Claude PostToolBatch offers
one presentation point after parallel calls; Codex PostToolUse requires a
per-recipient claim so concurrent callbacks cannot drain the same batch.
Startup context introduces Radio identity and inbox commands. Context supplied
through a hook may not appear as a user-visible transcript message, so Radio's
own timeline must show its provenance.

Hook-output success is an offer to the harness, not proof of semantic reading.
Record offered/presented evidence only to the degree the adapter can establish;
require an explicit Radio acknowledgement or reply for recipient acceptance.
Timeouts/cancellation can discard output. A database write and consumption of
stdout cannot be one atomic transaction; preserve uncertain offers and stable
message IDs rather than promising exactly-once model input.

Async Codex context waits for a future user turn when idle. Claude's ordinary
async output also waits; asyncRewake is a distinct wake mechanism with its own
behavior to validate. Stop continuation changes execution and can form loops.
Do not use blanket Stop blocking as the ordinary inbox mechanism.

For idle wake, independently test native owner-addressed delivery. Installed
Codex exposes `codex queue --thread <id> --message <text>`. Queue acceptance
remains distinct from consumption, and held/interrupted state must be tested.
Claude's supported native channel/socket/attach path needs matching version and
ownership proof. Rex terminal input remains the deliberately guarded fallback.

### Hook scope, health, and cost

Claude settings hooks are documented as normally reloading through file watchers.
Codex requires trust of exact non-managed hook definitions; changed entries can
be skipped until reviewed. Do not claim hot-reload parity. Verify reporting in
the target client rather than equating configuration on disk with activation.

Use metadata allowlists. Tool payloads can contain full files, prompts, results,
or secrets. The fleet needs tool names/IDs and bounded outcome facts first.
Capture bodies only for explicit Radio messages or an authorized inspection.
Avoid globally registering every documented event: Claude WorktreeCreate changes
default worktree behavior, and high-frequency display/filesystem hooks add cost
without helping the first collector. Preserve existing hooks and hook trust.

## First verification packet

Use disposable Claude/Codex sessions with explicit test hooks only when the
implementation is authorized. Capture versions and actual payloads for:

All Rex commands, launches, input, and test activity for this packet must target
the dedicated `radio-test` session explicitly. Before acting, verify the Rex
server, session, block, native conversation, and process generation. Create
disposable blocks or sessions beneath that test boundary where needed. Never use
the active/default Rex session or interrupt existing user sessions and work.

1. External startup, resume, fork, compaction, and parent/child registration.
2. Prompt, tool success/failure, approval/question, normal stop, interruption,
   and a continuing Stop hook. Verify stale/unknown state when evidence is absent.
3. One inbox message while active and one while idle; verify no premature ACK.
4. Parallel tools and two callbacks competing for one message; repeat a sender
   request under the same key and verify one durable message.
5. Hook timeout/cancellation and Radio restart between reservation, output and
   acknowledgement. Reconcile uncertainty rather than blindly reinject.
6. Pending `--when-idle` import while new work begins; preserve the existing
   owner until a supported handoff is actually established.

The first useful shipped outcome is a metadata collector, fleet/timeline state,
and next-opportunity inbox presentation. Native idle wake and automatic handoff
are separate acceptance gates.

## Concrete community pointers

Source review pins: hcom `de33e31a0cdbba4c5863f7cc050d8b79aa50bcdf`, AEP reference
`cbd7d52b49cc1569cab7a085a0170be8a4659104`. Neither was installed or executed.

1. **hcom: recipient claims and conservative cursor advancement.** Prepare the
   unread batch without advancing its cursor; advance only after successful
   hook response write/flush. Radio should borrow the reservation discipline
   while using a more precise receipt name than read. A harness can discard
   output after a successful local write. [Common hook delivery](https://github.com/aannoo/hcom/blob/de33e31a0cdbba4c5863f7cc050d8b79aa50bcdf/src/hooks/common.rs#L304-L350).
2. **hcom: bind the exact process generation and actor.** Its Claude dispatcher
   handles child identity before root state, while Codex filters internal and
   unbound sessions. Adopt the principle, validate heuristics against our
   installed versions, and retain discovered child topology separately.
   [Claude dispatcher](https://github.com/aannoo/hcom/blob/de33e31a0cdbba4c5863f7cc050d8b79aa50bcdf/src/hooks/claude.rs#L276-L550),
   [Codex filtering](https://github.com/aannoo/hcom/blob/de33e31a0cdbba4c5863f7cc050d8b79aa50bcdf/src/hooks/codex.rs#L765-L811).
3. **hcom: wake and context pull are different steps.** A small terminal sentinel
   triggers prompt handling, then the hook reads durable messages. Its terminal
   gates include prompt visibility/emptiness, typing, approvals and overlays.
   Rex needs equivalent proven protections before copying that behavior.
   [Delivery gate](https://github.com/aannoo/hcom/blob/de33e31a0cdbba4c5863f7cc050d8b79aa50bcdf/src/delivery.rs#L656-L711).
4. **Refresh hook registration against native docs.** hcom's Claude config uses
   per-tool insertion without PostToolBatch; its Codex config selects six events.
   AEP's Codex example has ten, omitting Interrupt and SessionEnd. AEP's Claude
   code recognizes PostToolBatch, but its supplied settings do not register it.
   Separate Radio's observational event set from its context/control event set.
   [hcom Claude hooks](https://github.com/aannoo/hcom/blob/de33e31a0cdbba4c5863f7cc050d8b79aa50bcdf/src/hooks/claude.rs#L2698-L2718),
   [hcom Codex hooks](https://github.com/aannoo/hcom/blob/de33e31a0cdbba4c5863f7cc050d8b79aa50bcdf/src/hooks/codex.rs#L37-L66),
   [AEP Codex config](https://github.com/agenteventprotocol/reference/blob/cbd7d52b49cc1569cab7a085a0170be8a4659104/impl/adapter-codex/config.example.toml).
5. **AEP: borrow causal event/command contracts, not production durability
   assumptions.** The reference instruct queue and acknowledgement dedupe are
   memory-only even when event output is JSONL. Accepted means queued; the
   reference's delivery event precedes proof of vendor response consumption.
   Radio should persist its own queue/attempts and preserve explicit agent ACK.
   [AEP Codex adapter](https://github.com/agenteventprotocol/reference/blob/cbd7d52b49cc1569cab7a085a0170be8a4659104/impl/adapter-codex/adapter.js#L157-L260).

Run Kit and cmux remain useful references for state projection and replayable
event inspection, respectively. Neither should override native event semantics.
The inventory above, not an older community config, is the starting checklist.
