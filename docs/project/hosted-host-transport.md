# Authenticated host correspondence

[DIS-185](https://linear.app/outfitter/issue/DIS-185) connects the authored correspondence mailbox to a configured Studio host. The Cloudflare Durable Object and the local test server use `createHostRelay` with the same mailbox service and portable SQLite interface. The runtime supplies the WebSocket upgrade and current host/grant registry. The host uses `startConfiguredCorrespondenceHost` for directory publication, the outbound socket, local durable admission, fixed provider adapters and receipt/reply upload.

## Authority and delivery

See [recovery and operating limits](hosted-recovery.md) for the synthetic retention window, scoped event snapshots, overload behavior and the difference between a retired result and an unspent claim.

Host credentials are configured separately from actor OAuth grants. Only a unique, unexpired token verifier selects a tenant/host/incarnation. The relay rechecks that credential and current host enrollment on every frame and RPC, including after reading a streamed body. The staging directory excludes incarnations with no usable unexpired credential even when their last snapshot is fresh. Reservation and immediate-pre-submission authorization also check the original operation's actor grant and current directory target through the runtime's `authorizeOperation` callback. Host-provided principal fields never select the effective sender.

Committed mailbox intents enter a persistent per-host sequence. Resume and live admission use one consumer. A newer connection fences its predecessor. An ACK means that the host committed an exact local admission or a durable hold. Provider acceptance and reply are uploaded separately. Every queued delivery, including replay, rechecks expiry and current actor and route authorization before sending the body. A denied slot carries only an operation ID and stored intent digest for reconciliation. A matching host can restore prior evidence without a new admission. A host with no local record returns an empty acknowledgment, which advances only a withheld slot without inventing an admission. An empty acknowledgment cannot erase a previous admission. If the local envelope is unreadable or disagrees with its digest, a matching prior admission can still acknowledge the slot. The host can settle a frozen attempt against a surviving reservation, but cannot reconstruct a lost target or submit from this cache. Investigate `recovery_pending` against both ledgers. Revisit withheld work only after checking authority and explicitly requesting replay. Mutation acknowledgments return only the matching operation ID. Upgrade the host and relay together before use. A receipt must name the local message committed by that operation's transport ACK. A reply must preserve the original local message lineage.

The host maps each exact tenant/grant/actor/origin tuple to an existing local sender selected by the operator. It validates expiry, contract, target generation and route fingerprint. One local transaction creates the request-delivery inbox entry, reserves its exact native attempt, and records the operation mapping. The daemon excludes hosted-owned work even when a native attempt ends rejected. Native submission is reachable only through the existing Codex/default and Claude Project adapters, with another remote and local authority check immediately before native I/O.

The configured host owns an exclusive local ledger claim for its full lifetime, acquired before any recovery. A second live process for that database and host tuple cannot start. Crash recovery requires the kernel to confirm the prior process is absent; PID reuse or inaccessible liveness fails closed. The local ledger records submission before invoking the provider. An exact native reservation that never crossed its submission claim ends as a rejected/no-submission receipt. Unknown or interrupted work is reconciled through the frozen native attempt and never blindly submitted again. The same recipient stays held while an earlier native attempt remains uncertain. Exact recipient consumption, definitive frozen-attempt reconciliation, or an explicit operator disposition releases that barrier without rewriting the historical receipt or resubmitting the original work. Before each submission the host claims the operation at the gateway, which grants it to one process across every copy of the host's ledger. An unreachable gateway leaves the work admitted for a later attempt, and the same process may repeat a claim whose answer was lost. Receipt and reply uploads retry from persisted evidence. When the gateway delivers an operation the host already knows, the host sends its reservation, receipt and reply again. A held operation retains its local diagnostic reference. It does not claim provider acceptance. Local inspection reports admission, provider and upload state without adding conversation turns.

## Studio launcher

The source launcher is `fixtures/hosted-correspondence/host.ts`. Set `DISPATCH_HOSTED_CONFIG` to an absolute, private mode-0600 JSON file owned by the current user and `DISPATCH_HOSTED_HOST_TOKEN` in the process environment. Run `bun --no-env-file fixtures/hosted-correspondence/host.ts`. The configuration contains `identityPath` and a `host` object matching `configuredHostSchema`. Its fields are the trusted gateway origin, host tuple, pinned operation contract hash, exact sender mappings, and local provider paths. Keep credentials outside command arguments and output.

Create the isolated host, sender mapping, native target and directory grant through explicit local operator APIs before starting. The launcher does not enroll targets on incoming requests. It publishes a complete directory snapshot at startup and every minute, validates its exact ACK, and reconnects the same durable host queue after a transport loss. A policy fence places the client on hold. The default Claude Project inspector permits verified thread routes and holds coordinator routes unless a trusted runtime inspector is supplied. Coordinator replacement requires explicit relinking.

## Restore from a backup

The host and the gateway keep separate databases. Restoring one leaves it behind the other, so follow these steps instead of only copying the file back.

### Restore the Studio host

1. Stop the host. Make sure no other copy of its database is running on any machine. The exclusive ledger claim covers one database file, not its copies.
2. Restore the identity database.
3. Enroll a new host incarnation, and publish its directory under it. The restored directory sequence is behind the gateway, which refuses an older snapshot, so the old incarnation cannot start until its sequence has caught up. Do not wait for that.
4. Settle what the old incarnation left open. Its operations are not delivered to the new one. Look at the agent's own thread to see whether the work arrived before asking a caller to send it again.

If the old incarnation does run again, it does not submit the work in its ledger twice, except as listed under Limits. Work whose result reached the gateway gets that result back. Work that was claimed without a recorded result becomes `unknown` and holds its recipient until an operator settles it. Work that the host acknowledged after the backup is in neither place: the ledger has no record of it, and the gateway does not deliver it again.

### Restore the gateway

1. Stop the gateway, restore its database, and start it.
2. Restart the host once with `DISPATCH_HOSTED_REPLAY=1` (the `replay` option of `startConfiguredCorrespondenceHost`). The gateway then delivers every operation in its copy again, in order. The host answers a known operation with the same outcome, does not submit it again, and sends its reservation, receipt and reply once more. For work it had already started, the gateway takes the reservation back even when the operation has expired or its target or grant has changed since, because this step cannot permit another submission. Without this step, results that arrived after the backup stay missing for operations the host had already acknowledged.
3. Expect gaps. An operation admitted after the backup is unknown to the gateway, so a caller that retries with the same key gets a new operation, and the agent can receive that work twice. An operation that expired and had not reached the host in the restored copy is not delivered again, so its result stays missing there. Tell callers to check with the agent before repeating work sent after the backup.

Do not use the replay option with a restored host ledger. A host that no longer knows an operation gives it a new local message, which the gateway refuses, and the connection goes on hold.

### Limits

- A host that stops between its claim and its own record of the attempt reports `unknown`, although nothing was submitted. This is the safe direction.
- A host ledger copied after the host reserved an attempt but before it recorded the start of the provider call, which includes the last permission check at the gateway, can report `rejected` for work that did arrive. This happens only when the result never reached the gateway.
- Work that never started and has expired, or whose grant or target is gone, stays `admitted` on the host after a gateway restore. It is not submitted, and the gateway shows no outcome for it.
- While a restored gateway is still delivering its operations again, two messages for one agent can arrive in the opposite order. This happens only when the host asks to submit the first one just before the gateway has its reservation back, and the second one just after.
- An operation that has not started and whose saved copy on the host cannot be read is skipped, so that it does not block later work. It stays `admitted` and is never submitted.
- Update the gateway before the host. An older gateway refuses claims and replays, so the host submits nothing until the gateway is updated.
- Work submitted before the gateway kept claims has no claim. If its receipt never reached the gateway, a host ledger restored from that time can submit it again.
- Restoring both databases to the same older point removes the evidence on both sides. Treat every operation since that point as unknown.

## Qualification boundaries

Local regressions exercise the actual outbound client and relay, lost admission ACK, a restored host ledger, a restored gateway mailbox, replayed deliveries, exact result lineage, current grant denial, native-attempt mapping, unknown holds, upload recovery, and daemon ownership. The fixed provider helper is also exercised with a controlled executable to establish exactly one invocation and zero invocations after a final authority denial. The restore tests copy local SQLite files and use a fake provider. Restoring a Durable Object and enrolling a new incarnation on a real Studio host have not been tried. A controlled executable does not establish real provider acceptance. Record genuine native receipt, public HTTPS, authenticated MCP timeout, client identity and cleanup evidence separately before declaring the full cloud round trip qualified.
