# Quiet hosted MCP

[DIS-184](https://linear.app/outfitter/issue/DIS-184) integrates the authenticated inventory, verified session links and durable correspondence services. `createQuietMcp` takes runtime-provided service ports. Its runtime import graph has no SQLite implementation. A Cloudflare deployment must supply durable implementations for those ports and the current grant and directory resolvers.

The public graph authors inventory list/get, session link/confirm/renew and message send/inspect/wait. The same Trails graph supplies schemas, safety annotations and the SHA-256 manifest. Host reservation, provider receipts, reply upload and operator reconciliation use separately authenticated host or local operator boundaries.

On December 31, 2026, [DIS-212](https://linear.app/outfitter/issue/DIS-212) added a connector profile with four authored tools. It exposes inventory list, message send, inspect and wait. The staging reader lists only other fresh, active, unambiguous destinations authorized for this tenant, grant and actor. Their readiness is unknown. The receipt contains the logical ID, destination ID, timestamps, rejection, provider state and reply text when present. It omits the submitted body, sender, private routing evidence, local IDs and provider references. Enrollment, command execution, launching sessions and reply uploads stay outside this profile.

## Session credentials

The staging Worker defaults to the inventory profile under [DIS-213](https://linear.app/outfitter/issue/DIS-213). A Claude login may be shared across threads. Until protected per-thread credential carriage is independently verified, the shared client sees only authorized address listing and its single read scope. A copied provider marker, transport ID, tool argument or issuer login cannot establish a private mailbox. The local shared-credential test uses two independently proved links and a client that can retain those credentials. This capability remains unverified in Claude.

The four-tool profile is available to an explicitly exclusive installation. A change in the verified origin generation or route during dispatch suppresses the response. The private ledger checks the same binding on later reads and retries. Only authenticated hosts can upload replies.

A shared OAuth grant requires a verified session capability in each private request's `_meta["dispatch/sessionCapability"]`. `_meta["com.anthropic/session"]` or `_meta["dispatch/session"]` supplies correlation only. A marker without the capability grants no mailbox access.

Confirmation returns the newly minted capability only in the `Dispatch-Session-Capability` HTTP response header. The tool result contains the expiration and sanitized logical enrollment. The implementation buffers each bounded POST result until dispatch completes so it can set the header after the SDK finishes the operation. Clients must store the header as a credential and send it through protected request metadata. They must avoid logging credential headers and metadata. Credential renewal reuses protected metadata and creates no conversation turn. A client unable to carry this channel cannot use a shared grant for private correspondence.

The alternative is an OAuth grant explicitly restricted out of band to one current enrolled mailbox. When `resolveDedicatedSession` is configured, every caller of that resource must have a current exclusive mapping. A null result fails closed and never restores shared-grant scopes. The resolver must verify that exact grant, effective actor, mailbox and enrollment on every operation. The mailbox service's sender resolver must apply the same restriction. Inventory counts and model-supplied markers do not establish exclusivity. The default dedicated profile exposes only private send and receipt operations with preconfigured targets. The connector profile also allows the scoped address list. Both refuse session enrollment and mixed credentials. The public boundary verifies that returned receipts belong to the configured exclusive mailbox. Removing this grant binding closes private access immediately.

## Receipt behavior

Admission returns the durable operation ID. A timed-out bounded wait returns that same receipt with `timedOut: true`. The caller can inspect or wait again after reconnect without another provider turn. Retrying admission with the same key and request returns the same receipt. Send requires both message-send and message-read scopes because this retry can include a stored reply. Result inspection derives the origin from the verified caller and independent capability or exclusive grant policy. The public surface exposes no host reply-ingestion tool.

A current grant is verified before dispatch, before each tool implementation, and before returning a POST result. Revocation or loss of any initially granted scope during a bounded wait refuses the buffered result. Backend failure details are redacted from tool content. Shutdown closes active SDK handlers and refuses new fetches.

## Staging grant history

December 31, 2026 · DIS-212. Initialize the issuer registry only in a fresh namespace. An older registry never recorded the issuer and could lose a grant while retaining its messages or link state. An empty list cannot prove there is no history. Refuse legacy or incomplete registries with `unverified_grant_history`, preserve the original data for reconciliation and enroll new mailboxes in a separately approved fresh namespace. Do not repair a missing registry by seeding the current login. Within a valid registry, removing a grant permanently retires its mailbox key. The registry checks the number of retained keys before enrollment changes and on open. This detects missing rows, but cannot detect an older consistent snapshot or a deliberate substitution.

## Verification boundary

The source consumer test sends actual MCP HTTP requests to the authored handler with real SQLite-backed link and correspondence services. It covers protected credential issuance, confirmation redaction, send, timeout, later host reply, reconnect inspection, retry identity, marker substitution, strict identity inputs, dedicated-grant removal and Origin refusal. The services' own suites qualify their persistence and authorization rules.

Actual cloud connector support for protected credential headers/metadata, issuer sign-in and refresh, Cloudflare durable service adapters, and live provider delivery require independent staging acceptance. A synthetic verifier in the source consumer test does not establish those client outcomes.

The aggregate import graph also ran under local workerd through Wrangler 4.170.0 with compatibility date 2026-12-06 and `nodejs_compat`. Protected-resource metadata returned 200, a missing bearer returned 401, and an actual MCP confirmation returned 200 with the fixture credential present only in its HTTP response header. This consumer used synthetic authentication and stub service ports to qualify portable SDK dispatch and credential carriage. The local worker was stopped after the test.

If a confirmation commits but its protected credential response is interrupted or withheld after OAuth expires, the consumed proof stays spent. The operator uses the original link receipt ID with the local `operator.revokeLink` disposition, then the caller starts a fresh native proof after authenticating again. This recovery creates no authority from a copied session marker or consumed code. An expired session credential separately requires fresh proof, rather than being accepted as a live credential. OAuth scope failures use the framework's operation-specific Bearer `insufficient_scope` challenge. Resource policy denials do not offer broader OAuth authority.
