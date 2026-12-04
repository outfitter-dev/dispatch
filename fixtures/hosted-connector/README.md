# Hosted Dispatch connector spike

[DIS-119](https://linear.app/outfitter/issue/DIS-119) tracks the hosted and local split. This fixture qualifies an outbound HTTP pull and acknowledgment contract over loopback before choosing a production transport. The only invocation kind in the fixture is a synthetic transport probe. The local server binds to loopback and saves receipt IDs in a private SQLite file.

A Cloudflare Worker routes to a SQLite-backed Durable Object for one disposable station. The probe queues one request while the station is offline. When the local Dispatch process starts, it pulls the request and commits the receipt before acknowledging. The connector deliberately skips its first outbound ACK, stops the local process, and restarts the Worker runtime against its original storage. A fresh local process pulls the same request, finds the original SQLite receipt, and acknowledges it. The Worker then suppresses the acknowledged request, including when the producer repeats its original ID. The fixture checks that unauthorized access is rejected.

## Run locally

Use Node with Miniflare 5.20261117.0-beta and Bun on PATH. The script resolves a locally installed Miniflare by default. To use the copy bundled with the locally installed Cloudflare CLI, set `MINIFLARE_MODULE` to the verified absolute path of its Miniflare JavaScript entrypoint.

```sh
node fixtures/hosted-connector/probe.mjs
```

The harness creates one temporary persistence directory and two distinct random credentials. It starts workerd and the Bun process on loopback. It tears them down afterward. The test makes no Cloudflare account calls. Workerd's local runtime and storage were verified. A deployed Worker, internet transport, and managed authentication still need separate qualification.

## Staging HTTPS proof

Use Wrangler 4.166.0 with the intended Cloudflare account explicitly selected. The fixture's deploy config creates the dedicated `dispatch-transport-probe` Worker and a SQLite-backed Durable Object, with one `workers.dev` endpoint and preview URLs disabled. Use only a fresh, empty probe mailbox. The single slot deliberately rejects a different invocation once occupied.

Run Wrangler from this directory. Use `wrangler deploy --dry-run` to validate the bundle. Supply the two distinct random bearer credentials with `wrangler deploy --secrets-file` from a private, temporary file outside the checkout. Use fresh fixture credentials, separate from the Cloudflare deployment credential. Wait for the public station route to return the worker’s 401 JSON response to an unauthenticated request before running the probe. A newly deployed edge route can briefly return 404 while it propagates. The same two fixture credentials must be available to the Node probe. For example, if the temporary secrets file uses dotenv syntax:

```sh
PROBE_STAGING_URL=https://dispatch-transport-probe.<account-subdomain>.workers.dev \
  node --env-file=/path/to/private/probe.env probe.mjs
```

The probe queues one invocation before starting the local connector, skips its first ACK after saving the receipt, restarts the connector with the same SQLite file, then checks that the retried ACK clears the queue. It rejects incorrect credential roles and verifies that duplicate producer submission leaves the acknowledged invocation idle. The deployed Worker remains running during the reconnect test. Disable the disposable Worker's `workers.dev` endpoint afterward and verify it no longer serves the probe.

Staging passed on 2026-12-04. The gateway was Cloudflare Worker version `8f9c0190-39bb-4c9c-aab6-d1bf737c7646`. The probe recovered one receipt after the connector restarted, the explicit ACK cleared the mailbox, and a producer replay left it idle. The first deploy returned 404 before the edge route became ready and queued nothing. After the successful run, Cloudflare reported both `workers.dev` and preview URLs disabled, and the station route returned HTTP 404. The next implementation slice is a managed outbound connection in Dispatch, using a harmless invocation before enabling any provider action.

## First production design decision

Exercise outbound pull first. The local server can recover from the durable queue with the same contract after sleep, network changes, or process restart. If latency warrants it, add a hibernating WebSocket as a notification to pull. Keep durable requests and acknowledgments on the pull path.

The hosted layer keeps route, station, presence, invocation, and receipt state. Logbook owns incoming event ingestion. Outpost owns notification and wake policy. Local Dispatch retains policy and execution authority. Before enabling a real external route, qualify station authentication and binding, lease or replay semantics for multiple pending requests, and explicit rejected and uncertain outcomes. The fixture uses a single mailbox slot and a separate SQLite receipt store so we can test the transport contract in isolation.

- [Hosted and local Dispatch design](https://linear.app/outfitter/document/design-dispatch-as-a-hosted-and-local-pair-c1029a37671a)
- [Cloudflare Durable Object WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
