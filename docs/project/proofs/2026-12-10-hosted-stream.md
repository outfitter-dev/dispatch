# Hosted stream transport proof

December 10, 2026. [DIS-178](https://linear.app/outfitter/issue/DIS-178) extends the authenticated hosted fixture with a synthetic echo over an outbound WebSocket. The normal polling and exact local approval proof remains available.

## Verified locally

The proof ran on Bun 1.4.5 and Node 26.12.1 with the installed Miniflare 5.20261117.0-beta/workerd. Forty warm messages measured host commit p50/p95 of 1/2 ms and full echo p50/p95 of 2.33/3.75 ms. A separately measured cold host reconnect took 306.9 ms. Host commit timing uses caller and host wall clocks on the same machine. Full echo uses the caller's monotonic clock. These timings describe local workerd.

The relay committed 69 unique synthetic invocations. The host ledger contained exactly 69 reservations and results after producer retries, concurrent admission during catch-up and established live delivery, host restart, relay restart, a drop after relay commit, and a drop after host execution before receipt commit. Repeated IDs returned the original sequence and receipt. Changing an existing ID's payload was rejected by the ledger regression. A second authenticated connection closed the prior connection with a higher persistent generation. The producer credential was denied the host connection route.

The actual auto-reconnecting client holds on a policy close, preventing a fenced process from reclaiming the socket. Invalid producer UUIDs and non-string IDs are rejected before sequence allocation. Escaped payload and receipt boundaries are exercised through both wire readers, with a subsequent valid message verifying progress, and a deterministic check injects a fast receipt during the waiter's durable lookup.

The HTTP waiter registers before its durable lookup. A fast receipt is either found in storage or resolves the registered waiter. A bounded timeout returns the original durable invocation ID, which can be read back by repeating the same admission.

## Boundaries

This is a fixed synthetic echo with a transactional local reservation/result. It does not submit a native provider operation. Real provider delivery needs a durable attempt record and explicit reconciliation for an ambiguous submission. The bearer roles in the fixture do not qualify production OAuth or tenant grants. Coordinator replacement, multiple hosts, revocation, retention, restored storage rollback and hosted MCP timeout behavior need their owning acceptance proofs. Public HTTPS staging qualification is pending.

Run the harness documented in [the fixture guide](../../../fixtures/hosted-connector/README.md). It removes its temporary local storage and processes at exit. Staging deployment and cleanup are separate operations under the ascent permit.
