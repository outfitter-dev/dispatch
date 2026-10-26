# Dispatch direction and Rex Radio inheritance

Date: 2026-10-26. Scope: original Dispatch, its historical notes and current DIS Linear backlog. Read-only research; no tracker, provider, daemon, or deployment changes.

## Finding

Rex Radio continues much of Dispatch's intended product direction: a shared local control and observation layer across native agent runtimes, with stable identity, durable addressed messages, trustworthy receipts, an operator view, and eventually independent stations across machines. The useful inheritance is the behavioral contract and acceptance scenarios. The Python implementation, Codex compatibility machinery, Agent View cockpit, and zmx transport are not requirements for a Bun/Rex successor.

## Historical direction

- **June 2 orchestration thesis:** turn delegation conventions into software guarantees. Replace heartbeat drift with semantic subscriptions; names with stable identity; remembered callbacks with observed outcomes; prose ownership rules with enforced boundaries. Proposed a fleet dashboard, timelines, and approvals. Source: [orchestration thesis](https://github.com/outfitter-dev/dispatch/blob/74fff0a70fdc5a196f401808fe0e5e3c40044495/docs/research/orchestration-thesis.md).
- **July event/history substrate:** provider-neutral native events, normalized turns/items, receipt evidence, derived state, attention and queryable references. Provider histories remain canonical; local indexing is bounded, with explicit freshness and partiality. SQLite first; Turso was optional research. Source: [ADR 0023](https://github.com/outfitter-dev/dispatch/blob/74fff0a70fdc5a196f401808fe0e5e3c40044495/docs/adrs/0023-provider-event-log-and-history-index.md).
- **September stations/network direction:** independently owned runtimes; authorized network directory; authenticated cloud MCP; offline mailbox; explicit private Tailscale route; final authorization at destination. Selected state crosses machines; raw transcripts, credentials and provider databases do not replicate by default. Product direction was agreed; implementation details remained a draft. Source: [Dispatch Network](https://app.notion.com/p/3d81b36f46cb81538cd3f526be138f92).
- **October 13 cross-harness proposal:** Dispatch as the shared core with provider adapters, high-fidelity native hooks/tooling, MCP events plus per-harness wake, and harness-side mailbox/status extensions. Existing sessions retain provider bindings and authority restrictions. It explicitly remained a proposal. Source: [cross-harness interaction](https://app.notion.com/p/3f81b36f46cb815dbd3fdf31993526ac).

## Already implemented versus unfinished

Current local checkout is clean on main at 74fff0a70fdc5a196f401808fe0e5e3c40044495, release 0.13.0. GitHub confirms [PR 122](https://github.com/outfitter-dev/dispatch/pull/122) merged September 13; the Linear project description still speaking of its unmerged draft stack is stale.

Implemented local capabilities include owned/attached authority boundaries; distinct send/steer/context/interject/queue operations; recipient inbox and ACK separate from turn activation; semantic subscriptions with optional idle wake; local indexed history/query; and keyed reservations with frozen targets/settings, recovery, and ambiguity holds. These capabilities have provider-specific limits. Hermes work depended on a special gateway capability and does not establish stock Hermes parity. A Done coexistence investigation can record a negative result.

Some ADR headers still say proposed despite implemented operations. An October
20 source review in the external Grid research workspace
(`research/notes/2026-10-20-original-dispatch-and-reason-network.md`) documents
the source paths and exact keyed scope. It is historical evidence rather than a
required project file. This research did not launch the daemon or repeat live
provider proof.

Unfinished product areas: supported Claude control and human coexistence, complete provider-neutral read migration, network enrollment/discovery and durable remote delivery, retention cleanup, and a wider approval/credential policy.

## Live Linear snapshot

96 nonarchived DIS issues: 69 Done, 1 Canceled, **26 open** (20 Backlog, 5 Todo, 1 In Progress). Counts are current as read, not evidence of runtime activity. DIS-24 is the sole In Progress issue, last updated September 11.

| Workstream | Relevant live issues | State and intended outcome | Radio interpretation |
| --- | --- | --- | --- |
| Network design | [DIS-24](https://linear.app/outfitter/issue/DIS-24) | In Progress: station identity, selected sync, dropout queues, receipts and conflict rules | Preserve design; re-scope around Radio if it becomes successor |
| Remote network implementation | [DIS-89](https://linear.app/outfitter/issue/DIS-89) → [90](https://linear.app/outfitter/issue/DIS-90) → [91](https://linear.app/outfitter/issue/DIS-91) → [92](https://linear.app/outfitter/issue/DIS-92) → [93](https://linear.app/outfitter/issue/DIS-93) | All Backlog: authenticated cloud MCP → station directory → mailbox/receipts → explicit direct Tailscale → recovery/revocation/retention proof | Later transport slices, after local messaging works |
| Claude first complete slice | [DIS-50](https://linear.app/outfitter/issue/DIS-50), [51](https://linear.app/outfitter/issue/DIS-51), [52](https://linear.app/outfitter/issue/DIS-52) | Backlog: native session identity/send, receipt reduction/recovery, queue attention and unknown-attempt resolution | Strong acceptance criteria for a Radio Claude/Codex proof |
| Human coexistence | [DIS-54](https://linear.app/outfitter/issue/DIS-54), [59](https://linear.app/outfitter/issue/DIS-59) | Backlog: human and automation share one native history; exact-target sends and correlated receipts through restart/ambiguity | Preserve tests; replace old terminal topology |
| Agent View and host abstraction | [DIS-53](https://linear.app/outfitter/issue/DIS-53), [55](https://linear.app/outfitter/issue/DIS-55), [56](https://linear.app/outfitter/issue/DIS-56), [58](https://linear.app/outfitter/issue/DIS-58), [61](https://linear.app/outfitter/issue/DIS-61) | Roster/cockpit/zmx/quick reply/runtime hosts; 61 Todo, others Backlog | Rex is selected host; no need to rebuild a general host abstraction first |
| Event/history reads | [DIS-5](https://linear.app/outfitter/issue/DIS-5), [6](https://linear.app/outfitter/issue/DIS-6), [19](https://linear.app/outfitter/issue/DIS-19) | Todo: progressive indexing, DB-backed reads, bounded observation regression | Audit before treating as wholly outstanding; implementation comments/downstream Done work conflict with status |
| Retention | [DIS-13](https://linear.app/outfitter/issue/DIS-13) | Backlog: archive distinct from destructive evidence cleanup; policy landed, cleanup fixtures remain | Preserve policy; defer pruning implementation |
| Approval/credential policy | [DIS-43](https://linear.app/outfitter/issue/DIS-43) | Todo: durable, audited policy across provider interactions | Start with authority/redaction/unsupported boundaries; broad engine later |

Projects:
- [Dispatch Stations and Providers](https://linear.app/outfitter/project/dispatch-stations-and-providers-27755da2589a): In Progress; local foundation and Hermes milestones 100%, network discovery/delivery 0%.
- [Claude Provider and Agent View Control](https://linear.app/outfitter/project/claude-provider-and-agent-view-control-2050bab7d93e): Planned; old cockpit dependencies still dominate the open chain.
- [Provider Event Log and History Index](https://linear.app/outfitter/project/provider-event-log-and-history-index-e82f171f5143): Planned despite substantial completed milestones. Status requires reconciliation.

Claude dependency chain is DIS-61 → 55 → 58 → 59 → 54 → 50 → 51 → 52 → 60, with DIS-53 also needed for old quick-reply discovery. That chain explains why implementing its backlog literally would drag Radio into obsolete cockpit infrastructure.

DIS-19 has a comment claiming a local implementation in commit 35083c8. That commit exists but is not an ancestor of the current release checkout; verify an equivalent landed change before closing. DIS-5/6 also require source comparison rather than status-only conclusions.

## Contracts to carry

1. Logical conversation identity, native provider session, station, and pane/process generation are separate.
2. Capabilities report actual supported behavior and evidence, including unavailable reasons.
3. Persist intent and resolve/freeze the recipient before provider I/O.
4. Inbox, activation queue, delivery attempt, provider acceptance, semantic ACK, task acceptance and task completion are distinct.
5. An unknown submission is held for reconciliation; it is never automatically re-sent through another path.
6. Discovery does not confer write authority. Human/native runtimes keep conversation ownership.
7. Native events retain provenance; derived activity and attention are conservative projections, with stale/unknown/gap states.
8. Stations own execution and detailed history; remote copies are bounded projections.

The historical terminal work is especially instructive: a host input ACK is not a provider receipt. Old zmx/Agent View routes were blocked by lack of atomic target-bound input and reliable coexistence. Rex must earn the same proof; selecting it does not remove that requirement.

## Product boundary and next milestone

An October 20 Outpost decision in the external Grid research workspace
(`research/notes/2026-10-20-outpost-product-direction.md`) preserved another
possible split: Outpost for shared correspondence/commitments, Dispatch
potentially for structured work tracking. Dispatch's exact future scope remained
open. That historical decision does not force another runtime into Rex Radio or
settle current naming.

Recommended first Radio milestone: two disposable Claude/Codex Rex sessions, exact identity binding and inspectable native event timeline, a directed durable message through a supported native route, explicit recipient ACK, duplicate suppression, and truthful handling of unknown outcomes. Then prove human coexistence and resume/fork/restart semantics. Cross-station delivery follows.

No implementation or tracker mutation was authorized by this history request. If Radio is chosen as the successor, extract the durable criteria into its own focused issues and explicitly supersede the old host-specific work rather than maintaining two active implementation roadmaps.

