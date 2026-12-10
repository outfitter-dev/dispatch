# Studio directory publication

[DIS-90](https://linear.app/outfitter/issue/DIS-90) owns the network directory. This slice supplies one station's explicit local enrollment, complete snapshot publication, and portable relay acceptance/read functions for the quiet correspondence ascent. The broader two-host directory and recovery acceptance remain open.

## Local enrollment

`createStudioDirectorySource` uses the existing private `IdentityStore` database. A trusted local operator supplies the enrolled host, tenant, current host incarnation, and contract hash. Its `enroll` operation records a grant, effective actor, existing conversation, exact current binding generation, selected label, and operator reference. The conversation must belong to that host and have a current `manage` binding. Discovery and observation do not enroll a target.

`publish` commits an increasing sequence in the same transaction as reading the source rows and bindings. It returns a complete snapshot containing the tenant identity and up to 100 authorized entries. Tenant identity remains present for an empty snapshot. Revoked grants and changed or ended bindings disappear from the next snapshot. The operator must explicitly enroll a new binding generation. Snapshot labels come from the operator's selection. Native IDs, process data, transcripts, filesystem paths, and credentials never enter the snapshot. A persisted secret supplies an opaque HMAC route fingerprint that survives a local database reopen.

`resolveLocalTarget` rechecks the exact tenant/grant/actor, enrolled conversation, current generation, route fingerprint, and provider state before returning a private native binding to the host executor. The executor must perform its final authorization and intent reservation before provider I/O. The host transport authenticates the relay, verifies current OAuth grant validity and queued-operation expiry, and freezes each requested operation before calling this resolver. The local target-grant table records operator permission. It does not establish that an OAuth grant remains active.

The optional `inspectRoute` callback supplies trusted provider-specific enrollment state. For the Claude Project profile the default is `relink_required`. Its adapter must compare the current enrolled target against the actual binding's generation and native ID, and preserve an existing hold. A stored binding proves routing history, so public inventory state remains `unknown` until separate readiness evidence is implemented.

## Outbound publication and relay storage

The host transport uploads a snapshot over its authenticated outbound connection. The receiver associates the credential with configured `DirectoryAuthority`, which names the exact host, tenant, incarnation, and allowed grant/actor tuples. Incoming fields cannot choose that authority. The snapshot body is private relay state and must be kept out of provider conversations and ordinary logs.

`acceptDirectorySnapshot` validates a complete bounded snapshot and returns `DirectoryPublication`. Store it atomically with the previous publication in the station and tenant's durable transaction. Publication selection and authority matching include the host, tenant and incarnation. A lower sequence is rejected. Repeating an identical sequence returns the original receiver timestamp, while a different body at that sequence is rejected. Advancing to a complete snapshot replaces the entire prior snapshot, so absent targets become tombstones. Keep the latest empty snapshot and its sequence through the station enrollment's lifetime to prevent older snapshots restoring removed targets. Gaps are valid because each publication is complete.

Enrolling a different host incarnation is an explicit receiver operation. Old-incarnation data is invisible, and old credentials must be revoked by the host authentication layer. Snapshot acceptance alone does not enroll a station.

`readDirectoryRows` applies the receiver's current station and grant enrollment on every read. It returns the existing hosted inventory row shape containing only the selected ID, label, state, and internal ownership tuple. A configured freshness interval of 1 through 300,000 milliseconds requires both source generation and receiver receipt timestamps to be within the interval. Delayed publications cannot revive old data. Clock skew that puts either timestamp in the future fails closed. Stale publications return `offline`; private target resolution fails closed. Replaying an old publication cannot renew freshness. A clock that goes backwards also fails freshness. A target in `relink_required` cannot resolve for private operations.

`resolveDedicatedDirectorySession` returns one current mailbox only when operator-supplied `dedicatedSessions` explicitly associates that grant and effective actor with that conversation and records an operator reference. The authority owner must establish that the grant is exclusive before adding this record. A single inventory row or a provider session marker never creates exclusivity. Current station freshness, grant revocation, and active route checks still apply.

The portable receiver contains no Bun imports. The local source is Bun/SQLite. The authenticated host endpoint and Durable Object persistence compose these functions in the staging integration. This change does not claim live endpoint or multi-host acceptance.

## Verification

The focused tests exercise real SQLite enrollment and reopen, source sequence persistence, HMAC route privacy, observe-only refusal, revoked grants, binding-generation fencing, complete-snapshot deletion, stale replay, changed-body conflict, wrong incarnation, sibling scope denial, expiry, relink holds, and explicit dedicated-mailbox evidence. The staging proof must additionally upload actual selected station records through the host-authenticated endpoint and show the corresponding scoped MCP read.
