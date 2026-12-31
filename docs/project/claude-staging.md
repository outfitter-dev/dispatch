# Claude connector staging runbook

**December 31, 2026 · DIS-214 preparation for [DIS-215](https://linear.app/outfitter/issue/DIS-215). Local rehearsal only.** Matt must approve the named account, fresh Worker, issuer, profile, reviewed revision and digest, cost limit, window and cleanup. Connector access, sign-in and any single message each need explicit coverage. A digest guards against mistakes and confers no permission.

## Rehearse without an account

From a prepared checkout with Bun 1.4.2 and Node 24, use the [reviewed fixture](../../fixtures/quiet-staging/wrangler.jsonc) and its private dependency lock. No global install, login or station is needed.

```sh
cd fixtures/quiet-staging
(cd proof && bun install --frozen-lockfile --ignore-scripts)
bun --no-env-file deploy.mjs
bun --no-env-file teardown.mjs
```

Wrangler 4.173.1 builds with `--dry-run`. Local workerd checks both discovery paths, the exact audience and scopes, the 401 challenge, host/operator denials and wrong-path refusal. Expect PASS and DRY RUN. The [reference OAuth proof](../../fixtures/quiet-staging/README.md#local-interactive-proof) separately exercises consent, refresh and removal. Neither proves Claude acceptance.

## Approve one target

- One public HTTPS Worker on an existing `workers.dev` subdomain, secret bindings and one SQLite Durable Object namespace (`QUIET`, class `QuietStaging`, migration `v1`). No previews, routes, separate D1, KV, cron or issuer provisioning. Use a disposable account scope and one writer. The Worker starts with zero Dispatch enrollments. Include initialization and the separate checkpoint object in the approval and cost estimate.
- **Cost.** The dry run uses no Cloudflare resources. For a short test inside existing allowances, expect no incremental charge. [Workers Free](https://developers.cloudflare.com/workers/platform/pricing/) includes 100,000 requests/day and 10 ms CPU per invocation. Paid starts at $5/month per account. [SQLite Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) have separate request, duration and storage allowances. Open sockets can accrue duration. Public traffic, overages and the separate issuer/database can cost more. Stop at the agreed limit or window. Do not upgrade a plan.
- Prepare an owner-only directory outside Git and an absolute 0600 JSON file `$PLAN` with `accountId` (32 lowercase hex), `subdomain` (one label), `name` (`dispatch-quiet-` plus 16 random lowercase hex), `authOrigin` (bare HTTPS origin) and `operatorHash` (lowercase SHA-256 of a fresh random operator bearer). Keep raw credentials private. Use the [profile and enrollment instructions](../../fixtures/quiet-staging/README.md#private-staging-inputs). The default profile only lists addresses.
- Preview the exact plan with `bun --no-env-file deploy.mjs "$PLAN"`. Check the name, profile and `deploy:…` digest. Only after approval, supply a scoped `CLOUDFLARE_API_TOKEN` privately and run `bun --no-env-file deploy.mjs --apply "$PLAN" "$DEPLOY_CONFIRMATION"`. Save the private receipt. If interrupted or uncertain, stop and reconcile the attempt. Never retry under a different plan.

## Connect and check

After checking the private deployment receipt, [initialize the new namespace once](../../fixtures/quiet-staging/README.md#private-staging-inputs) with explicit operator authorization. Verify HTTP 200 and protected-resource discovery before connecting. A 409 or 503 requires reconciliation.

In [Claude](https://claude.com/docs/connectors/custom/add-unlisted), use **Connectors → Add → Add custom connector** (organization owner under Organization settings for a team). Select Web, enter `https://<name>.<subdomain>.workers.dev/mcp`, choose OAuth and **Your own OAuth client** with the issuer’s public client ID and blank secret. Connect, check issuer, client, resource and scopes at consent, then enroll only the verified session. Expect one address-list tool, an empty list without a host, and the same permissions after refresh. Stop if identity or tool access differs.

A shared login cannot isolate private mailboxes. For an independently verified exclusive grant, use a separate approved target and fresh station publication. Expect only list, send, inspect and wait. Only with exact message approval, use one new test thread, one authorized destination and one operation key. Inspect the same receipt and wait for one authenticated reply. A timeout is unresolved. Never resend to test it.

## Remove and verify

Only teardown reconstructs older station plans that trimmed whitespace from identifiers before hashing. The original receipt must still match the exact normalized target. New plans reject padded identifiers. Do not modify an old plan or receipt to force a match.

Stop the disposable host. Replace the registry with `[]`, verify the old bearer is denied, disconnect and remove only the test connector, then revoke its issuer client and sessions. Preview with `bun --no-env-file teardown.mjs "$PLAN"`. With exact cleanup approval run `bun --no-env-file teardown.mjs --apply "$PLAN" "$TEARDOWN_CONFIRMATION"` using the printed `teardown:…` value. The script requires the receipt's service tag, a single production environment, the first and only Worker version at full traffic, a single owned namespace and no unexpected triggers or dependencies. It deletes without force and verifies both resources absent. Missing environment inventory, an inactive upload or an unreadable [version list](https://developers.cloudflare.com/api/workers/legacy/scripts/versions/methods/list/) blocks deletion. The checks and delete are separate calls. Keep the service under one writer and stop on any concurrent change. These account responses have only been rehearsed with offline fixtures. If anything differs, stop for reconciliation. Remove only separately authorized disposable issuer resources and private test files after retaining sanitized outcomes.
