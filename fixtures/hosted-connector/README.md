# Hosted Dispatch connector spike

[DIS-119](https://linear.app/outfitter/issue/DIS-119) tracks the hosted and local split. A Cloudflare Worker and SQLite-backed Durable Object hold one synthetic `transport_probe` invocation. The Dispatch server polls outbound and records the invocation as pending in a private SQLite ledger. A local operator approves the exact ID over a Unix socket. That approval writes the fixed probe result atomically, and the server acknowledges it to the gateway from the durable result.

## Run the Dispatch server

Set `DISPATCH_HOSTED_STATE_DIR` to a private absolute directory dedicated to the server. The server creates the directory with mode 0700 if needed and stores `hosted.sock` and `hosted.sqlite` there. Set `DISPATCH_HOSTED_GATEWAY` to the trusted HTTPS gateway origin or a local workerd origin on `127.0.0.1`. Supply the station bearer token through `DISPATCH_HOSTED_STATION_TOKEN` in the server process environment.

```sh
bun --no-env-file bin/server.ts serve
```

From another terminal, use the same state directory. After checking the pending ID in the status output, approve it locally:

```sh
bun --no-env-file bin/server.ts status
bun --no-env-file bin/server.ts approve <invocation-id>
```

The socket authorizes the operating-system user that owns the state directory. This slice does not distinguish other processes running as that user. Cloudflare sees only the station request and ACK. The hosted payload cannot supply an approval, command, path, provider, or agent target. Stop the server with SIGINT or SIGTERM to remove its socket. If an unclean shutdown leaves a socket file, verify the old server is stopped and remove only that socket before restarting with the same SQLite ledger.

## Run the proof locally

Use Node with Miniflare 5.20261117.0-beta and Bun on PATH. The script resolves a locally installed Miniflare by default. To use the copy bundled with the Cloudflare CLI, set `MINIFLARE_MODULE` to the verified absolute path of its Miniflare JavaScript entrypoint.

```sh
node fixtures/hosted-connector/probe.mjs
```

The harness makes no Cloudflare account calls. It creates a temporary private station, runs the actual Dispatch server and the Worker under workerd, and queues a request before the server starts. It checks that reconnect preserves the pending invocation and that neither polling, a wrong ID, nor a remote approval request can execute it. It stops workerd, approves the exact ID over the local socket, and checks that one result exists before the ACK. It then restarts both processes with their original storage and checks that the ACK clears the queue, duplicate approval fails, and a producer replay leaves the station idle.

## Staging HTTPS proof

Use Wrangler 4.166.0 with the intended Cloudflare account explicitly selected. The fixture's deploy config creates the dedicated `dispatch-transport-probe` Worker and a SQLite-backed Durable Object, with one `workers.dev` endpoint and preview URLs disabled. Use only a fresh, empty probe mailbox. The single slot deliberately rejects a different invocation once occupied.

Run Wrangler from this directory. Use `wrangler deploy --dry-run` to validate the bundle. Supply the two distinct random bearer credentials with `wrangler deploy --secrets-file` from a private, temporary file outside the checkout. Use fresh fixture credentials, separate from the Cloudflare deployment credential. Wait for the public station route to return the worker’s 401 JSON response to an unauthenticated request before running the probe. A newly deployed edge route can briefly return 404 while it propagates. The same two fixture credentials must be available to the Node probe. For example, if the temporary secrets file uses dotenv syntax:

```sh
PROBE_STAGING_URL=https://dispatch-transport-probe.<account-subdomain>.workers.dev \
  node --env-file=/path/to/private/probe.env probe.mjs
```

The probe queues one invocation before starting Dispatch, restarts the server with the same SQLite ledger while the invocation waits for approval, and checks that the local approval produces one result and the hosted ACK clears the queue. It also checks credential roles and producer replay. The deployed Worker remains running during this test. Disable the disposable Worker's `workers.dev` endpoint afterward and verify it no longer serves the probe.

The original transport-only fixture passed staging on 2026-12-04. The gateway was Cloudflare Worker version `8f9c0190-39bb-4c9c-aab6-d1bf737c7646`. The probe recovered one receipt after the connector restarted, the explicit ACK cleared the mailbox, and a producer replay left it idle. The first deploy returned 404 before the edge route became ready and queued nothing. After the successful run, Cloudflare reported both `workers.dev` and preview URLs disabled, and the station route returned HTTP 404. The managed server and its approval gate were qualified against local workerd.

## First production design decision

Exercise outbound pull first. The local server can recover from the durable queue with the same contract after sleep, network changes, or process restart. If latency warrants it, add a hibernating WebSocket as a notification to pull. Keep durable requests and acknowledgments on the pull path.

The hosted layer keeps route, station, presence, invocation, and receipt state. Logbook owns incoming event ingestion. Outpost owns notification and wake policy. Local Dispatch retains policy and execution authority. Before enabling a real external route, qualify station authentication and binding, lease or replay semantics for multiple pending requests, and explicit rejected and uncertain outcomes. The fixture uses a single mailbox slot and a separate SQLite receipt store so we can test the transport contract in isolation.

- [Hosted and local Dispatch design](https://linear.app/outfitter/document/design-dispatch-as-a-hosted-and-local-pair-c1029a37671a)
- [Cloudflare Durable Object WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
