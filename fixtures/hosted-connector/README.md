# Hosted Dispatch connector spike

## SQLite adapter and service regression proof

Run `MINIFLARE_MODULE=/absolute/path/to/miniflare/dist/src/index.js node fixtures/hosted-connector/sql-probe.mjs` from the repository root with Bun and Node on PATH. The DIS-186 proof was qualified with Wrangler 4.166.0's bundled Miniflare 5.20261119.0-beta. The harness bundles the actual `src/hosted/sql.ts`, session-link service and correspondence service into a SQLite-backed Durable Object. It checks positional reads and writes, transaction arguments and return values, atomic rollback after a uniqueness failure, and persisted rows after disposing and recreating workerd with the same storage. It also verifies two linked sessions, challenge replay denial, sibling isolation, correspondence admission deduplication and persisted replies across that restart. Fixture challenge delivery and host receipts are synthetic. No Cloudflare account, OAuth client or provider session is used.

The harness creates private temporary storage and removes it on exit. It prints only check names and counts. Challenges and capabilities remain inside the local fixture requests.

[DIS-119](https://linear.app/outfitter/issue/DIS-119) tracks the hosted and local split. A Cloudflare Worker and SQLite-backed Durable Object hold one synthetic `transport_probe` invocation. The Dispatch server polls outbound and records the invocation as pending in a private SQLite ledger. A local operator approves the exact ID over a Unix socket. That approval writes the fixed probe result atomically, and the server acknowledges it to the gateway from the durable result.

## Run the Dispatch server

Set `DISPATCH_HOSTED_STATE_DIR` to a private absolute directory dedicated to the server. The server creates the directory with mode 0700 if needed and stores `hosted.sock` and `hosted.sqlite` there. Set `DISPATCH_HOSTED_GATEWAY` to the trusted HTTPS gateway origin or a local workerd origin on `127.0.0.1`. Supply the host bearer token through `DISPATCH_HOSTED_HOST_TOKEN` in the server process environment.

```sh
bun --no-env-file bin/server.ts serve
```

From another terminal, use the same state directory. After checking the pending ID in the status output, approve it locally:

```sh
bun --no-env-file bin/server.ts status
bun --no-env-file bin/server.ts approve <invocation-id>
```

The socket authorizes the operating-system user that owns the state directory. This slice does not distinguish other processes running as that user. Cloudflare sees only the host request and ACK. The hosted payload cannot supply an approval, command, path, provider, or agent target. Status shows the operation and host alongside the exact invocation ID. Stop the server with SIGINT or SIGTERM to remove its socket. If an unclean shutdown leaves a socket file, verify the old server is stopped and remove only that socket before restarting with the same SQLite ledger.

## Enrolled-host system status

Enroll a local host through the existing Dispatch CLI and record its canonical ID:

```sh
bun --no-env-file bin/cli.ts host ensure --name hosted-test
```

For the read-only lane, set `DISPATCH_HOSTED_HOST_ID` to that ID when starting the server. Configure the gateway fixture with the matching `PROBE_HOST_ID` and a host-specific bearer token. Its host route accepts that token only for the configured host. Dispatch checks the local host enrollment at startup and accepts only the matching ID and fixed `system_status` operation on the connection. Approval calls the same implementation as `dispatch-next system status`. Output stays in the local ledger and the gateway receives the invocation ACK. With no host ID configured, the fixture continues to use the synthetic `transport_probe` path.

## Run the proof locally

Use Node with Miniflare 5.20261117.0-beta and Bun on PATH. The script resolves a locally installed Miniflare by default. To use the copy bundled with the Cloudflare CLI, set `MINIFLARE_MODULE` to the verified absolute path of its Miniflare JavaScript entrypoint.

```sh
node fixtures/hosted-connector/probe.mjs
PROBE_SYSTEM_STATUS=1 node fixtures/hosted-connector/probe.mjs
```

The harness makes no Cloudflare account calls. It creates a temporary private host, runs the actual Dispatch server and the Worker under workerd, and queues a request before the server starts. It checks that reconnect preserves the pending invocation and that neither polling, a wrong ID, nor a remote approval request can execute it. It stops workerd, approves the exact ID over the local socket, and checks that one result exists before the ACK. It then restarts both processes with their original storage and checks that the ACK clears the queue, duplicate approval fails, and a producer replay leaves the host idle. The system status variant also checks that starting with an unenrolled ID fails, the host token cannot pull a different host route, and the approved result matches the local CLI.

## Staging HTTPS proof

Use Wrangler 4.166.0 with the intended Cloudflare account explicitly selected. The fixture's deploy config creates the dedicated `dispatch-transport-probe` Worker and a SQLite-backed Durable Object, with one `workers.dev` endpoint and preview URLs disabled. Set `PROBE_MAILBOX_KEY` to a fresh value in the temporary deploy config for each run. The Worker maps it to an independent SQLite-backed mailbox. The single slot deliberately rejects a different invocation once occupied.

Run Wrangler from this directory. Use `wrangler deploy --dry-run` to validate the bundle. Supply the two distinct random bearer credentials with `wrangler deploy --secrets-file` from a private, temporary file outside the checkout. Use fresh fixture credentials, separate from the Cloudflare deployment credential. Wait for the public host route to return the worker’s 401 JSON response to an unauthenticated request before running the probe. A newly deployed edge route can briefly return 404 while it propagates. The same two fixture credentials must be available to the Node probe. For example, if the temporary secrets file uses dotenv syntax:

```sh
PROBE_STAGING_URL=https://dispatch-transport-probe.<account-subdomain>.workers.dev \
  node --env-file=/path/to/private/probe.env probe.mjs
```

The probe queues one invocation before starting Dispatch, restarts the server with the same SQLite ledger while the invocation waits for approval, and checks that the local approval produces one result and the hosted ACK clears the queue. It also checks credential roles and producer replay. The deployed Worker remains running during this test. Disable the disposable Worker's `workers.dev` endpoint afterward and verify it no longer serves the probe.

The original transport-only fixture passed staging on 2026-12-04. The gateway was Cloudflare Worker version `8f9c0190-39bb-4c9c-aab6-d1bf737c7646`. The probe recovered one receipt after the connector restarted, the explicit ACK cleared the mailbox, and a producer replay left it idle. The first deploy returned 404 before the edge route became ready and queued nothing. After the successful run, Cloudflare reported both `workers.dev` and preview URLs disabled, and the host route returned HTTP 404. The managed server then passed over live HTTPS at server commit `cceecc2` and Worker version `956e3bfa-bb9f-421b-86b4-74d0e74fe034`. It held the request across server restart, ran only after local approval, acknowledged it, and suppressed replay. The staging Worker and previews were disabled again. The enrolled-host `system.status` invocation was verified against local workerd.

## Earlier transport decision

The pull-first decision below is superseded for the DIS-178 transport proof by the sequenced WebSocket lane described next. Exercise outbound pull first. The local server can recover from the durable queue with the same contract after sleep, network changes, or process restart. If latency warrants it, add a hibernating WebSocket as a notification to pull. Keep durable requests and acknowledgments on the pull path.

The hosted layer keeps route, host, presence, invocation, and receipt state. Logbook owns incoming event ingestion. Outpost owns notification and wake policy. Local Dispatch retains policy and execution authority. Before enabling a real external route, qualify host authentication and binding, lease or replay semantics for multiple pending requests, and explicit rejected and uncertain outcomes. The fixture uses a single mailbox slot and a separate SQLite receipt store so we can test the transport contract in isolation.

- [Hosted and local Dispatch design](https://linear.app/outfitter/document/design-dispatch-as-a-hosted-and-local-pair-c1029a37671a)
- [Cloudflare Durable Object WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)

## Sequenced outbound WebSocket proof

[DIS-178](https://linear.app/outfitter/issue/DIS-178) adds a separate synthetic echo lane. The producer admits an ID and bounded payload at `POST /hosts/<host>/stream`, authenticated by `PRODUCER_TOKEN`. The host connects outbound at `GET /hosts/<host>/connect`, authenticated by the distinct `HOST_TOKEN`. The existing pull and local-approval lane remains available. This fixture carries synthetic payloads only.

The relay commits a monotonic sequence before pushing. A new socket advances a durable connection generation and fences prior sockets. A host holds after a policy fence until explicitly restarted. Resume and new admissions use the same ordered pump, sending the next unacknowledged item. The host commits each reservation and echo result in its private SQLite ledger before returning a receipt. A replay returns that original receipt. The relay persists the receipt independently, so an HTTP waiter timeout returns the same admitted ID and the producer can retrieve it by repeating the original ID and payload. Changing a payload under the same ID fails.

Run `node fixtures/hosted-connector/stream-probe.mjs` with Miniflare available through `MINIFLARE_MODULE`, using the same supported Miniflare version as the earlier proof. To exercise HTTPS staging, set `PROBE_STAGING_URL`, `HOST_TOKEN`, and `PRODUCER_TOKEN` to the isolated deployment and fresh credentials. The harness does not deploy or change Cloudflare resources. It creates its own local private ledger and removes it after the run. Use a fresh `PROBE_MAILBOX_KEY` for every independent staging run because the relay log persists.

The proof measures 40 warm messages, a cold reconnect, and exactly 69 durable host reservations. It tests a message queued before connection, concurrent admissions during catch-up and live delivery, host restart, receipt replay, and local relay restart. Producer-authenticated fixture fault parameters close the socket after admission commit or discard the first post-execution receipt. The resulting replay must retain one local result. The fault controls belong to the synthetic fixture and must be excluded from a production ingress. Host receipt latency compares the caller and host wall clock on the same machine. Full echo latency uses the caller's monotonic clock.

The host client is exported from `src/hosted/stream-client.ts`. Its operation is a transactional synthetic echo. Provider submission requires a separately persisted delivery attempt and reconciliation for an ambiguous outcome. The fixture does not qualify production OAuth, tenant grants, multiple hosts, coordinator route changes, retention or restored storage rollback.
