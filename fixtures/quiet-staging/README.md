# Isolated quiet correspondence staging

This composition exercises the actual authenticated MCP handler, the shared session and correspondence services on Durable Object SQLite, the scoped directory reducer, and the outbound host relay. Each test deployment uses its own Worker and namespace. Configure a dedicated issuer and disposable client with explicit current grant mappings. Configure the host token by its SHA-256 verifier. Store raw tokens only in private operator files.

The default exposes only the grant-scoped address list. A shared sign-in cannot distinguish Claude threads securely. Private correspondence requires `CONNECTOR_ACCESS=exclusive` and independent evidence that the grant belongs to one current mailbox. Do not enable this setting for a shared installation. It does not create exclusivity. Shared-session linking needs a host challenge transport and a client capable of retaining protected per-session metadata. Until both are proven, shared clients cannot send, inspect or wait.

Use `nodejs_compat` and `fetch_redirect_error` with compatibility date `2026-12-06`. The latter flag preserves the JWT verifier's refusal to follow redirects on its pinned JWKS request. Without that flag, this workerd version throws before the request.

The operator-only `GET /operator/status` uses the same private bearer as grant replacement. It returns uncached aggregate observations by configuration slot, including delivery backlog, credential eligibility, publication age, lease and SQLite allocation. Keep it out of the MCP tools. See [diagnostics and recovery](../../docs/project/hosted-recovery.md#compare-observations-before-taking-action) for interpretation and the separate authorization boundary.

The operator grant-update route has a distinct token verifier and is disabled when its verifier is absent. It updates the local registry used by every actor call and by the immediate pre-provider authorization check. It cannot issue OAuth credentials. Directory publications are authenticated and persisted transactionally with the full host identity.

The staging fixture is tested with a disposable signed machine grant. Actual Dex, Grok, and Claude connector acceptance requires separate evidence from their supported client surfaces. A host provider's accepted receipt is also distinct from an authenticated reply.

At the end of the test, delete the Worker and its owned namespace, revoke the dedicated issuer client, and delete the owned issuer database and credential files after retaining sanitized receipts.

## Private staging inputs

Read the [approval and teardown runbook](../../docs/project/claude-staging.md) before any nonlocal use. The scripts use this directory’s single checked-in config. A plan adds only the explicit account, generated name and validated bindings. They never configure an issuer, an account subdomain, DNS, a station or a provider.

After an approved fresh deployment, confirm the named Worker and its private receipt. Include initialization of both the data object and its independent checkpoint in the approved scope for the single namespace. Before discovery, set `$WORKER_ORIGIN` to that exact HTTPS origin and `$HEADER` to a private 0600 file containing only the operator Authorization header. Use once on the fresh target.

```sh
curl --disable --proto '=https' --fail --silent --show-error --request PUT --header "@$HEADER" "$WORKER_ORIGIN/operator/initialize"
```

Expect HTTP 200 with `initialized: true`. An existing database returns 409. Missing, inconsistent or in-progress continuity can produce 503. Stop on any unexpected result and preserve evidence. See [gateway recovery](../../docs/project/hosted-recovery.md#gateway-continuity-before-recovery). The dry run substitutes a synthetic operator verifier only in the local rehearsal.

1. Arrange a separately approved disposable Outfitter Auth issuer, human sign-in and MCP onboarding. Set its bare HTTPS `AUTH_ORIGIN` to the plan’s `authOrigin` and enable `AUTH_HUMAN_ENABLED` and `AUTH_MCP_ENABLED`. In `AUTH_RESOURCES` register the exact Worker `/mcp` URL with `scopes` and `defaultScopes` both set to `["dispatch:inventory:read"]` for sign-in only. Register a public authorization-code client with refresh, S256 and `token_endpoint_auth_method=none` at the issuer, with only `https://claude.ai/api/mcp/auth_callback`. Dispatch derives `/api/auth` and `/api/auth/jwks` from the origin. Confirm published discovery and registration policy before granting access.
2. Omit `station` for ordinary login. An independently verified exclusive test needs a different target and a private `station` object containing `actorId`, `grantId`, `tenantId`, `hostId`, `incarnation`, the origin `conversationId`, an `operatorReference` to the exclusive assignment, `expiresAt` (epoch ms) and `tokenHash` (SHA-256 of a distinct random host bearer). This enables `CONNECTOR_ACCESS=exclusive` for that deployment. The operator reference records evidence and cannot establish exclusivity by itself. Add `dispatch:message:read` and `dispatch:message:send` to both resource and grant scopes. Follow the [station enrollment and disable procedure](../../docs/project/hosted-host-transport.md#studio-launcher) only with explicit authorization. Require one current origin and a different authorized destination, both active in a matching publication less than five minutes old. A connected host may act immediately on admission.
3. Privately check the signed-in issuer’s subject, client ID, callback, exact resource and scopes. Use that same issuer session’s ID from trusted operator evidence to derive the lowercase SHA-256 `oauthSessionHash`. Never copy cookies, tokens, session IDs or raw payloads into logs, model input or issues. Before first use, submit a private 0600 JSON array of one record containing `active: true`, `subject`, `clientId`, `oauthSessionHash`, signed `oauthGrantId` if present, `actorId`, `grantId`, `tenantId` and `scopes`. Use fresh Dispatch IDs matching the station when present. Exclude `offline_access` from the grant. A 401 before enrollment is expected. Reconnect only under the same verified identity or make a fresh enrollment.
4. For an explicitly authorized registry replacement, set `$WORKER_ORIGIN` to the verified origin without a path, `$HEADER` to a private file containing the single Authorization Bearer header, and `$GRANTS` to that array. Use `[]` for removal. Expect HTTP 200 with `updated: true`. Verify resource refusal after removal.

```sh
curl --disable --proto '=https' --fail --silent --show-error --request PUT --header "@$HEADER" --header 'Content-Type: application/json' --data-binary "@$GRANTS" "$WORKER_ORIGIN/operator/grants"
```

Keep a single writer and one private plan path. Wrangler’s strict deployment checks are not an atomic create-only API and it may retry internally. The wrapper reserves `$PLAN.receipt.attempt` before upload and records a version when available. It writes `$PLAN.receipt` only after verifying the sole production environment, first and only version, full traffic, service tag and sole owned SQLite namespace. The unfiltered version inventory must match the receipt, including version number one. Without pagination metadata the second page must be empty. If the service omits environment inventory, preserve the attempt and reconcile manually. A missing receipt requires manual reconciliation. Never remove an attempt to retry or construct a receipt by hand. Review the account’s dependencies and confirm the target is idle before deletion. A missing permission, ambiguous API response or changed deployment blocks automatic cleanup. The wrapper never force-deletes or cleans unrelated KV names. Use an isolated, narrowly scoped API token, never a global API key. No real deployment or teardown has been qualified.

The private registry accepts only explicit subject/client pairs. Pin the optional signed grant ID and the lowercase SHA-256 digest of the signed session ID as `oauthGrantId` and `oauthSessionHash` whenever the issuer supplies them. For the interactive proof the operator derives the digest from the authenticated issuer session, never from model input. A machine flow without either claim must use a unique client and subject dedicated to one disposable actor. Scope changes and revocation are read from the persisted registry on every call and immediately before provider I/O. Replacement is atomic. Removing an entry retires its local mailbox key for the lifetime of the namespace. For temporary suspension keep the entry and set `active` to false. A legacy grant list has no verified issuer history. Keep it offline for reconciliation and use a fresh namespace for enrollment, including after a change of issuer. The registry retains only the retired mailbox key. Never transfer a grant between logins.

## Local restore rehearsal

Run `bun --no-env-file fixtures/quiet-staging/proof/restore.mjs` from the repository root after preparing the locked local proof dependencies. It accepts no account or host arguments. It reopens temporary SQLite files only after stopping the local Worker and verifies the current checkpoint prevents a pre-revocation restore from serving requests.

## Local interactive proof

An independent inventory-only issuer and Worker exercise consent, refresh and the empty address list. A second signed login exercises both the restricted Worker and the exclusive four-tool Worker. That login loses access to an existing receipt after the sender generation changes.

Use Bun 1.4.2 and a trusted, already prepared local Outfitter Auth source tree (tested at `0a87c5f184faca6f65b5b9eacbe0c4551aa50c4a` with its locked dependencies). The proof imports the issuer and its test adapter read-only. It runs in a separate process because it overrides outbound fetch for the intercepted identity provider. From the Dispatch root with dependencies installed, run

```sh
(cd fixtures/quiet-staging/proof && bun install --frozen-lockfile --ignore-scripts)
OUTFITTER_AUTH_DIR=/absolute/path/to/auth bun --no-env-file fixtures/quiet-staging/proof/local.mjs
```

The opt-in proof uses the MCP TypeScript client 2.4.0 and Miniflare 5.20261208.1 with workerd 1.20261208.1. It builds this Worker and uses ephemeral Durable Object SQLite and in-memory issuer storage. Only loopback HTTP is used. The Worker can fetch only the issuer's in-memory public keys. The issuer enables human sign-in and MCP onboarding for the exact test resource. The SDK uses dynamic registration once, then reuses that public client ID with the sole callback `https://claude.ai/api/mcp/auth_callback`. No callback is followed to Claude. Dispatch has no registration endpoint.

Success prints the manifest hash and a PASS line. Checks include consent denial, invalid PKCE, `offline_access`, token rotation and reuse refusal, missing or mismatched enrollment, four tools, one local admission, reconnect, idempotent retry, inspect, timeout and enrollment removal. The grant scopes are `dispatch:inventory:read`, `dispatch:message:read` and `dispatch:message:send`. A loopback-only station exercises the host lease and directory handshake. It holds the first synthetic delivery. A fixed responder then echoes only 25 individually armed samples to check the full receipt and correlated reply path. The proof prints [aggregate timings, HTTP body bytes and SQLite allocation](../../docs/project/hosted-recovery.md#measured-workload-and-rollout-gates). No real host or provider runs. See [authentication evidence and limits](../../docs/project/hosted-authentication.md#interactive-connector-proof) before planning an approved hosted proof.
