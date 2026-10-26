# Agent lifecycle, inspection, and communication on Rex

Researched 2026-10-26. Read-only review of primary repositories, documentation,
and Rex community discussions. Nothing installed or runtime-tested for this
comparison. Provider coverage is not uniform event coverage or proof of delivery.

## Decision

Three projects warrant focused evaluation before building a new hook system:

1. **rexume** for immediate Rex-native session/task/message integration.
2. **hcom** for broad cross-agent visibility and messaging.
3. **Agent Event Protocol (AEP)** for a common event schema and inspectable log.

These are alternatives or references for different layers, not a recommendation
to install all three. No surveyed project was verified to combine broad provider
coverage, a complete event journal, strong message receipts, and native Rex UI.

## Closest candidates

### rexume: native Rex integration

[Repository](https://github.com/Entwining/rexume),
[design](https://github.com/Entwining/rexume/blob/main/docs/design.md),
[CLI](https://github.com/Entwining/rexume/blob/main/docs/cli.md),
[community discussion](https://discord.com/channels/1546797889009881158/1563813444220624936).

- Claude Code, Codex, Pi; SessionStart hooks/extensions bind native conversations
  to foreground Rex panes. A daemon subscribes through a Rex Lua adapter.
- SQLite stores session/layout recovery, task rounds, requests, notices, and
  acknowledgement state. Provider transcripts remain provider-owned.
- Task commands include add, send, next, show, wait, ack, and release.
- Delivery uses Claude's messaging socket, Codex queue, and a Pi inbox extension.
  Sent/accepted are separate from delivered: the recipient conversation record
  must contain the unique request/notice marker before delivery is confirmed.
- Task acknowledgement remains separate from message delivery.
- Very young: repository created October 25. This review found concrete source
  and documentation, not local operational proof. Tested platform scope and
  provider queue/policy behavior limit confidence.
- Design documents Rex API gaps, recovery limitations, and race windows. In
  particular, an unknown send result is not automatically resent; task results
  can be misassociated if an existing worker conversation is registered with an
  earlier completed turn. Initial evaluation should use fresh disposable workers.

### hcom: broad visibility and communication

[README](https://github.com/aannoo/hcom), originally claude-hook-comms.
Source review pinned to `de33e31a0cdbba4c5863f7cc050d8b79aa50bcdf`.

- Fourteen automatic integrations: Claude, Codex, Gemini, Antigravity, OpenCode,
  Kilo, Pi, Oh My Pi, Cursor, Kimi, Copilot, Qoder, Grok Build, Hermes. Other
  processes can participate manually through start/listen.
- Hybrid hooks, plugins, protocol connections, and PTY launch/wake mechanisms.
  It is not uniformly native hooks. Hooks are scoped to hcom participation.
- Local SQLite/WAL append-only events/message history, FTS, per-recipient cursors,
  TUI inspection, transcript/search surfaces, and `hcom events --follow` JSONL.
- A successful send proves persistence/routing/wake notification. Hook/plugin
  output success commits the delivery cursor; it does not prove the model
  understood or acted. Explicit reply-to acknowledgements are a separate step.
- No native Rex terminal preset found. Running wrapped agents in Rex is a
  plausible fit; Rex pane open/close/focus needs a custom preset and validation.

Implementation evidence:
[integration registry](https://github.com/aannoo/hcom/blob/de33e31a0cdbba4c5863f7cc050d8b79aa50bcdf/src/integration_spec.rs),
[database](https://github.com/aannoo/hcom/blob/de33e31a0cdbba4c5863f7cc050d8b79aa50bcdf/src/db/mod.rs),
[delivery commit](https://github.com/aannoo/hcom/blob/de33e31a0cdbba4c5863f7cc050d8b79aa50bcdf/src/hooks/common.rs),
[message receipts](https://github.com/aannoo/hcom/blob/de33e31a0cdbba4c5863f7cc050d8b79aa50bcdf/src/messages.rs).

### AEP: common event and control vocabulary

[Feature matrix](https://agenteventprotocol.io/agents/feature-matrix/),
[reference implementation](https://github.com/agenteventprotocol/reference),
[core specification](https://github.com/agenteventprotocol/agent-event-protocol/blob/main/spec/AEP-0001-core-and-envelope.md),
[control profile](https://github.com/agenteventprotocol/agent-event-protocol/blob/main/spec/AEP-0004-control-profile.md).

- Matrix lists twelve agent adapters and seven inbound channels. Coverage includes
  Claude, Codex, Gemini, Qwen, VS Code/Copilot, Kimi, OpenCode, Kilo, Cline,
  Hermes, Antigravity, and Pi, plus ACP/AG-UI/OTLP/SSE/WebSocket bridges.
- Matrix distinguishes live-validated adapters from fixture-proven mappings;
  most adapters are not labeled live-validated. Missing vendor events stay missing.
- Common session/run/tool/attention/delegation events with per-session epoch and
  sequence, replay/deduplication semantics, and optional control acknowledgements.
- Relay retention is bounded and need not be durable. Reference `aep sink`
  persists per-session JSONL; full history needs that separate consumer.
- Control accepted/rejected is distinct from the eventual outcome event.
  Agent-to-agent delegation/task exchange is explicitly outside the core scope.
  Draft message events do not supply a general delivery channel.
- Terminal-agnostic; no native Rex pane integration found.

## Other useful implementations

| Project | Useful existing piece | Boundary |
| --- | --- | --- |
| [Run Kit / HexoKit](https://github.com/sahil87/hexokit/blob/main/docs/site/agent-hooks.md) | Provider identity/state/transcript adapters; Claude, Codex, Gemini, Copilot, Kimi, OpenCode, Antigravity | State stored in tmux options; no general event ledger or message bus. MIT. |
| [cmux events](https://github.com/manaflow-ai/cmux/blob/main/docs/events.md) and [Feed](https://github.com/manaflow-ai/cmux/blob/main/docs/feed.md) | JSONL history, socket stream, sequence cursors, replay/gap handling, redaction | Raw public hook vocabulary is not one normalized lifecycle; GPL/BUSL licensing requires care for reuse. |
| [Herdr integrations](https://github.com/herdrdev/herdr/blob/master/docs/next/website/src/content/docs/integrations.mdx) | Broad detection and control API; Apache-2.0 reference | Many providers infer status from screens; session identity hooks are not full lifecycle hooks. |
| [ccmux adapters](https://github.com/epilande/ccmux/blob/main/docs/agent-adapters.md) | Practical provider quirks, transcript discovery, pane correlation | Prompt injection is not receipt-bearing messaging. MIT. |
| [Swiz](https://github.com/mherod/swiz) | Canonical hook manifest translates event names/configuration across providers | Primarily enforcement; no general telemetry ledger. PolyForm Noncommercial. |
| [nexo](https://github.com/vieitesss/nexo/blob/main/docs/agents.md) | Rex-compatible visibility/navigation for Pi, Claude, Codex, OpenCode, Hermes, Aider, Cursor | No conversation ledger or delivery protocol. |
| [rig](https://github.com/phinze/rig) | Rex backend, per-rig JSONL message logs, sender/reply correlation, relay | Personal/opinionated; transports do not uniformly prove model receipt. |
| [rexurrect](https://github.com/cemcatik/rexurrect) | Rex layout/scrollback/command restoration | Agent conversation resumption and communication remain planned. |

## Smallest useful next experiment

Evaluate rexume and hcom separately with two fresh Rex panes: Claude and Codex.
Verify native conversation identity, startup/turn/blocked/exit observations,
one directed message, channel delivery evidence, and an explicit recipient ACK.
Then inspect what remains queryable after one agent exits. Do not infer task
completion from idle status or message delivery.

If building a Rex-owned layer remains justified, reuse an existing event schema
and adapters; preserve native events and evidence source alongside normalized
state. Bind events to Rex host/instance/block plus native conversation identity.
An inspectable event stream and an addressed message channel have different
contracts and should remain distinguishable.

Related Rex request:
[External orchestrator lifecycle signals](https://discord.com/channels/1546797889009881158/1562207622218649681).
