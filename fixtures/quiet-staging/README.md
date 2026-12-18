# Isolated quiet correspondence staging

This composition exercises the actual authenticated MCP handler, the shared session and correspondence services on Durable Object SQLite, the scoped directory reducer, and the outbound host relay. Each test deployment uses its own Worker and namespace. Configure a dedicated issuer and disposable client with explicit current grant mappings. Configure the host token by its SHA-256 verifier. Store raw tokens only in private operator files.

The entry currently requires an exclusive dedicated mailbox grant. Shared-session linking needs a host challenge transport and a client capable of retaining protected per-session metadata. An unavailable challenge transport fails closed.

Use `nodejs_compat` and `fetch_redirect_error` with compatibility date `2026-12-06`. The latter flag preserves the JWT verifier's refusal to follow redirects on its pinned JWKS request. Without that flag, this workerd version throws before the request.

The operator grant-update route has a distinct token verifier and is disabled when its verifier is absent. It updates the local registry used by every actor call and by the immediate pre-provider authorization check. It cannot issue OAuth credentials. Directory publications are authenticated and persisted transactionally with the full host identity.

The staging fixture is tested with a disposable signed machine grant. Actual Dex, Grok, and Claude connector acceptance requires separate evidence from their supported client surfaces. A host provider's accepted receipt is also distinct from an authenticated reply.

At the end of the test, delete the Worker and its owned namespace, revoke the dedicated issuer client, and delete the owned issuer database and credential files after retaining sanitized receipts.

Copy the fixture config into an ignored private operator directory and supply an explicit account and a fresh Worker name before deployment. Set the entrypoint to this file, then configure `AUTH_ISSUER`, `AUTH_JWKS_URL`, `MCP_AUDIENCE`, `DIRECTORY_AUTHORITIES_JSON`, and `HOST_CREDENTIALS_JSON` for that disposable environment. Keep `GRANTS_JSON` empty for bootstrap and use the separately authenticated operator route to enroll the exact issuer-verified identity. `OPERATOR_TOKEN_HASH` is a SHA-256 verifier, and the raw operator credential belongs only in the private test driver.

The private registry accepts only explicit subject/client pairs and an optional exact OAuth grant identifier. A machine flow without an OAuth grant identifier must use a unique client and subject dedicated to one disposable actor. Scope changes and revocation are read from the persisted registry on every call and immediately before provider I/O.
