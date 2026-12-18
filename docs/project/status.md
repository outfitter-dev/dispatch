# Project status

Updated: 2026-10-27 UTC (2026-10-26 local).

Dispatch Next has a private project repository, curated design record, and a
runnable Trails foundation under DIS-97. The foundation provides one public
read-only contract plus real CLI/MCP entrypoints and verification tooling. It
now includes an internal SQLite identity store under DIS-99 and durable local
observation under DIS-100. DIS-101 adds bounded read-only agent and event
inspection through the real CLI and MCP surfaces. DIS-107 adds explicit local
station enrollment and generation-fenced operator authority. DIS-102 adds durable
inboxes and actor-bound MCP. DIS-103 adds CLI-only exact-target Codex queue
submission with durable attempt receipts and retry holds. DIS-104 adds an
experimental actor-bound Claude channel and routes the same CLI contract from
the message's frozen provider. DIS-105 now qualifies the complete local exchange
and recovery workflow in disposable `radio-test` resources, including recipient
MCP read/ACK/reply, replay fencing, stale targets, and durable synthetic
unknown/interrupted outcomes.
See the [final local proof](proofs/2026-10-27-local-exchange.md) and
[opt-in operator fixture](../../fixtures/local-exchange/README.md).
A daemon and UI are still pending. DIS-106 adds a separate provisional native-hook capture feed; it is not
the planned identity/event database. Earlier SessionStart and Codex-fork probes remain evidence for those
narrow behaviors only.

## Merge queue CI preparation — December 9, 2026

The current public `outfitter-dev/dispatch` CI runs its existing Ubuntu `verify` job on pull requests, main pushes, and `merge_group: checks_requested`. The separate release workflow accepts version-tag pushes and manual dispatch only. DIS-122 still requires native queue activation, a required CI context, and passing checks on an actual generated candidate before queue adoption is qualified.

## Current decisions

- Working project/repository name: **Dispatch Next** (`dispatch-next`), renamed
  from Rex Radio on 2026-10-26. Final product and CLI names remain open; `rexr`
  examples in earlier research are provisional, not an installed command.
- Rex supplies terminal hosting, panes, remote terminal access, and navigation.
  Dispatch Next supplies stable agent identity, native-event history, attention, durable
  addressed messages, and later bounded task coordination.
- Begin as one focused Bun/TypeScript application with SQLite as the local source
  of truth and Trails/Zod contracts shared across intentional CLI and MCP
  surfaces.
- Use this as a Trails dogfood application, exercising shared authored contracts
  and surfacing framework gaps upstream instead of building a parallel framework.
- Foundation qualification uses Bun 1.4.2 with exact Trails 0.2.4 package pins,
  committed Bun/topology locks, contract/surface tests, and CI. This is build
  evidence only; it does not establish any agent or Rex behavior.
- Keep logical agent identity, Radio conversation identity, native provider
  session, station, Rex server/session/block, and process generation distinct.
- Register existing local native sessions as observe-only identities. Manage
  authority requires a separate exact-key, generation-fenced, explicitly
  confirmed operator action.
- Prefer native provider delivery; use hook context presentation where supported;
  keep Rex terminal input as a guarded final fallback.
- Keep message persistence, delivery attempt, provider acceptance, context
  presentation, explicit acknowledgement, task acceptance, and completion as
  separate facts.
- Treat cross-server stations as a requirement in the architecture, after the
  local identity, event, and messaging proof.
- Use `radio-test` for every Rex-driven experiment. Explicitly target and verify
  it; do not act in active/default user sessions.

## Linear organization

Created and verified on 2026-10-26, all initially Planned:

- [Dispatch Next initiative (I-4)](https://linear.app/outfitter/initiative/dispatch-next-548a16aa0267), led by **DIS**.
- [Dispatch Next: local agent coordination (P-DIS-192)](https://linear.app/outfitter/project/dispatch-next-local-agent-coordination-f6d7144f4c67), owned by **DIS**.
- [Trails: Dispatch Next dogfood (P-TRL-193)](https://linear.app/outfitter/project/trails-dispatch-next-dogfood-b844c316c613), owned by **TRL**.

The initiative groups both projects. Dispatch behavior stays in DIS; framework
fixes, capability gaps, docs, and developer-experience findings stay in TRL.
Cross-link the affected issues and express genuine blockers as dependencies.
Reuse existing canonical issues rather than duplicating them or moving unrelated
roadmap work. Create focused implementation issues as scope is established and
framework findings as they are observed. Original Dispatch projects remain
unchanged pending individual reconciliation. Live statuses are owned by Linear.

## Execution plan

On 2026-10-26, Matt authorized setting up issues and launching work. The first
local proof is decomposed into **DIS-97 through DIS-105**, under three milestones:
runnable Trails foundation, trustworthy local observation, and acknowledged local
messaging. See the [execution plan](execution-plan.md) for issue links and
dependencies. DIS-97 is the first implementation slice; DIS-98 qualifies the
native integration assumptions alongside it. Linear owns live execution status.

## First execution evidence

- **DIS-97:** runnable foundation is in [PR #2](https://github.com/outfitter-dev/dispatch-next/pull/2),
  stacked on the documentation bootstrap. Local full verification passes ten
  tests plus typecheck, lint/format, topology validation, build, and Warden.
  This proves CLI/MCP foundation behavior, not provider integration.
- **DIS-98:** the [initial bounded native probe](proofs/2026-10-26-native-provider-probe.md)
  proved idle Codex queue submission, exact native consumption, and an explicit
  recipient ACK. At that point, post-launch Claude delivery and busy/interrupted
  Codex delivery remained open. Later isolated follow-ups proved an
  [existing-owner Claude development channel](proofs/2026-10-26-claude-native-channel.md)
  and characterized [busy and interrupted Codex queue behavior](proofs/2026-10-26-codex-busy-interrupted-queue.md):
  normal busy completion consumed the queued turn, while an accepted item after
  interruption remained unknown and unsafe to retry automatically. The
  [collector refresh](proofs/2026-10-26-collector-refresh.md) subsequently
  verified bounded Claude/Codex lifecycle and tool-pair evidence. These bounded
  probes do not qualify automatic binding or end-to-end application delivery.
- **TRL-1416:** [CLI harness flag fidelity](https://linear.app/outfitter/issue/TRL-1416)
  is the first concrete upstream finding. Published Trails 0.2.4's harness accepts
  unregistered flags that the actual Commander CLI rejects. Dispatch's parity
  assertion now uses supported syntax, and real subprocess tests cover the
  actual surface. The framework fix remains upstream work.

## Early global observation

Matt subsequently authorized global Claude/Codex hooks so evidence can accumulate
now, with an explicit fail-open requirement. [DIS-106](https://linear.app/outfitter/issue/DIS-106)
adds a metadata-only collector installed independently of this checkout. Both
user configurations preserve their existing hooks and settings. The pinned
timeout wrapper bounds execution and returns success on collector failure.
Fresh local Claude and Codex sessions each produced a verified
SessionStart → UserPromptSubmit → Stop → SessionEnd chain; tool and failure
event registrations remain unexercised in this first probe.
See [installation and rollback](global-hook-capture.md) and the
[native evidence](proofs/2026-10-26-global-hook-capture.md). This authorization
does not include messaging, global authentication changes, shared restarts, or
original Dispatch migration.

## Post-review collector qualification

The collector now selects a controlled Bun configuration from its private
installation directory, preserving provider-supplied event cwd metadata while
preventing project-local preload execution or stdin interception. Installation
refuses linked or non-regular provider configuration paths before mutation.
The [fresh installed-copy and native proof](proofs/2026-10-27-collector-isolation.md)
qualifies exact collector revision `03b6f178`: artifact hashes, backups,
unrelated-settings preservation, malicious-project isolation, complete Claude
and interactive Codex lifecycle/tool chains, and exact disposable cleanup.
This collector proof is separate from the addressed-message evidence below.

## Qualified local proof

The DIS-105 [local proof](proofs/2026-10-27-local-exchange.md) used disposable
Claude and Codex agents inside the explicitly targeted `radio-test` Rex session:

1. Bound exact native identities to exact Rex blocks and showed a queryable event
   timeline with source evidence.
2. Persisted and directed messages through both supported native routes.
3. Recorded provider acceptance separately from native recipient read, ACK,
   and reply facts.
4. Repeated admission and delivery keys, rejected raw Claude callback replay,
   and exercised synthetic lost-result/interrupted-submit uncertainty without
   another provider invocation.
5. Reopened the store, retained identity/history/attempts, and proved source-owned
   observation-gap recovery independently of freshness.
6. Closed owned native processes and blocks, removed sockets, and verified
   recorded global settings/install files against their preflight baseline.

The final native Claude route was exercised at `359202e`; earlier bidirectional
and busy-Codex phases retain their exact source pins. The relevant Codex path
is byte-identical at the final source pin. The proof distinguishes actual native
consumption from synthetic fault injection. This qualifies a bounded local
slice, with runtime ownership external and fresh preflight still required.
Human coexistence, resume/fork/import, automatic
handoff, cross-station delivery, and broader policy remain later gates.

## Direction under discussion: a Rex-backed Dispatch successor

On 2026-10-26, Matt raised whether this project should supersede Dispatch
entirely: preserve its product intent while rebuilding around Rex and
Bun/TypeScript, rather than maintaining a separate Radio product alongside the
Python implementation. He also expressed a preference against carrying forward
the existing Python implementation. Matt subsequently approved renaming the
working repository and local folder to `dispatch-next` and reaffirmed Trails
dogfooding. Migration, final naming, and retirement of original Dispatch remain
separate decisions.

The proposed scope overlaps Dispatch's intended control plane: native-session
identity, observation, attention, addressed messaging, receipts, work coordination,
and eventual station networking. A successor could preserve those contracts while
replacing the runtime and implementation. That would be a product continuation
and architectural rewrite, not an incremental code refactor.

Rex is the selected terminal anchor. The hypothesis is that a consistent host
reduces the old terminal/cockpit integration burden; end-to-end reliability still
requires native provider identity, delivery evidence, ownership, and restart
proofs. Terminal access alone does not establish message processing or completion.

Evaluate replacement by proving a complete local Claude/Codex workflow in
`radio-test`, then mapping the remaining Dispatch capabilities and actual users
to explicit carry-forward, defer, or retire decisions. Preserve the old system
and its evidence until a replacement and migration decision is made. The current
repository is the working location while product naming remains open.

## Open questions

- Should this become the next implementation of Dispatch, with Rex as its
  runtime anchor, or remain a separate product? What existing workflows and
  compatibility commitments must a replacement preserve?
- The provider-native Claude route is answered for experimental development use:
  an explicitly enabled, actor-bound Claude Channel can address the existing
  owner. Whether to approve, package, and operate that channel as production
  plugin infrastructure, including its lifecycle, remains open.
- What exact Rex identity and input protections are available for a safe terminal
  fallback, especially around human drafts, approvals, overlays, and stale
  process generations?
- Should the first UI be a small browser console, Rex-native surface, or a thin
  combination after the CLI and data model are proven?
- Where should the durable boundary sit between future Radio correspondence and
  separate work-tracking or Outpost-style shared communication?

Record an answer here only when it becomes a decision. Put supporting detail in
the relevant project document and link to a bounded proof when one exists.


## Identity implementation

DIS-99 adds the [stable identity repository](identity-store.md): canonical
128-bit conversation/station IDs, scoped native mappings, aliases, fork lineage,
and generation-fenced runtime associations. A current association is persisted
routing evidence, not proof that its process remains alive. The public CLI/MCP
inspection surface follows under DIS-101.


## Durable observation implementation

DIS-100 adds a bounded [metadata import and observation journal](observation-store.md).
Events and source cursors survive reopen; replay is offset-qualified, gaps are
explicit, and state remains evidence-qualified. Stop means a turn boundary,
not task completion or permission to control an owner. Import is CLI-only;
DIS-101 adds [agent and timeline reads](inspection.md) through both public
surfaces.

## Inspection implementation

DIS-101 exposes `agent.list`, `agent.show`, and `event.list` from shared authored
Trails contracts. Inventory and timeline reads are bounded and stably ordered;
opaque cursors are strict, versioned, scope-bound, and preserve fixed snapshots.
Invalid cursors return a public validation error with first-page recovery.
Results distinguish a missing observation projection from evidence-qualified
unknown state, preserve observe/manage authority exactly as stored, and keep
delivery readiness explicitly subject to fresh preflight. MCP includes only these reads plus
`system.status`; observation import remains CLI-only.

## Explicit local enrollment and authority

DIS-107 adds the [CLI-only enrollment contract](enrollment.md). `station.ensure`
bootstraps an idempotent canonical local station on a fresh database.
`agent.register` creates or resumes an observe-only logical identity without a
runtime binding. `agent.authorize` requires the full canonical ID, exact station/
provider/profile/native-session key, expected generation, bounded operator
reference, and explicit confirmation before creating `manage` authority. The
binding and append-only operator attestation commit atomically. Retained Rex/
process associations remain unverified routing evidence and never prove
liveness. All three write trails are excluded from MCP; they perform no provider,
Rex, terminal, or launch I/O.

## Durable correspondence implementation

DIS-102 adds [addressed messages and actor-bound MCP](messaging.md), sharing the
identity resource's SQLite connection. Admission freezes recipient routing and
idempotency; explicit read/ACK/reply facts preserve actor provenance. Attempt
inspection and operator reconciliation keep unknown outcomes and retry holds
visible after restart. The ordinary MCP process remains read-only. The separate
actor process exposes six scoped correspondence operations and revalidates its
exact managed binding on every operation. Codex provider submission follows in
DIS-103; Claude provider submission follows in DIS-104.

## Native provider delivery implementation

DIS-103 adds [native Codex delivery](native-delivery.md) through
`message.deliver`. The CLI validates actor ownership, local station, the frozen
Codex target, and its current managed binding before provider I/O. The trusted
executable path comes from local process configuration rather than authored
input. Exact queue receipts become `accepted_pending`; unknown or interrupted
submissions remain held for explicit operator reconciliation and are never
automatically resent. Both MCP surfaces exclude the operation. Automated tests
prove the real CLI with a synthetic executable, durable readback, duplicate
suppression, and pre-I/O failure gates. The later
[DIS-105 proof](proofs/2026-10-27-local-exchange.md) records actual native
recipient read/ACK/reply and busy-owner consumption through this route.

DIS-104 extends the same contract to frozen Claude recipients through a private
actor-bound Unix socket. New attempts require an absolute trusted socket path
before reservation; existing accepted, unknown, or submitting attempts remain
readable without current transport configuration. The channel requires the
exact actor environment and explicit Claude development-channel enablement. It
is experimental local infrastructure, not an approved production plugin. Real
CLI tests prove synthetic HTTP 202 acceptance, durable readback, one notification
across a repeated intent, no implied ACK, pre-I/O stale/profile/configuration
failures, and continued exclusion from both MCP allowlists. The later
[DIS-105 proof](proofs/2026-10-27-local-exchange.md) qualifies final-source native
read/ACK/reply plus one immutable notification claim and replay rejection.
