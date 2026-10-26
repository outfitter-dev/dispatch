# Project status

Updated: 2026-10-26.

Rex Radio has a private project repository and a curated design record. No
application runtime, daemon, hook package, database, CLI, MCP surface, or UI has
been implemented in this repository. Earlier SessionStart and Codex-fork probes
are evidence for those narrow behaviors only.

## Current decisions

- Product name: **Rex Radio**. Intended command: `rexr`.
- Rex supplies terminal hosting, panes, remote terminal access, and navigation.
  Radio supplies stable agent identity, native-event history, attention, durable
  addressed messages, and later bounded task coordination.
- Begin as one focused Bun/TypeScript application with SQLite as the local source
  of truth and Trails/Zod contracts shared across intentional CLI and MCP
  surfaces.
- Keep logical agent identity, Radio conversation identity, native provider
  session, station, Rex server/session/block, and process generation distinct.
- Prefer native provider delivery; use hook context presentation where supported;
  keep Rex terminal input as a guarded final fallback.
- Keep message persistence, delivery attempt, provider acceptance, context
  presentation, explicit acknowledgement, task acceptance, and completion as
  separate facts.
- Treat cross-server stations as a requirement in the architecture, after the
  local identity, event, and messaging proof.
- Use `radio-test` for every Rex-driven experiment. Explicitly target and verify
  it; do not act in active/default user sessions.

## Next proof

Use disposable Claude and Codex agents inside the explicitly targeted
`radio-test` Rex session:

1. Bind exact native identities to exact Rex blocks and show a queryable event
   timeline with source evidence.
2. Persist and direct one message through a supported native route.
3. Record delivery evidence without prematurely acknowledging it; require an
   explicit recipient acknowledgement or reply.
4. Repeat the admission key and prove one durable message; exercise one unknown
   delivery outcome without automatically resending it.
5. Restart the collector and confirm history, identity, and any observation gap
   remain truthful.

This proves the local slice. Human coexistence, resume/fork/import, automatic
handoff, cross-station delivery, and broader policy remain later gates.

## Open questions

- Which provider-native Claude route can wake or address the existing owner with
  evidence comparable to Codex's queue operation?
- What exact Rex identity and input protections are available for a safe terminal
  fallback, especially around human drafts, approvals, overlays, and stale
  process generations?
- Which hook events belong in the first observational collector, and which
  context/control hooks should wait until the message model exists?
- Should the first UI be a small browser console, Rex-native surface, or a thin
  combination after the CLI and data model are proven?
- Where should the durable boundary sit between future Radio correspondence and
  separate work-tracking or Outpost-style shared communication?

Record an answer here only when it becomes a decision. Put supporting detail in
the relevant project document and link to a bounded proof when one exists.
