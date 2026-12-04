# Hosted Dispatch connector spike

[DIS-119](https://linear.app/outfitter/issue/DIS-119) tracks the hosted and local split. This fixture qualifies an outbound HTTP pull and acknowledgment contract over loopback before choosing a production transport. The only invocation kind in the fixture is a synthetic transport probe. The local server binds to loopback and saves receipt IDs in a private SQLite file.

A Cloudflare Worker routes to a SQLite-backed Durable Object for one disposable station. The probe queues one request while the station is offline. When the local Dispatch process starts, it pulls the request and commits the receipt before acknowledging. The harness drops the first ACK request, stops the local process, and restarts the Worker runtime against its original storage. A fresh local process pulls the same request, finds the original SQLite receipt, and acknowledges it. The Worker then suppresses the acknowledged request, including when the producer repeats its original ID. The fixture checks that unauthorized access is rejected.

## Run locally

Use Node with Miniflare 5.20261117.0-beta and Bun on PATH. The script resolves a locally installed Miniflare by default. To use the copy bundled with the locally installed Cloudflare CLI, set `MINIFLARE_MODULE` to the verified absolute path of its Miniflare JavaScript entrypoint.

```sh
node fixtures/hosted-connector/probe.mjs
```

The harness creates one temporary persistence directory and two distinct random credentials. It starts workerd, a fault-injection proxy, and the Bun process on loopback. It tears them down afterward. The test makes no Cloudflare account calls. Workerd's local runtime and storage were verified. A deployed Worker, internet transport, and managed authentication still need separate qualification.

## First production design decision

Exercise outbound pull first. The local server can recover from the durable queue with the same contract after sleep, network changes, or process restart. If latency warrants it, add a hibernating WebSocket as a notification to pull. Keep durable requests and acknowledgments on the pull path.

The hosted layer keeps route, station, presence, invocation, and receipt state. Logbook owns incoming event ingestion. Outpost owns notification and wake policy. Local Dispatch retains policy and execution authority. Before enabling a real external route, qualify station authentication and binding, lease or replay semantics for multiple pending requests, and explicit rejected and uncertain outcomes. The fixture uses a single mailbox slot and a separate SQLite receipt store so we can test the transport contract in isolation.

- [Hosted and local Dispatch design](https://linear.app/outfitter/document/design-dispatch-as-a-hosted-and-local-pair-c1029a37671a)
- [Cloudflare Durable Object WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
