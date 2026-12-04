# AGENTS.md

Dispatch Next is the Rex-backed successor project for Dispatch and a Trails
dogfood application, built with Bun and TypeScript. It implements private SQLite
identity and observation stores, bounded CLI/MCP inspection, explicit local
enrollment and authority, durable correspondence, and actor-bound MCP tools.
Operator-only delivery uses the native Codex queue or an explicitly enabled
experimental Claude session channel. Native harnesses retain runtime ownership;
stored bindings and implemented routes do not establish current readiness.
Live exchange and recovery require a separately recorded acceptance proof.
Earlier notes use the working name Rex Radio; final product and CLI naming
remain open.

## Start here

- Read `docs/project/README.md` and its current-state notes before substantial work.
- Keep project decisions, open questions, evidence, and handoffs in `docs/project/`.
- Update affected notes in the same change as implementation. Separate agreed
  direction, proposals, source observations, and behavior actually verified live.
- Historical external notes provide context; this repository's maintained project
  docs are the working source of truth for Dispatch Next.

## Rex isolation: use `radio-test`

**All Rex-driven testing, agent launches, shell commands, and injected input must
use a session named `radio-test`. Never use the active/default user session.**

- Inspect the installed Rex CLI help before relying on command syntax. Resolve
  and explicitly target the intended server and `radio-test` session, then verify
  the block/pane identity before every operation that can send input or change it.
- If the session does not exist, create a dedicated `radio-test` session on the
  intended server. Use disposable blocks and synthetic agent conversations there.
- A matching name alone does not prove ownership. If `radio-test` contains
  unfamiliar or active work, inspect it and coordinate before reusing it. Never
  interrupt, clear, close, or overwrite that work to make room for a test.
- Avoid global or unscoped Rex mutations, focus changes, and terminal input.
  Read-only inventory can locate the test session; it grants no control authority.
- Track the exact resources a test creates. Clean up only those resources once
  their ownership and inactivity are established. Do not stop or restart shared
  Rex servers, replace global hooks, or alter existing user agent sessions as
  incidental test setup.
- Ordinary repository commands can run directly in the working directory. If
  they are executed through Rex, the same `radio-test` targeting rule applies.

## Architecture and correctness

- Intended stack: Bun, strict TypeScript, `bun:sqlite`, and authored Trails/Zod
  contracts for CLI/MCP. Verify current APIs before introducing dependencies.
- The qualified foundation uses Bun 1.4.2 and exact `@ontrails/*` 0.5.0 package
  pins. Keep the family in lockstep and use the committed Bun lockfile. Upgrade
  through a focused change with regenerated topology and consumer verification.
- Dogfood Trails directly: author domain operations once and derive intentional
  CLI/MCP surfaces from those contracts. Use current Trails documentation and
  conventions; do not recreate Dispatch's Python surface-generation framework.
  Record framework gaps and report them upstream with a bounded repro rather
  than silently adding a parallel abstraction.
- Rex hosts terminals; native harnesses own conversations. Dispatch Next owns operational
  identity, events, projections, addressed messages, and delivery attempts.
- Keep logical conversation IDs, native session IDs, station IDs, and Rex
  block/process generations separate. Resume preserves a conversation; a fork
  creates a new conversation with lineage.
- Prefer supported provider-native delivery. Hooks can supply context and events;
  they do not universally wake idle agents. Guarded terminal input is a fallback
  whose write success does not prove provider acceptance.
- Persist intent and freeze the target before provider I/O. An unknown submission
  outcome requires reconciliation; never blindly resend or switch transports.
- Separate inbox storage, activation, provider acceptance, explicit acknowledgment,
  task acceptance, and task completion. Idle is not task completion.
- Discovery grants no write authority. Preserve human/native runtime ownership.
- Keep provider transcripts canonical. Store bounded evidence and references;
  expose freshness, partiality, gaps, and unknown state instead of guessing.
- No secrets, credentials, private transcripts, or personal test payloads in Git.

## Scope and verification

- Make the smallest useful change. Start with fixed Claude/Codex adapters and one
  local proof before adding provider frameworks, network services, or policy engines.
- Keep modules focused. Prefer existing primitives over speculative abstractions.
- Define the outcome and the smallest check that proves it before implementation.
- Use test-first development for new domain behavior. Run `bun run verify` for
  the non-mutating suite. After contract or overlay changes, run the permitted
  `bun run compile` command documented in the README and re-run validation.
- For provider/Rex integration claims, record versions, exact target identities,
  expected/observed evidence, and unresolved limitations. Synthetic transport
  success alone is not an end-to-end messaging proof.
- Preserve unrelated dirty work. Coordinate parallel writers and worktree owners.

## Linear ownership

- Initiative: [Dispatch Next (I-4)](https://linear.app/outfitter/initiative/dispatch-next-548a16aa0267), led by DIS.
- Dispatch product issues belong to **DIS**, initially in
  [Local agent coordination (P-DIS-192)](https://linear.app/outfitter/project/dispatch-next-local-agent-coordination-f6d7144f4c67).
- Trails framework findings belong to **TRL**, initially in
  [Dispatch Next dogfood (P-TRL-193)](https://linear.app/outfitter/project/trails-dispatch-next-dogfood-b844c316c613).
- Both projects roll up to the same initiative. Keep issue ownership with the
  implementation team; link affected DIS and TRL issues. Use blocking relations
  only for actual execution dependencies.
- Search before creating issues. Reuse canonical upstream work and preserve its
  existing project when appropriate. Include versions, a bounded reproduction,
  expected/actual behavior, and consumer impact in new framework findings.
- Verify an upstream fix in Dispatch Next before claiming the integration is
  resolved. Keep project intent and local design notes aligned.
- Original Dispatch projects require individual reconciliation; do not bulk move
  or close them merely because this successor initiative exists.

## GitHub and stacks

- Remote: private `outfitter-dev/dispatch-next`; default branch: `main`.
- Work on a non-main branch and open a PR. Use Conventional Commit PR titles and
  descriptive commits. Stage specific files; never sweep up local state or notes
  unrelated to the change.
- Use the `gh-stack` skill and canonical `gh stack` commands for dependent PRs.
  Use one stack manager; do not mix Graphite operations into a GitHub stack.
- For a new stack: `gh stack init <branch> --base main`. For another dependent
  layer: `gh stack add <branch>`. Commit each concern on its owning layer.
- Inspect with `gh stack view --json`; submit unattended with
  `gh stack submit --auto --remote origin` to create draft PRs.
- Keep PRs draft until applicable CI passes. Resolve review feedback before
  readiness. Do not infer merge authorization from green checks.
- Before rebase/sync/history rewrites, inspect worktrees and coordinate affected
  writers. Verify ancestry and remote heads afterward; stack metadata alone is
  not proof of synchronization or passing CI.
- Use issue-recommended branch names when work maps to a tracked issue; otherwise
  use `<kind>/<scope>/<slug>`. Keep intent and divergence documented in its issue.

## Keeping notes current

Record decisions with a date, rationale, and status. When a decision changes,
mark the old one superseded and link the replacement. Preserve research as dated
evidence rather than silently rewriting historical claims into current behavior.
Use concise handoffs with what works, what is unproven, and the next concrete check.
