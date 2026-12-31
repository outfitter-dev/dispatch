# Dispatch Next project notes

Working repository: `outfitter-dev/dispatch-next`, renamed from `rex-radio` on
2026-10-26. This is the Rex-backed Dispatch successor exploration and a Trails
dogfood application. Historical notes retain Radio terminology where it records
the earlier proposal; final product and CLI naming remain open.

These documents hold the current product direction and the evidence behind it.
Update them when a decision changes or a runtime proof narrows a claim. Keep
proposals, source-derived capability evidence, and verified live behavior
visibly distinct.

Start with [Project status](status.md), then use:

- [Hosted MCP authentication](hosted-authentication.md) for the grant-scoped remote inventory, issuer adapter and live acceptance boundary.

- [Complete local exchange and recovery proof](proofs/2026-10-27-local-exchange.md)
  for final source pins, native recipient facts, replay/unknown/reopen evidence,
  and cleanup; the [operator fixture](../../fixtures/local-exchange/README.md)
  provides repeatable opt-in commands and an offline evidence checker.
- [Execution plan](execution-plan.md) for the first nine issues, milestones, and
  dependency sequence.
- [Installed collector isolation proof](proofs/2026-10-27-collector-isolation.md)
  for the post-review controlled Bun configuration, preserved settings, native
  lifecycle/tool capture, and cleanup qualification.
- [Global observational hooks](global-hook-capture.md) for DIS-106 scope, failure
  bounds, local capture location, and rollback.
- [First native provider probe](proofs/2026-10-26-native-provider-probe.md) for
  the bounded Codex queue/ACK proof, Claude observation, and remaining limits.
- [Durable observation](observation-store.md) for bounded imports, provenance,
  state semantics, and recovery behavior.
- [Read-only inspection](inspection.md) for the shared agent inventory/detail
  and fixed-snapshot event contracts, cursor bounds, and CLI/MCP boundary.
- [Studio directory publication](hosted-directory.md) for bounded grant-scoped station snapshots and receiver freshness.
- [Explicit local enrollment](enrollment.md) for station bootstrap, observe-only
  registration, operator-confirmed authority, audit evidence, and CLI/MCP boundaries.
- [Dispatch-owned Rex workspace](rex-workspace.md) for dedicated session setup,
  durable starter ownership, and creation holds.
- [Live Dispatch overview TUI](rex-tui.md) for the Vercel `tui` SDK overview
  tab, floating Dashboard toggle, artifact extraction, and OSC 7501/7577 rules.
- [Opt-in parking](rex-idle-parking.md) for provider capability evidence and the
  conditions required to stop a live Dispatch-owned agent safely.
- [Durable correspondence](messaging.md) for addressed inboxes, actor-bound MCP,
  explicit read/reply/ACK facts, and operator reconciliation.
- [Claude Project delivery](claude-project-delivery.md) for explicit cloud-thread enrollment, native submissions, and coordinator relink holds.
- [Session notifications](session-notifications.md) for local subscriptions, explicit completion and recovery across worker restarts.
- [Local conversation history](history.md) for bounded Claude and Codex indexing, search, freshness and explicit cleanup.
- [Remaining usage](usage.md) for read-only Claude and Codex quota estimates and their freshness limits.
- [Native provider delivery](native-delivery.md) for the CLI-only Codex/Claude
  exact-target contracts, receipt semantics, retry holds, and proof boundary.
- [Local ACP and first-class Antigravity](acp-antigravity.md) for the shared client and provider delivery plan.
- [Stable identity store](identity-store.md) for DIS-99 schema, reference rules,
  resource path, and generation semantics.
- [Hosted transport fixture](../../fixtures/hosted-connector/README.md) covers the outbound Dispatch server, local approval socket, and Cloudflare transport proof.
- [Quiet correspondence staging](../../fixtures/quiet-staging/README.md) composes the authenticated MCP, persisted mailbox, scoped directory and real host relay for disposable acceptance runs.
- [Claude connector staging runbook](claude-staging.md) covers the local dry run, cost, exact approvals, sign-in checks and ownership-verified teardown.
- [CLI updates](cli-updates.md) covers `dispatch update`: how a command is chosen, its limits, and what has been verified.
- [Architecture](architecture.md) for the proposed product, identity, storage,
  messaging, station, import, and delivery model.
- [Hook capability map](hook-capability-map.md) for current Claude/Codex event
  coverage, evidence limits, and the first verification packet.
- [Community research](community-research.md) for reusable ideas and boundaries
  from rexume, hcom, AEP, and adjacent systems.
- [Dispatch inheritance](dispatch-inheritance.md) for implemented Dispatch
  behavior, unfinished Linear work, and contracts worth carrying forward.

## Evidence language

- **Verified** means observed in a bounded live test whose target and versions
  are recorded.
- **Source-backed** means established by current documentation or inspected
  source, without claiming local runtime behavior.
- **Proposed** means a design choice or intended behavior that still needs an
  implementation and acceptance proof.

## Rex test isolation

All work that invokes Rex, launches agents, sends input, or exercises runtime
behavior must explicitly target the dedicated Rex session `radio-test`.
Confirm the intended server, session, block, native conversation, and process
generation before sending. Use disposable test resources inside that boundary.
Never rely on the active/default session and never interrupt existing user
sessions or work.

## Hosted session linking

The bounded linking service in `src/hosted/session-links.ts` is an internal integration primitive for DIS-179. Its caller supplies a private SQLite database, an authenticated OAuth principal, a resolver enforcing the current grant against active operator-enrolled targets, and native challenge delivery. The transport authenticates and checks revocation on every invocation before entering this service.

A link reservation freezes the opaque route fingerprint and enrollment generation before delivery. An uncertain submission retains its receipt and requires operator reconciliation before another submission. Challenges expire after five minutes. Confirmation atomically consumes the challenge and returns a random capability that expires after one hour. The database retains only capability and challenge hashes and a salted fingerprint of the principal and provider session hint. Private operations require the capability, the same authenticated principal and session hint, and the current enrolled route fingerprint and generation. Changing the coordinator route therefore requires explicit relinking. A new successful link invalidates the caller's prior capability. Before expiry, an authenticated caller may renew its existing capability out of band. Renewal rechecks the grant and current route and keeps the same credential, so retrying a lost renewal response stays recoverable without another conversation turn.

The provider session hint establishes correlation within a grant. An arbitrary bearer holder supplying a copied hint cannot authorize a private call without the independent capability. Integration must treat the returned capability as a credential and redact it from logs and durable diagnostic evidence. The service has synthetic behavior coverage; live OAuth connector qualification remains tracked separately in DIS-179.

Unknown and interrupted challenge submissions stay held after proof expiry. The trusted operator surface records either accepted delivery or confirmed non-submission before another challenge can be sent. An active link to the same conversation can be replaced only with its current capability or after an explicit operator revocation. Once its capability expires, a caller may begin fresh route proof without the expired credential. Private access resumes only after successful confirmation. An unread confirmation response is recovered out of band by operator revocation of the begin receipt, followed by fresh proof. Independent conversations sharing a correlation hint retain independent capabilities. The operator disposition and revocation methods must stay outside the actor MCP manifest.

The link store receives an opaque route fingerprint from the enrolled host. Raw native session identifiers remain on that host. The fingerprint must change whenever the selected native route changes. The remote manifest sanitizes link results to the logical conversation, generation and link state.
