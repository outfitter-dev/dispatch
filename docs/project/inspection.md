# Read-only agent and event inspection

DIS-101 exposes the identity and observation stores through three shared Trails
contracts. The Commander CLI and MCP adapter execute the same authored reads and
return the same typed result shapes:

```sh
bun bin/cli.ts agent list --limit 20
bun bin/cli.ts agent show --id rs_...
bun bin/cli.ts event list --agent-id rs_... --limit 100
```

`agent.list` and `agent.show` return canonical conversation and station IDs,
provider/profile/native keys, the latest persisted runtime-binding generation,
exact Rex location fields when registered, and evidence-qualified observation
state. A missing observation projection is represented as `observation: null`
with `observationAvailability: absent`; it is not fabricated as an offline or
unknown projection. A present projection keeps activity, presence, attention,
freshness, gap health, and the deliberately unknown task state distinct.

Runtime bindings are persisted routing evidence only. Their `authority` field is
reported without upgrading observe to manage, and no liveness is inferred from a
stored process or Rex tuple. Inspection is available. Delivery capability now
names the implemented provider route (`codex-queue` or
`experimental-claude-channel`) while retaining
`readiness: requires-preflight`, `requiresManage: true`, and the bounded
`local-default-profile` scope. This is route availability, not a claim that the
native owner is currently ready. Missing, observe-only, and current managed
bindings all require the same fresh preflight; inspection never upgrades their
authority. The returned native and Rex fields are sufficient to identify a
deliberately registered `radio-test` agent without reading native processes,
Rex state, transcripts, or global settings.
`runtimeBindingAvailability: persisted-unverified` makes the liveness boundary
explicit. Native-key reads are capped at 20 and report
`nativeKeysTruncated: true` if further registered keys exist.

## Pagination and recovery

Inventory reads are bounded to 1–50 agents and ordered by creation time plus
canonical ID. The first page freezes a SQLite row-membership high-water mark,
so later registrations do not leak into subsequent pages even when their
timestamps sort inside the original page range. Event reads are bounded to
1–200 records and use the observation store's fixed through-sequence snapshot;
events appended after the first page are excluded from that continuation.

Continuation cursors are opaque, versioned, length-bounded base64url values.
Their decoded JSON shape is strict. Event cursors are bound to the exact agent
ID and both cursor types are bound to their read scope. A malformed, cross-agent,
wrong-scope, or unsupported cursor returns `ValidationError` with an explicit
instruction to restart from the first page. Cursors are local continuation
tokens, not durable external identifiers or authorization grants.
Inventory continuation rows and snapshot boundaries are checked against the
current database, so a forged future boundary also fails with the same recovery.

All database work is bounded: inventory pages use an ordered SQL limit, native
key loading has a fixed cap, and agent state uses exact identity/binding/
projection reads. Timeline pagination delegates to the existing bounded
`listTimeline` query.

## Surface boundary

`agent.list`, `agent.show`, and `event.list` are public read-intent trails and are
included in both CLI and MCP. `observation.import` remains CLI-only; exposing the
new reads does not expose ingestion or any other write. Actual subprocess tests
exercise CLI and MCP output parity, MCP tool selection, exact `radio-test`
binding metadata, and public validation-error rendering.

`system.status` reports the implemented local messaging routes separately from
runtime ownership. `runtimeOwnership: external` means native provider owners
remain authoritative, and the status response does not perform inventory I/O,
probe a native process, or infer readiness.
