# Authenticated host correspondence

[DIS-185](https://linear.app/outfitter/issue/DIS-185) connects the authored correspondence mailbox to a configured Studio host. The Cloudflare Durable Object and the local test server use `createHostRelay` with the same mailbox service and portable SQLite interface. The runtime supplies the WebSocket upgrade and current host/grant registry. The host uses `startConfiguredCorrespondenceHost` for directory publication, the outbound socket, local durable admission, fixed provider adapters and receipt/reply upload.

## Authority and delivery

See [recovery and operating limits](hosted-recovery.md) for the synthetic retention window, scoped event snapshots, overload behavior and the difference between a retired result and an unspent claim.

Host credentials are configured separately from actor OAuth grants. Only a unique, unexpired token verifier selects a tenant/host/incarnation. The relay rechecks that credential and current host enrollment on every frame and RPC, including after reading a streamed body. The staging directory excludes incarnations with no usable unexpired credential even when their last snapshot is fresh. Reservation and immediate-pre-submission authorization also check the original operation's actor grant and current directory target through the runtime's `authorizeOperation` callback. Host-provided principal fields never select the effective sender.

Committed mailbox intents enter a persistent per-host sequence. Resume and live admission use one consumer. Only the active socket lease may write. An expired or closed connection cannot act for a successor. An ACK means that the host committed an exact local admission or a durable hold. Provider acceptance and reply are uploaded separately. Every queued delivery, including replay, rechecks expiry and current actor and route authorization before sending the body. A denied slot carries only an operation ID and stored intent digest for reconciliation. A matching host can restore prior evidence without a new admission. A host with no local record returns an empty acknowledgment, which advances only a withheld slot without inventing an admission. An empty acknowledgment cannot erase a previous admission. If the local envelope is unreadable or disagrees with its digest, a matching prior admission can still acknowledge the slot. The host can settle a frozen attempt against a surviving reservation, but cannot reconstruct a lost target or submit from this cache. Investigate `recovery_pending` against both ledgers. Revisit withheld work only after checking authority and explicitly requesting replay. Mutation acknowledgments return only the matching operation ID. Upgrade the host and relay together before use. A receipt must name the local message committed by that operation's transport ACK. A reply must preserve the original local message lineage.

The host maps each exact tenant/grant/actor/origin tuple to an existing local sender selected by the operator. It validates expiry, contract, target generation and route fingerprint. One local transaction creates the request-delivery inbox entry, reserves its exact native attempt, and records the operation mapping. The daemon excludes hosted-owned work even when a native attempt ends rejected. Native submission is reachable only through the existing Codex/default and Claude Project adapters, with another remote and local authority check immediately before native I/O.

The configured host owns an exclusive local ledger claim for its full lifetime, acquired before any recovery. A second live process for that database and host tuple cannot start. Crash recovery requires the kernel to confirm the prior process is absent; PID reuse or inaccessible liveness fails closed. The local ledger records submission before invoking the provider. An exact native reservation that never crossed its submission claim ends as a rejected/no-submission receipt. Unknown or interrupted work is reconciled through the frozen native attempt and never blindly submitted again. The same recipient stays held while an earlier native attempt remains uncertain. Exact recipient consumption, definitive frozen-attempt reconciliation, or an explicit operator disposition releases that barrier without rewriting the historical receipt or resubmitting the original work. Before each submission the host claims the operation at the gateway, which grants it to one process across every copy of the host's ledger. An unreachable gateway leaves the work admitted for a later attempt, and the same process may repeat a claim whose answer was lost. Receipt and reply uploads retry from persisted evidence. When the gateway delivers an operation the host already knows, the host sends its reservation, receipt and reply again. A held operation retains its local diagnostic reference. It does not claim provider acceptance. Local inspection reports admission, provider and upload state without adding conversation turns.

## Host wire version 2

Upgrade both ends together. The strict version 2 frames fail closed against a version 1 peer. A new connection has 10 seconds to resume, receive a private lease in its welcome, publish its directory and signal readiness. The relay requires a successful directory write under that exact lease before it accepts readiness, rewinds a cursor or releases work. It confirms readiness with a pong. Late handshakes and heartbeats cannot revive an expired lease, including after sleep. Every host RPC, including directory updates, requires both the host bearer and the current `x-dispatch-host-lease` header. The relay checks the lease again after reading the request. The client rechecks its local deadline before starting an RPC and after receiving headers and the response body. A late response cannot authorize a provider call after expiry or on a replacement socket. Keep both values out of status, logs and issue comments.

The gateway accepts only the relay’s explicit HTTP 409 `host_request_rejected` under the current lease as a claim refusal. Even a refusal cannot settle an interrupted submission. A malformed request, an unreadable ledger, a claim that includes both a grant and a prior receipt, or a refused recovery probe leaves recovery pending. Probe the same claim after communication or storage recovers. If the claim was spent and its result is missing, keep the recipient on hold and report `unknown`.

A second connection cannot displace a healthy owner. An occupied lease and a directory storage outage are temporary refusals. A valid credential with a lost or expired lease receives HTTP 503 and must perform a new handshake even if the socket close has yet to arrive. Missing credentials, revoked enrollment and an incorrect lease for a live owner still deny access. The station backs off and retries without evicting the owner or advancing an unconfirmed snapshot. The client pings every 15 seconds. A silent peer loses its lease after 45 seconds and outgoing notifications cannot renew it. Transient failures use a randomized delay starting at 250–500 ms and growing to 15–30 seconds. A revoked owner yields immediately to a valid rotated credential. A policy close, directory rejection or mismatched publication receipt puts the client on hold. A credential refused with HTTP 401 before the WebSocket upgrade can still appear as a retrying connection because the client receives no policy close. Check credential expiry separately. After a lost response the same process confirms the identical pending snapshot, then publishes fresh local routes before signaling readiness. Investigate the enrollment, sequence and incarnation before restarting a held client. Never restart repeatedly to advance a stale counter. A copied bearer can still present itself when the enrolled host is absent. Revoke it and replace the incarnation before restoring a copied machine.

## Studio launcher

December 31, 2026 · DIS-93. The local switch and separate checkpoint replace automatic restart after restore. These instructions describe an explicitly authorized operator session. The launcher opens a connection and can submit to a provider. Never point a rehearsal at a real host.

Before the first checkpoint, use the local operator APIs to create the isolated identity, host, sender and native target. Use `createStudioDirectorySource(...).enroll(...)` for each authorized origin or destination under the exact host incarnation and binding generation. Do not publish yet. Legacy directory rows have no incarnation and cannot authorize a replacement. The launcher creates no enrollment from a remote request. Verified Claude Project threads are eligible. Coordinators require an explicit trusted inspector and relinking after replacement.

Point `DISPATCH_HOSTED_CONFIG` at an absolute, private JSON file. Use mode 0600 for files and 0700 for containing directories, owned by the operator. Use distinct regular files without links. Supply all three fields.

- `identityPath` names an absolute, initialized identity database. Missing hosts and uninitialized databases fail before enrollment.
- `controlPath` names a new absolute SQLite file kept outside the identity backup and any synchronized folder. The first enrollment creates it exclusively. Retain it across normal restarts.
- `host` matches [configuredHostSchema](../../src/hosted/configured-host.ts). Pin `gatewayOrigin`, `host` (tenant, host ID and incarnation), `expectedContractHash`, `claudePath`, optional `codexPath` and exact `senderMappings`. Keep credentials out of configuration, arguments and logs.

Before enrollment, `bun --no-env-file fixtures/hosted-correspondence/control.ts preview` validates the private configuration and reports only the sender mapping count and directory field names. Preview, enrollment and enablement require the same gateway origin and host ID as startup. Use the bare HTTPS origin, with no resource path, query or user information. Only loopback can use HTTP. Preview opens neither database and contacts no service. The directory shares the station and tenant identity, incarnation, clock, sequence and selected entries with the gateway. Each entry includes the grant, actor, conversation ID, operator label, generation, route fingerprint, contract and state. Use neutral labels. An initialized directory source can report projected enrollment counts through `preview()` without advancing the sequence. See [observer differences](hosted-recovery.md#compare-observations-before-taking-action).

Use the operator commands separately. Enrollment starts disabled. Verify the private configuration and grants before enabling. Enabling by itself opens no connection.

```sh
bun --no-env-file fixtures/hosted-correspondence/control.ts enroll
bun --no-env-file fixtures/hosted-correspondence/control.ts status
bun --no-env-file fixtures/hosted-correspondence/control.ts enable
```

Only for a separately approved launch, supply one printable bearer from an owner-only mode-0600 regular file on standard input. The launcher refuses the old bearer environment variable because provider children can inherit it even after the parent deletes it in JavaScript. Protect the file and its directory separately from backups.

```sh
unset DISPATCH_HOSTED_HOST_TOKEN
bun --no-env-file fixtures/hosted-correspondence/host.ts < "$PRIVATE_HOST_TOKEN_FILE"
```

Startup waits for one handshake or refusal. The launcher publishes during connection and every minute. Check both connection and directory state. A local switch cannot prove gateway reachability. To stop remote ingress independently of the network, credential or identity database, use the following command with the original configuration and control file.

```sh
bun --no-env-file fixtures/hosted-correspondence/control.ts disable
```

Disabling prevents new remote admissions and submissions, including after an in-flight authorization check. A refusal at the final authorization check records a preflight rejection against the exact frozen attempt. A failed rejection cannot add a new held message body after shutdown. Disabling cannot cancel a provider call that already started. If its result is lost, the recipient stays held. Leave local inbox use available. Send SIGINT or SIGTERM to the owned launcher and wait for shutdown to drain in-flight work and seal the checkpoint. Recheck `status`. A disabled but active checkpoint still needs a clean stop. Re-enable only after a sealed checkpoint and a new decision to resume. A held process does not reconnect on its own.

## Restore from a backup

### Restore the Studio host

1. Disable remote ingress and isolate every copy. Preserve both the identity database and independent control file with their SQLite sidecars. Do not start a restored copy to see whether it works.
2. Compare the last gateway claim and receipt, local ledger and native attempt evidence for every potentially affected operation. Record missing evidence as unknown. Keep the recipient held while submission is uncertain, even after replacing an incarnation.
3. If the identity or control was restored, copied, lost or left active after a crash, keep it offline. Retire the old gateway authority and bearer under separate approval. An unchanged path, a valid bearer or a new directory sequence cannot establish continuity.
4. Only after reconciliation and authorization, use a fresh incarnation, new private control path, fresh credential and explicit directory grants. Recheck sender mappings and lease before any work. Neither receipts nor queued work transfer to a replacement.

See [station continuity](hosted-recovery.md#station-continuity) for the guarantee and its limits.

### Restore the gateway

**Superseded December 31, 2026.** The original restart-and-replay procedure could duplicate execution for an operation missing from the backup. Follow [gateway continuity before recovery](hosted-recovery.md#gateway-continuity-before-recovery). Keep the separate checkpoint object current and offline from the restore procedure. Treat a missing or mismatched checkpoint as a hold. Neither an empty queue nor successful login proves continuity.

Only a verified continuous ledger may request the optional one-start replay with `DISPATCH_HOSTED_REPLAY=1`. A known admission can restore its reservation, receipt and exact reply without permission to submit again. An unknown pre-backup operation needs operator reconciliation. Never replay into a restored host ledger.

### Limits of replay and legacy recovery

These observations describe synthetic recovery with partial or older ledgers. The current launcher holds suspect restores before opening the connection.

- A host that stops between its claim and its own record of the attempt reports `unknown`, although nothing was submitted. This is the safe direction.
- A backup taken between reservation and provider invocation cannot prove rejection if the gateway already spent the claim. When the gateway has no result, a restored reservation becomes `unknown` and holds the recipient until reconciliation.
- Work that never started and has expired, or whose grant or target is gone, stays `admitted` on the host after a gateway restore. It is not submitted, and the gateway shows no outcome for it.
- While a restored gateway is still delivering its operations again, two messages for one agent can arrive in the opposite order. This happens only when the host asks to submit the first one just before the gateway has its reservation back, and the second one just after.
- An operation that has not started and whose saved copy on the host cannot be read is skipped, so that it does not block later work. It stays `admitted` and is never submitted.
- Upgrade both ends together offline. Leave the station disabled until both implement wire version 2.
- Work submitted before the gateway kept claims has no claim. If its receipt never reached the gateway, a host ledger restored from that time can submit it again.
- Restoring both databases to the same older point removes the evidence on both sides. Treat every operation since that point as unknown.

## Qualification boundaries

Local regressions exercise the actual outbound client and relay, lost admission ACK, a restored host ledger, a restored gateway mailbox, replayed deliveries, exact result lineage, current grant denial, native-attempt mapping, unknown holds, upload recovery, and daemon ownership. The fixed provider helper is also exercised with a controlled executable to establish exactly one invocation and zero invocations after a final authority denial. The restore tests copy local SQLite files and use a fake provider. Restoring a Durable Object and enrolling a new incarnation on a real Studio host have not been tried. A controlled executable does not establish real provider acceptance. Record genuine native receipt, public HTTPS, authenticated MCP timeout, client identity and cleanup evidence separately before declaring the full cloud round trip qualified.
