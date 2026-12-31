# Hosted MCP authentication

December 10, 2026. [DIS-89](https://linear.app/outfitter/issue/DIS-89) supplies the read-only resource-server boundary for quiet cloud correspondence.

`createHostedMcp` exposes the authored `hosted.inventory.list` and `hosted.inventory.get` operations. The MCP schemas, read-only annotations and SHA-256 contract manifest derive from that same Trails graph. Every request to the MCP resource requires a bearer credential. Protected-resource metadata identifies the configured authorization server and exact MCP resource audience. Unauthorized discovery of the tool list is refused. Responses use `Cache-Control: no-store`.

`createHostedJwtVerifier` uses the pinned Trails 0.9.0 EdDSA adapter, an explicit HTTPS issuer, exact audience and pinned same-origin JWKS URL. It checks the signature and expiry before reading issuer-specific subject, client, grant and token identifiers. The required `resolveGrant` callback maps those verified identifiers to a currently active Dispatch enrollment on every invocation. It must reject revoked clients, grants and individual tokens according to the deployment's issuer policy. Tokens and credential values are never sent to the JWKS endpoint. The granted scopes are the intersection of token scopes and the local enrollment.

The authenticated principal carries tenant, grant and effective actor identifiers. The inventory projection matches all three and excludes native routes and transcripts. A direct ID or cursor from another actor, grant or tenant has the same unavailable outcome as an unknown ID. MCP arguments and provider session metadata cannot select an effective actor. A cloud grant does not enroll a host or authorize station execution.

The gateway is a trusted plaintext resource server for the synthetic entries it exposes. Hosts require independent enrollment and credentials. Production authorization policy and retention remain deployment decisions. Refresh is performed by the OAuth client against its issuer. An expired access token is refused until the client supplies a new token, and revocation must be reflected by the current grant resolver. Public-key cache behavior belongs to the pinned Trails adapter.

## Verification boundary

The source tests exercise real EdDSA signatures, wrong audience, expired and invalid signatures, current grant revocation, scope intersection, metadata discovery, actual MCP dispatch, grant-filtered list/get/cursor access, and contract hashes. They use generated keys and synthetic records. These tests do not establish a successful sign-in, refresh, or revocation through an actual cloud client's UI. Staging acceptance must independently record the issuer, exact resource, client and protocol versions, contract hash and sanitized outcomes before DIS-89 is complete.

## Interactive connector proof

On December 31, 2026, [DIS-212](https://linear.app/outfitter/issue/DIS-212) qualified the [local Worker and reference client](../../fixtures/quiet-staging/README.md#local-interactive-proof). The client followed the Bearer challenge, discovered the exact HTTPS resource and one issuer, registered a public client, denied consent, rejected a wrong verifier, completed code exchange with S256 and refreshed. The fixture intercepted the upstream identity provider and the callback. All identities, hosts, user data and credentials were synthetic. No public endpoint or account was used.

The issuer signs a session ID (`sid`) for this flow. The verifier hashes it only after signature validation. The staging enrollment requires an exact subject, client ID, session hash and OAuth grant ID when present. Missing values cannot match present ones. The session survives token rotation. It says nothing about the thread using the login. Removing an enrollment permanently retires its local mailbox key. No issuer-derived owner fingerprint remains in the registry. Change scopes or set the current record inactive for a temporary suspension. Use a fresh namespace and a fresh grant for another login.

Replaying a spent refresh token invalidated its successor. The refreshed access token still listed tools after replay. The same token received HTTP 401 immediately after Dispatch enrollment removal. This issuer fixture has no public token revocation endpoint and the staging registry does not poll issuer sessions or individual token IDs. Revoke at the resource first. A client disconnect alone does not prove resource revocation.

The remaining sign-in checks need an approved public deployment and actual [Claude custom connector](https://claude.com/docs/connectors/custom/add-unlisted). Verify reachability, the [client authentication flow](https://claude.com/docs/connectors/building/authentication), the manifest and effective scopes after reconnect, denial on removal, and client support for protected thread credentials. No deployment, shared-thread support or provider outcome is implied by the local proof.
