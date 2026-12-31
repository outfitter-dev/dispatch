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

## Compare observations before taking action

December 31, 2026 · DIS-93. The operator has three views. Collect only the timestamp, source revision, contract hash, scoped operation reference, status and counts needed for the incident. Never copy authorization headers, challenges, payloads, labels or files into a report.

1. **Offline configuration.** The [station preview](hosted-host-transport.md#studio-launcher) lists directory field names and the number of configured sender mappings. An enrolled operator can also inspect the directory projection with `source.preview()` without publishing or consuming a sequence. It returns enrolled, active, relink-required and omitted counts. Check omissions against the current binding generation and the station's enrollment audit.
2. **Station.** Inspect the local switch and checkpoint even during a gateway outage. The running launcher reports its connection, last pong and publication state. Use local `inspect(operationId)` to distinguish admission, last error, provider outcome and receipt or reply upload. An absent upload may mean there is no result yet. A provider refusal or unknown outcome needs exact local evidence. No independent wake service is active here.
3. **Gateway.** A separately authorized operator can read `GET /operator/status` with the same private operator header as the grant registry. The response is uncached. It exposes the observation time, active registry count, data-object SQLite size and the first 100 station slots in private configuration order. Check `partial` before treating an absence as evidence. A read participates in the continuity checkpoint. It cannot renew a lease, publish or drain work.

Each slot reports active grant matches, eligibility of the configured credential, snapshot state, count and age, and the observed socket lease. Slot numbers start at zero and change with configuration order. Publication age uses the older of generation and gateway receipt. A future or missing clock sample yields no age. A fresh publication can coexist with an absent socket or an expired credential. A live lease reports age since confirmation and whether an envelope awaits admission. It says nothing about provider availability or a person's presence.

The operator backlog counts unexpired requests without a reservation or result and reports the oldest such age. Reservations awaiting results can outlast the request deadline. Unknown provider receipts remain visible through the result window, even if later reconciled locally. Escalate a growing queue, uncertain delivery, stale directory, expired or ambiguous credential, or disagreement between observers. Do not infer that a second send is safe from zero counts.

When revoking, stop local ingress, suspend the grant at the gateway and remove the exact local enrollment under the approved procedure. Check the registry change privately, then verify the count, new publication and refusal of further access. Aggregate counts alone cannot identify a revoked grant. Check queued and in-flight operations independently. Preserve private continuity and attempt evidence until the operator resolves any uncertainty.

## Measured workload and rollout gates

December 31, 2026 · Local measurement. The [isolated SDK proof](../../fixtures/quiet-staging/README.md#local-interactive-proof) ran on Bun 1.4.2 with MCP client 2.4.0, Miniflare 5.20261208.1, workerd 1.20261208.1, outbound host protocol v2 and exclusive tool manifest `8789aece74f2acc0b0ea7f0f063a59787c3e108f77802ae16564713459c2908e`. The synthetic responder handles one armed request at a time. It reserves, acknowledges admission, claims submission, checks authorization and records a simulated receipt and a correlated reply. There is no native provider.

One run of 25 sequential warm operations measured wall-clock time from the gateway's persisted creation timestamp. Percentiles use nearest rank.

| Last observed step | p50 | p95 |
| --- | ---: | ---: |
| Outbound station receives the operation on loopback | 1 ms | 2 ms |
| Station receives the gateway acknowledgment of its reply | 11 ms | 14 ms |
| SDK observes the reply through `message.wait` | 35 ms | 37 ms |

The 25 samples produced 175 HTTP requests with 33,894 bytes of request bodies on the SDK and station bridge. The data object's SQLite allocation grew from 131,072 to 188,416 bytes. This excludes setup, the status samples, headers, responses, socket traffic, internal calls and witness storage. Allocation grows in pages. Do not extrapolate throughput or a monthly bill. The loopback run measures neither public latency nor provider response time.

Proposed rollout requires an independent decision at each step.

1. **Source and local rehearsal.** Clear current-head reviews including all P0–P2 findings. Pin the tool manifest, issuer, wire version and staging bundle. Rehearse permission denial, restore, interruption, retention and teardown with synthetic data. Review exposed fields and agree on allowed retention, audience and a cost ceiling before requesting any hosted action.
2. **One approved test workspace and one opt-in station.** Start disabled. Verify enrollment and continuity, then measure synthetic warm delivery and reconnect under known load. Capture gateway, host and SDK times separately. Require p95 under one second to the host, a correlated answer for every accepted sample and zero duplicate submissions. Measure CPU, requests, reads, writes, storage, socket duration and egress including the witness. Stop if actual usage is unavailable or exceeds the approved budget.
3. **Second station.** After separate authorization, repeat with Mini while Studio sleeps and after it wakes. Require wrong-host denial, old-incarnation fences, bounded queues and a fresh authorized operation after recovery. Preserve provider acceptance, reply and acknowledgment separately. Keep real sign-in, private data, provider actions and production release behind their own gates.

On identity drift, an unexpected grant, an unknown submission, a lost checkpoint or a cost breach, halt new remote admissions and disable station ingress. Preserve both sides of the ledger. Drain known uploads only under verified authority. Reconcile held attempts without replay, retain independent local use and obtain a separate cleanup decision. Never roll the witness back with the data object.

## Synthetic role scripts

The [DIS-181 scripts](../../fixtures/hosted-correspondence/faults/README.md) exercise the Mini and Studio roles separately with in-process fixtures. They record scoped receipts and the last proven step for each fault. They have no live mode. Keep the actual two-host gate separate.

## Local checks

Run these with synthetic data in the linked checkout using Bun 1.4.2.

```sh
bun --no-env-file test __tests__/hosted-diagnostics.test.ts __tests__/hosted-host-liveness.test.ts
bun --no-env-file test __tests__/hosted-station*.test.ts __tests__/hosted-directory-lease.test.ts __tests__/hosted-directory-source.test.ts
bun test __tests__/hosted-retention*.test.ts __tests__/hosted-quotas.test.ts __tests__/hosted-queued-revocation.test.ts __tests__/quiet-mcp.test.ts
```

Cases cover a failed purge transaction, a stale host backup, a lost reply acknowledgment, an outstanding delivery during cleanup, out-of-order expiry, 101 retired operations ahead of current work, final MCP authorization and sustained admission pressure. No test result establishes real provider acceptance, continuity after simultaneous ledger loss or an approved production deletion policy.
