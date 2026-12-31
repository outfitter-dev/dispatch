# Hosted recovery and operating limits

December 31, 2026 · DIS-93 · Synthetic staging policy. No public rollout or live client qualification.

## Message lifetime

The caller chooses a fixed UTC deadline no more than 24 hours after admission. A retry must use the same operation key, content, destination and deadline. Renewing a login does not transfer ownership. The logical sender, tenant, grant, actor and frozen origin binding must still match. A change to the request under that key conflicts.

| Evidence | Availability in this fixture | What remains |
| --- | --- | --- |
| Request body | Executable until the request deadline. The owner can inspect it for another 24 hours. The restricted connector omits it. | The gateway keeps the operation key, digest, origin binding and host identity. |
| Reply and provider result | Recoverable until 24 hours after the request deadline, including when the receipt arrived late. | Only lineage IDs and the spent claim survive at the gateway. A restored claimant gets no private result. A possible prior submission stays unknown. |
| Host delivery event | Readable for the same recovery window. | The per-incarnation sequence, operation ID and intent digest survive as a tombstone. |
| Dedupe and claims | Retained for the lifetime of this disposable workspace. | There is no key recycling or automatic reuse after a purge. Monitor their growth separately. |

After the window, authorized sends with the original key, inspections and waits report `result_expired`. A different owner gets no information about whether an operation existed. A response buffered across a purge is withheld. Check with the recipient before considering any new operation. Timeouts, empty acknowledgments and expired results do not establish receipt or completion.

The gateway removes both payload copies in the same SQLite transaction. A new staging admission or an overdue replay slot can reclaim up to 100 entries at a time through `purgeExpired()`. A heartbeat can continue a backlog. Read checks apply immediately even when physical cleanup lags. A purged in-flight slot forces a reconnect. A late ACK cannot populate a retired slot. An idle deployment has no background deletion guarantee.

The host checks the gateway before uploading private results. Only gateway-confirmed expiry retires the host's cached copy. Skip a cleared envelope only when the ledger also records `result_expired` and a terminal or held state. An empty envelope alone can indicate damage. A matching redelivery can supply the missing deadline. If the local envelope is unreadable, probe the gateway before using a receipt or classifying an earlier attempt. A spent claim without a result remains unknown and holds that recipient, even if a backup shows only a reservation and the result window is still open. An unreadable cache never permits a fresh provider attempt. Clock skew, failed requests and missing responses cannot authorize cleanup. A restored host with a spent claim and no surviving result retains the recipient hold until local evidence resolves it. Local inbox messages, provider transcripts, unresolved attempt evidence and backups have separate owners. The fixture does not erase those records or guarantee physical erasure of SQLite pages. Choose retention and backup policy before accepting real data.

## Saturation and observation

The following limits are conservative test inputs. Capacity and cost on paid or free infrastructure still need measurements.

| Limit | Per grant | Per tenant |
| --- | ---: | ---: |
| Pending operations | 32 | 128 |
| Pending admission bytes, encoded UTF-8 receipt including route | 256 KiB | 1 MiB |
| Retained operations including settled results | 256 | 1,024 |
| Concurrent blocking waits in one mailbox instance | 4 | 16 |

Admission checks run in the insert transaction after owner and dedupe checks. `mailbox_full` refuses new work. Settlement, exact retries and direct inspection remain available. Waits are at most 10 seconds. Zero-time reads use no blocking slot. On `wait_limit`, inspect later with the same ID. One grant cannot use the whole tenant budget. Multiple grants can collectively saturate it. The queue preserves per-host order and does not promise equal service under every workload.

An authorized operator can use the internal host queue's `events(afterOperationId)` view. It returns up to 100 sequence numbers, operation IDs and local admission states for one tenant, host and incarnation. Use the last emitted operation ID for the next page. `watermark` bounds that page. `partial` identifies a missing range. `cursor_expired` returns a new snapshot from the first retained event. A missing or foreign cursor fails closed. A transport rewind can skip known tombstones only. A missing row needs reconciliation.

## Local checks

Run these with synthetic data in the linked checkout using Bun 1.4.2.

```sh
bun test __tests__/hosted-retention*.test.ts __tests__/hosted-quotas.test.ts __tests__/hosted-queued-revocation.test.ts __tests__/quiet-mcp.test.ts
```

Cases cover a failed purge transaction, a stale host backup, a lost reply acknowledgment, an outstanding delivery during cleanup, out-of-order expiry, 101 retired operations ahead of current work, final MCP authorization and sustained admission pressure. No test result establishes real provider acceptance, continuity after simultaneous ledger loss or an approved production deletion policy.
