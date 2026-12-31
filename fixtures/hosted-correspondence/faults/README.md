# Synthetic two-station recovery rehearsal

December 31, 2026 · [DIS-181](https://linear.app/outfitter/issue/DIS-181) · Preparation only. Studio and Mini below are roles in two independent local fixtures. Neither script addresses a machine. Run from the repository root with Bun 1.4.2 and the locked dependencies.

```sh
git rev-parse HEAD
bun --no-env-file fixtures/hosted-correspondence/faults/mini.ts
bun --no-env-file fixtures/hosted-correspondence/faults/studio.ts
```

Each entry point refuses extra arguments and any `DISPATCH_HOSTED_*` environment setting. There is no apply, network, provider or host selection mode. Mini calls the TypeScript relay in process using a synthetic clock and in-memory SQLite. Studio creates a temporary identity, enrolled directory, inbox, control checkpoint and simulated provider. It only restores a database it created. Dispose of any evidence as private test output.

## Read the evidence

Capture the source revision with each JSON result. A successful run prints the role, Dispatch and Bun versions, protocol version, wire schema SHA-256 and eight cases. The hash covers the generated client and server frame JSON schemas in that order. The MCP tool manifest has its own [separate SDK proof](../../quiet-staging/proof/local.mjs). An operation ID is a synthetic UUID. Null means the check did not refer to a gateway operation. Match IDs only inside one report. If a check fails, stop and use only the completed cases in the error output. No claim follows from an absent result.

| Role | Faults | Required evidence |
| --- | --- | --- |
| Mini | Wrong host and sleeping destination | A different host cannot reserve or list the operation. The intended host remains absent and work is queued. |
| Mini | Expired lease and request | The old socket loses authority. Catch-up supplies a reconciliation reference without the body. Reservation cannot execute expired work. |
| Mini | Revoked credential and lost cursor | A prior credential loses directory access. An unknown cursor fails closed. An expired cursor returns a scoped snapshot with a fresh operation. |
| Mini | Saturation and fresh delivery | The same key retains its receipt, a saturated grant cannot take a sibling's budget and a valid new delivery reaches the simulated station. |
| Studio | Stale route and binding change | A directory entry ages out. A new generation invalidates the previous enrollment and blocks the frozen operation. |
| Studio | Disable and independent local use | A switch during final authorization blocks submission, remains disabled at startup and leaves inbox-only storage available without the gateway. |
| Studio | Restored database | The older identity cannot claim the current checkpoint. The restored database image is unchanged by that refusal. |
| Studio | Submission disconnect and restart | A lost provider response and a failed upload yield one unknown outcome. The same recipient stays held. A different enrolled recipient gets a fresh simulated acceptance. |

## Remaining gates

Use [DIS-90](https://linear.app/outfitter/issue/DIS-90) for verified station identity and observer-specific reachability. Follow [DIS-93 recovery and rollout gates](../../../docs/project/hosted-recovery.md), including the separate earlier-gateway-backup proof. The scripts do not prove public transport, credential provisioning, provider receipt, live recovery, latency, cost or a production data policy. A real two-host exercise needs its own approved targets, grants, cost limit, cleanup and stop conditions. Never substitute an existing identity, native session or credential into the fixtures.
