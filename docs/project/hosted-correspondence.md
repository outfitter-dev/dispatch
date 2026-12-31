# Hosted correspondence service

[DIS-91](https://linear.app/outfitter/issue/DIS-91) and [DIS-180](https://linear.app/outfitter/issue/DIS-180) own this service's admission and return path. The December 10, 2026 implementation supplies a durable local SQLite service and portable schemas for the authenticated hosted surface. Real OAuth clients and Cloudflare transport composition still require their recorded acceptance tests.

## Admission and ownership

`createHostedCorrespondence` receives an already authenticated caller from its integration layer. Every public operation resolves the caller's independent session capability through `resolveSender`. The resolver must recheck the current OAuth grant and enrollment, including explicit relink state. A provider session marker supplies correlation only. A dedicated grant constrained to one mailbox can supply an explicitly configured resolver instead.

The caller cannot select its tenant, grant, actor, or origin mailbox through tool arguments. `resolveTarget` checks the effective caller's current grant and returns an enrolled target. Admission freezes its logical target, host, host incarnation, binding generation, route fingerprint, contract hash and expiry. The public schemas omit native provider IDs and credentials. Bodies and replies have bounded lengths.

Admission commits before returning. Its idempotency key is scoped to tenant, grant, actor and originating conversation. An exact retry returns the original operation, including after restart or expiry. Changing the request under that key fails with `operation_conflict`. A revoked or changed origin cannot use direct operation IDs to read the old mailbox.

On December 31, 2026, [DIS-213](https://linear.app/outfitter/issue/DIS-213) bound the return path to the verified conversation, generation and route fingerprint. The gateway stores a private fingerprint in the same transaction as admission. Directory-backed origins also include the station and incarnation. A renewed credential can recover the receipt while the verified route stays the same. A different coordinator cannot retrieve the old receipt by direct ID, a wait or a retry, even if the conversation ID is unchanged. Missing historical bindings fail closed. Never infer yesterday's return owner from today's directory or resend uncertain work.

A late authenticated host reply can settle the original admission using its original local message ID. It cannot settle a replacement operation or report the replacement as ready. The reply may be stored even when the original caller has lost access. The host saves the selected reply before upload. If the gateway commits it and loses the response, reopening both stores and retrying yields one logical reply and no further native submission.

## Host collection and execution

`pending(host, limit, after?)` returns a bounded page for the authenticated host's exact tenant and incarnation. Cursor IDs must belong to that host. Expired, unreserved requests are omitted. Reserved requests without a receipt remain available for reconciliation. The internal host envelope includes sender grant identifiers so the host can apply final local authority checks.

`reject` records a typed final local denial before reservation, without inventing a local inbox message ID. A rejected operation leaves the pending queue and remains inspectable. Once reserved, the host must reconcile its local admission and attempts instead of reporting a pre-admission rejection. The one reason accepted later is `reply_too_large`, described below.

Before reservation, the host ends a request with the first reason that applies:

| Reason | The host found |
| -- | -- |
| `authority_denied` | The envelope names another tenant, host or host incarnation, or its sender no longer has a local grant and mailbox |
| `expired` | The request's expiry has passed |
| `contract_mismatch` | The request was admitted under a different contract hash than the one this host runs |
| `target_changed` | The enrolled thread is gone, archived, unmanaged, or bound to another generation or native thread |
| `provider_unavailable` | The host has no provider route for the thread, or the text holds a NUL character no provider accepts |

None of these creates a local inbox message or provider attempt. If one of them first appears after reservation but before the local inbox commit, the host holds the operation instead.

The host validates the envelope's current contract and target binding, rechecks grant authority and expiry, then calls `reserve` with the locally resolved target. A changed generation fails. Reservation by itself does not authorize another provider submission. The host must atomically map the operation ID to an existing durable local inbox admission using its local idempotency key before provider I/O. After a lost response, reconcile that local mapping and delivery attempt. Do not submit the provider turn again merely because a gateway receipt is missing.

`claimSubmission` grants each reserved operation's provider submission to one host process and keeps that record for good. The process names itself with a random ID that it never stores, so it can repeat a claim whose answer was lost, while a copy of its ledger cannot. The host asks for it before provider I/O. The local ledger already prevents a second submission, but a ledger restored from a backup, or copied to another machine, has forgotten its attempt. The gateway then refuses the claim and returns the provider receipt it holds, if any. A refused host never submits. It takes over the recorded receipt, or records the outcome as unknown when there is none. The claim checks the host but not the sender's grant, so that a host still learns about earlier work after a revocation. It does not authorize a submission; the separate grant check does.

`recordReceipt` commits the local inbox message ID and provider outcome independently. Repeating an identical receipt returns it. Changed receipts fail, and one local message cannot be attached to multiple operations in the same host incarnation. An unknown outcome remains held for explicit reconciliation. The service does not retry provider work.

## Replies and quiet inspection

The authenticated host uploads a reply with the exact original local message ID and durable local reply ID. The service derives the origin mailbox from the original admitted operation. A different `replyToLocalMessageId` fails. An identical reply upload returns the original reply. Changed reply content fails. A reply can be recorded after an unknown provider outcome because it independently proves a recipient response. Provider rejection cannot acquire a reply.

A hosted reply body holds at most 16,384 characters, while a local inbox body can be larger. The host uploads the first local reply that fits. If none fits, it ends the operation with the rejection reason `reply_too_large` and never truncates the text. The provider receipt still shows that the message was accepted, so the caller should not resend it. The full reply stays in the host's local inbox. The operation is then final and cannot acquire a reply.

`inspect` and `wait` recheck ownership and capability. A bounded wait checks persisted state immediately and after every sleep, avoiding a missed fast reply. Timeout returns the same durable operation ID and current receipt. Rejection returns promptly as a terminal result. Request cancellation rejects the wait while preserving admission. Receipt lookup, host recovery and retries therefore need no status messages in provider conversations.

## Verified boundary

The service tests cover restart and lost-response retries, a submission claim granted to one process across restarts, wrong-owner direct ID reads, revocation during waiting, frozen generation, host incarnation, bounded host pagination, local receipt collision, reply lineage and conflict, held unknown outcome, and fast-reply waiting. These are deterministic service checks. The local inbox commit, final local authority, authenticated HTTP/host entrypoints and actual cloud-client execution remain integration requirements.
