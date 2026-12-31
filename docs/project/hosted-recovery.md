# Hosted recovery and operating limits

December 31, 2026 · DIS-93 · Synthetic staging policy. No public rollout or live client qualification.

## Gateway continuity before recovery

December 31, 2026 · Implemented for disposable staging. This supersedes the earlier instruction to restart directly on a restored gateway. A local reproduction with a backup older than admission, identical request key and fixed expiry produced a second operation and two synthetic submissions. Post-admission replay alone cannot cover that gap.

One named SQLite Durable Object stores correspondence. A different named object in the same namespace keeps a single checkpoint outside the data object's restore set. The public Worker can route only to the data object. Explicit operator initialization is allowed on an empty namespace once. Only this call can seed the registry alongside the new checkpoint. Reopening requires the original issuer, grant record and full count of retired and current mailboxes. The data object must prove its most recent checkpoint before it can initialize services, read private data, update grants, accept a connection or apply socket input. It refuses absent or incompatible hosted tables and missing registry or link settings on reopen.

Each group of overlapping calls shares one exclusive claim so a waiting client can receive a reply. The independent object consumes the previous checkpoint before work starts. The active claim stays outside the backed-up database. When the last call returns, the data object writes a new random checkpoint and schema digest, then seals it with the independent object. The claim and seal add two internal requests per non-overlapping group, including discovery and heartbeats. Both storage and internal requests count toward the staging budget.

An unmatched checkpoint, interrupted transition, lost witness response or crash while active can hold the workspace even when no work was lost. Expect HTTP 503 with `continuity_unavailable`. Do not clear the checkpoint, reinitialize over prior data, edit the witness or retry the original send. Preserve both ledgers, stop ingress and reconcile each operation with its owner. Use a fresh namespace, new incarnation and explicit grants after separate approval when continuity cannot be proved.

The guarantee covers whole transactional data-object snapshots with a current independent object. A simultaneous rollback or loss of both objects cannot be detected from their contents. Selectively replacing rows, copying an entire namespace or trusting a previous operator credential after loss is unsupported. Never serve such a copy. A schema mismatch or missing singleton check catches some interrupted migrations, not arbitrary corruption.

`bun --no-env-file fixtures/quiet-staging/proof/restore.mjs` exercises pinned workerd with disposable local storage and no allowed outbound service. It starts clean, enrolls and revokes a synthetic grant, combines only the old data object with the current witness, and tests refusal of reads, writes, reinitialization and damaged table or singleton state. Real Durable Object point-in-time recovery, resource consumption in a deployed account and operational re-enrollment remain untested.

## Station continuity

The launcher binds an independent local checkpoint to the gateway origin, tenant, host, incarnation, identity file and control file. Enrollment records both file identities. A separate copy of an enabled control cannot override a later offline disable on restart. Identity and directory keys must match exactly. Leading or trailing whitespace is refused before enrollment, publication or revocation. First enrollment refuses a prior directory sequence or admission for this incarnation. A clean start consumes a sealed checkpoint before recovery or opening a connection. The running process rechecks the claim and file identities as it accepts work. Shutdown must still own those files before sealing. Removing, linking or replacing a file can leave the checkpoint active and requires operator investigation.

Use the [operator procedure](hosted-host-transport.md#studio-launcher) to disable ingress even if the host is offline. The local switch survives restarts. A disabled station can still use its own local inbox. Reconciliation and old receipts stay scoped to the old incarnation. An unresolved earlier attempt blocks its recipient across incarnations in the same ledger.

Restoring earlier control bytes into the original file in place, a simultaneous restore of the station and its independent control, a copied credential presented outside this launcher or a selective change to individual ledger rows is outside this guarantee. Never copy these files together. A missing attempt cannot be reconstructed from a new incarnation. Isolate all copies and preserve evidence before separately authorizing revocation and replacement.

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
bun --no-env-file test __tests__/hosted-station*.test.ts __tests__/hosted-directory-lease.test.ts __tests__/hosted-directory-source.test.ts
bun test __tests__/hosted-retention*.test.ts __tests__/hosted-quotas.test.ts __tests__/hosted-queued-revocation.test.ts __tests__/quiet-mcp.test.ts
```

Cases cover a failed purge transaction, a stale host backup, a lost reply acknowledgment, an outstanding delivery during cleanup, out-of-order expiry, 101 retired operations ahead of current work, final MCP authorization and sustained admission pressure. No test result establishes real provider acceptance, continuity after simultaneous ledger loss or an approved production deletion policy.
