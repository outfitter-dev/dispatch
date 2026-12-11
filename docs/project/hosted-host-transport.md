# Authenticated host correspondence

[DIS-185](https://linear.app/outfitter/issue/DIS-185) connects the authored correspondence mailbox to a configured Studio host. The Cloudflare Durable Object and the local test server use `createHostRelay` with the same mailbox service and portable SQLite interface. The runtime supplies the WebSocket upgrade and current host/grant registry. The host uses `startConfiguredCorrespondenceHost` for directory publication, the outbound socket, local durable admission, fixed provider adapters and receipt/reply upload.

## Authority and delivery

Host credentials are configured separately from actor OAuth grants. Only a unique, unexpired token verifier selects a tenant/host/incarnation. The relay rechecks that credential and current host enrollment on every frame and RPC. Reservation and immediate-pre-submission authorization also check the original operation's actor grant and current directory target through the runtime's `authorizeOperation` callback. Host-provided principal fields never select the effective sender.

Committed mailbox intents enter a persistent per-host sequence. Resume and live admission use one consumer. A newer connection fences its predecessor. An ACK means that the host committed an exact local admission or a durable hold. Provider acceptance and reply are uploaded separately. A receipt must name the local message committed by that operation's transport ACK. A reply must preserve the original local message lineage.

The host maps each exact tenant/grant/actor/origin tuple to an existing local sender selected by the operator. It validates expiry, contract, target generation and route fingerprint. One local transaction creates the request-delivery inbox entry, reserves its exact native attempt, and records the operation mapping. The daemon excludes hosted-owned work even when a native attempt ends rejected. Native submission is reachable only through the existing Codex/default and Claude Project adapters, with another remote and local authority check immediately before native I/O.

The local ledger records submission before invoking the provider. Unknown or interrupted work is reconciled through the frozen native attempt and never blindly submitted again. Receipt and reply uploads retry from persisted evidence. A held operation retains its local diagnostic reference. It does not claim provider acceptance. Local inspection reports admission, provider and upload state without adding conversation turns.

## Studio launcher

The source launcher is `fixtures/hosted-correspondence/host.ts`. Set `DISPATCH_HOSTED_CONFIG` to an absolute, private mode-0600 JSON file owned by the current user and `DISPATCH_HOSTED_HOST_TOKEN` in the process environment. Run `bun --no-env-file fixtures/hosted-correspondence/host.ts`. The configuration contains `identityPath` and a `host` object matching `configuredHostSchema`. Its fields are the trusted gateway origin, host tuple, pinned operation contract hash, exact sender mappings, and local provider paths. Keep credentials outside command arguments and output.

Create the isolated host, sender mapping, native target and directory grant through explicit local operator APIs before starting. The launcher does not enroll targets on incoming requests. It publishes a complete directory snapshot at startup and every minute, validates its exact ACK, and reconnects the same durable host queue after a transport loss. A policy fence places the client on hold. The default Claude Project inspector permits verified thread routes and holds coordinator routes unless a trusted runtime inspector is supplied. Coordinator replacement requires explicit relinking.

## Qualification boundaries

Local regressions exercise the actual outbound client and relay, lost admission ACK, exact result lineage, current grant denial, native-attempt mapping, unknown holds, upload recovery, and daemon ownership. The fixed provider helper is also exercised with a controlled executable to establish exactly one invocation and zero invocations after a final authority denial. A controlled executable does not establish real provider acceptance. Record genuine native receipt, public HTTPS, authenticated MCP timeout, client identity and cleanup evidence separately before declaring the full cloud round trip qualified.
