# Isolated quiet correspondence staging

This composition exercises the actual authenticated MCP handler, the shared session and correspondence services on Durable Object SQLite, the scoped directory reducer, and the outbound host relay. Each test deployment uses its own Worker and namespace. Configure a dedicated issuer and disposable client with explicit current grant mappings. Configure the host token by its SHA-256 verifier. Store raw tokens only in private operator files.

The default exposes only the grant-scoped address list. A shared sign-in cannot distinguish Claude threads securely. Private correspondence requires `CONNECTOR_ACCESS=exclusive` and independent evidence that the grant belongs to one current mailbox. Do not enable this setting for a shared installation. It does not create exclusivity. Shared-session linking needs a host challenge transport and a client capable of retaining protected per-session metadata. Until both are proven, shared clients cannot send, inspect or wait.

Use `nodejs_compat` and `fetch_redirect_error` with compatibility date `2026-12-06`. The latter flag preserves the JWT verifier's refusal to follow redirects on its pinned JWKS request. Without that flag, this workerd version throws before the request.

The operator grant-update route has a distinct token verifier and is disabled when its verifier is absent. It updates the local registry used by every actor call and by the immediate pre-provider authorization check. It cannot issue OAuth credentials. Directory publications are authenticated and persisted transactionally with the full host identity.

The staging fixture is tested with a disposable signed machine grant. Actual Dex, Grok, and Claude connector acceptance requires separate evidence from their supported client surfaces. A host provider's accepted receipt is also distinct from an authenticated reply.

At the end of the test, delete the Worker and its owned namespace, revoke the dedicated issuer client, and delete the owned issuer database and credential files after retaining sanitized receipts.

Copy the fixture config into an ignored private operator directory and supply an explicit account and a fresh Worker name before deployment. Set the entrypoint to this file, then configure `AUTH_ISSUER`, `AUTH_JWKS_URL`, `MCP_AUDIENCE`, `DIRECTORY_AUTHORITIES_JSON`, and `HOST_CREDENTIALS_JSON` for that disposable environment. Keep `GRANTS_JSON` empty for bootstrap and use the separately authenticated operator route to enroll the exact issuer-verified identity. `OPERATOR_TOKEN_HASH` is a SHA-256 verifier, and the raw operator credential belongs only in the private test driver.

The private registry accepts only explicit subject/client pairs. Pin the optional signed grant ID and the lowercase SHA-256 digest of the signed session ID as `oauthGrantId` and `oauthSessionHash` whenever the issuer supplies them. For the interactive proof the operator derives the digest from the authenticated issuer session, never from model input. A machine flow without either claim must use a unique client and subject dedicated to one disposable actor. Scope changes and revocation are read from the persisted registry on every call and immediately before provider I/O. Replacement is atomic. Removing an entry retires its local mailbox key for the lifetime of the namespace. For temporary suspension keep the entry and set `active` to false. A legacy grant list has no verified issuer history. Keep it offline for reconciliation and use a fresh namespace for enrollment, including after a change of issuer.

## Local interactive proof

The proof exercises two isolated Worker instances. The default exposes one inventory tool. A synthetic exclusive enrollment exposes four tools, then refuses access to the old receipt after the sender generation changes. Both checks use the same signed login.

Use Bun 1.4.2 and a trusted, already prepared local Outfitter Auth source tree (tested at `0a87c5f184faca6f65b5b9eacbe0c4551aa50c4a` with its locked dependencies). The proof imports the issuer and its test adapter read-only. It runs in a separate process because it overrides outbound fetch for the intercepted identity provider. From the Dispatch root with dependencies installed, run

```sh
(cd fixtures/quiet-staging/proof && bun install --frozen-lockfile --ignore-scripts)
OUTFITTER_AUTH_DIR=/absolute/path/to/auth bun --no-env-file fixtures/quiet-staging/proof/local.mjs
```

The opt-in proof uses the MCP TypeScript client 2.4.0 and Miniflare 5.20261208.1 with workerd 1.20261208.1. It builds this Worker and uses ephemeral Durable Object SQLite and in-memory issuer storage. Only loopback HTTP is used. The Worker can fetch only the issuer's in-memory public keys. The issuer enables human sign-in and MCP onboarding for the exact test resource. The SDK uses dynamic registration once, then reuses that public client ID with the sole callback `https://claude.ai/api/mcp/auth_callback`. No callback is followed to Claude. Dispatch has no registration endpoint.

Success prints the manifest hash and a PASS line. Checks include consent denial, invalid PKCE, `offline_access`, token rotation and reuse refusal, missing or mismatched enrollment, four tools, one local admission, reconnect, idempotent retry, inspect, timeout and enrollment removal. The grant scopes are `dispatch:inventory:read`, `dispatch:message:read` and `dispatch:message:send`. No host or provider runs. See [authentication evidence and limits](../../docs/project/hosted-authentication.md#interactive-connector-proof) before planning an approved hosted proof.
