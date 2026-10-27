# Sanitized DIS-105 native proof

Reference run: `20261026T235545Z-afb66ad4`  
Final source: `359202eee2fa7fcaf27360864c876d084a2b697c`  
Versions: Bun 1.4.2, Claude Code 2.1.311, Codex 0.164.0, Rex
0.0.1792787366-g623b2d  
Rex boundary: an explicitly selected local server and exact instance/session
tuple, with session name `radio-test`. The hostname and opaque instance/session
IDs are retained in the private evidence rather than this publishable summary.

No private configuration, message bodies, or terminal transcripts are included
in this publishable summary.

## Actual native-provider evidence

- Phase 1 exercised both directions. Claude sent an addressed request to the
  bound Codex conversation; the Codex recipient recorded native read and ACK
  facts and created a reply. Claude then recorded native read and ACK facts for
  that reply. Repeating admission and delivery returned the same message,
  attempt, and receipt IDs with one durable row each.
- An actual busy Codex owner accepted one queued delivery. After its active
  turn ended, that same native conversation recorded read, ACK, and reply
  facts. This proves later recipient consumption, not merely queue acceptance.
- The final-head Claude run used a fresh generation-3 binding and private
  socket. Public CLI message `1b82518c…` produced attempt/receipt `e6eae927…`,
  exactly one durable `actual_dispatch` claim, native read fact 12, ACK fact
  13, reply fact 14, and reply `a2e40885…`.
- Exact accepted-callback replay returned HTTP 409, retained one claim, and
  produced zero additional native notifications. Post-ACK redelivery and a
  frozen generation-2 message both failed before new attempt/provider I/O.

Phase 1 and the actual busy-Codex evidence were captured before the final
one-shot-claim commit, but the Codex delivery implementation was byte-equivalent
to final source. The generation-3 Claude claim, actor MCP facts, replay hold,
consumption hold, stale-generation hold, and cleanup were executed directly on
final commit `359202e`.

## Synthetic transport and metadata evidence

These are controlled failure-injection results, not observations of Claude or
Codex failing natively:

- A fake Codex producer returned no usable result. The attempt remained
  `unknown`; duplicate invocation returned the same state with one synthetic
  producer call, and explicit reconciliation recorded `unknown`.
- A controlled blocking producer was killed after durable submission intent.
  The attempt remained `submitting` across reopen; duplicate invocation did not
  call the producer again, and explicit reconciliation recorded `unknown`.
- Synthetic hook metadata source replacement produced a durable projection gap
  and degraded health across reopen. Later valid evidence from the same source
  cleared that source's gap and restored healthy projection state.

These fixtures qualify ledger and projection behavior only. They do not expand
the actual native-provider claims above.

## Cleanup and boundary

All owned fixture blocks exited and were closed. The final Rex inventory held
only the pre-existing protected shell, no run socket remained, the database
passed integrity checking, and global settings/install files were byte-identical
to preflight. Production rollout, deployment, user-owned delivery, and
live-service continuity were not attempted or claimed.

## Post-review qualification

Later reviews added same-station admission rejection, side-effect-free fork
conflicts, nonblocking capture-file opens, truthful recipient-reference metadata,
and installed collector configuration isolation. These guards have focused
regressions and composed verification; this reference run retains its original
source pin rather than claiming it was rerun. The provider delivery/channel
paths are unchanged. The separate [collector qualification](2026-10-27-collector-isolation.md)
records the fresh installed-copy and native lifecycle proof for collector source
`03b6f178`, including configuration preservation and disposable cleanup.
