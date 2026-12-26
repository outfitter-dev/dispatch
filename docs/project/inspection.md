# Read-only agent and event inspection

DIS-101 exposes the identity and observation stores through three shared Trails
contracts. The Commander CLI and MCP adapter execute the same authored reads and
return the same typed result shapes:

```sh
bun bin/cli.ts agent list --limit 20
bun bin/cli.ts agent show --id rs_...
bun bin/cli.ts event list --agent-id rs_... --limit 100
```

`agent show`, `event list` and `event wait` also take a unique `rs_` prefix or an
alias, such as `mini/reviewer`. An alias that several hosts or providers use is
refused as ambiguous until the reference names them. Trails that change an agent,
such as `agent.archive`, take only its canonical ID. Each agent in the output has
its `hostName` and up to 20 `addresses`, newest first, and the dashboard uses the
first address as the agent's label.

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

## Archived agents

`agent.archive` (flat `dispatch archive <id>`) marks a finished agent archived;
`agent.unarchive` (`dispatch unarchive <id>`) restores it. Both are idempotent
and report `changed: false` when nothing moved. Archiving refuses an agent with
a current runtime binding that has not ended, a managed launch that is still
pending, or an Antigravity delivery that is mid-load, with `ConflictError`; stop
it first, or pass `force`. A launch that was interrupted before Rex answered
stays pending and reconciliation does not close it, so archiving that agent
needs `force`. The check and the archive share one transaction.
Archiving an agent that is already archived skips that check and only retries
provider sync.
Archive state
lives on the canonical conversation row (identity migration 10), so native
histories, keys, aliases, and bindings stay untouched.

Archived agents drop out of default `agent.list`, the dashboard, and the TUI
inventory. `agent.list --include-archived` shows them, and `agent.show` always
resolves them. Every read model carries `archivedAt`, `archiveReason`, and
`providerArchive` (`null`, or `{ status, syncedAt, error }`). New messages,
new delivery attempts, and attempts reserved before the archive but not yet
submitted fail with `ConflictError`. The worker daemon leaves messages for an
archived recipient out of its delivery scan, hosted correspondence rejects an
archived target per message (`target_changed`), and a managed launch refuses an
archived agent until it is unarchived. A launch whose agent is force-archived
while Rex creates the block keeps its receipt and is held for reconciliation
instead of binding.

Provider-native archive is a separate, best-effort mirror. `src/providers/archive.ts`
defines the adapter contract and a registry keyed by provider, exposed as the
`provider.archive` resource. With no adapter registered the outcome is
`unsupported`; `pending` and `failed` outcomes are retried by archiving again
with `syncProvider` left on, and so is `unsupported` once an adapter for that
provider is registered. Unarchiving with `syncProvider` on always asks the
provider to restore its copy, even when Dispatch had nothing to restore, so a
failed restore can be retried and a session archived only in the provider can
be brought back; the restore outcome is returned in `providerArchive` but not
stored, because an active agent keeps no provider archive state.

Provider calls are serialized per agent across processes
([DIS-194](https://linear.app/outfitter/issue/DIS-194)). The transaction that
changes the canonical archive also records what the provider should show in
`provider_archive_syncs` (identity migration 11) and claims a lease on it. A
command that finds the lease taken does not wait and does not call the
provider: it returns `providerArchive.status: pending`, and the command that
holds the lease applies the newest request when its own call returns, calling
the provider again if needed. An archive reads as stored `pending` from the
start of its call until an outcome is recorded. `syncProvider: false` changes
only Dispatch, so a call in flight does not follow it. An archive that was
overtaken by an unarchive returns `ConflictError`, which says whether the
provider copy was restored; an unarchive that was overtaken by an archive
returns that archive's state.

A lease lasts 30 seconds per native session, longer than either adapter's
deadlines. If its holder dies, commands get `pending` until it runs out, and
then an archive or reconcile retries. A call that returns after its lease ran
out checks the wanted state too, and repairs the provider if it undid a newer
change. Known gaps: a restore is not stored, so when its command dies or fails
it must be run again by hand; a provider child process that outlives a killed
Dispatch process and the lease can still write late; and a process that runs a
Dispatch version without leases is not serialized.
Stored provider errors are sanitized and bounded.
Each request says whether the agent's host is the local host: `DISPATCH_HOST_ID`,
then the legacy `DISPATCH_STATION_ID`, then `DISPATCH_HOST_NAME` or
`DISPATCH_STATION_NAME`, then the only registered host. Hook import resolves
its host the same way.

The Codex adapter (`src/providers/codex-archive.ts`,
[DIS-168](https://linear.app/outfitter/issue/DIS-168)) runs `codex archive
<session>` and `codex unarchive <session>` through the bounded runner that the
Codex queue uses (validated UUID, absolute executable from `DISPATCH_CODEX_PATH`
or `PATH`, 15-second deadline, 16 KiB output cap, `CODEX_HOME` passed through
when set). It never writes Codex's state database or rollout files and never
runs `codex delete`. It handles only local agents on the `default` profile;
remote hosts and other profiles are `unsupported`. When this process cannot tell which host it is on (several hosts registered and no `DISPATCH_HOST_ID` or `DISPATCH_HOST_NAME`), the request is `pending` so it can be retried once the host is configured. On a non-zero exit the adapter does not trust Codex's wording, which changed
by 0.177.4 ("failed to archive session" instead of "no rollout found",
[DIS-193](https://linear.app/outfitter/issue/DIS-193)). It checks, read-only,
where the rollout is: already under `archived_sessions/` (archive) or
`sessions/` (unarchive), plain or `.jsonl.zst`, with none left in the other
place, is a repeat request and `synced`; a rollout in both places is not
settled and stays `failed`; in neither place is `failed` because Codex has no such session. A busy session, a
timeout, or any other refusal is `failed` with a fixed message; Codex's stderr
is never stored. `__tests__/codex-archive-live.test.ts` round-trips a synthetic
session through an installed `codex` in a temporary `CODEX_HOME` when
`DISPATCH_CODEX_ARCHIVE_LIVE=1`; it passed against codex-cli 0.177.4.

Delivery to a Codex session archived outside Dispatch is rejected rather than
left unknown: when `codex queue` answers "session <id> is archived", the attempt
records `codex_queue_rejected:thread_archived` and the error says to run
`dispatch unarchive`.

The Antigravity adapter
([DIS-169](https://linear.app/outfitter/issue/DIS-169)) sets the conversation's
`archived` annotation through the profile's local language server: a Connect
JSON `POST` to `/product.v1.ConversationService/UpdateConversation` with
`{"conversationId", "annotations": {"archived": true | false}}` and the
`Connect-Protocol-Version: 1` and `x-antigravity-csrf-token` headers. It finds
the server from `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` only when
`basename(ANTIGRAVITY_APP_DATA_DIR)` names the conversation's profile and the
address is on loopback, otherwise from a hub discovery file
`~/.gemini/<profile>/daemon/hub_<n>.json` whose recorded `pid` is alive (the number in the name is not trusted). With no
running server the outcome is `pending` (`antigravity_ls_unavailable`) and a
later archive or `runtime workspace reconcile` retries it. Before archiving it calls `GetConversation` and
leaves a `RUN_STATE_RUNNING` conversation alone (`failed`, retryable) unless the
archive was forced; Dispatch's own guard already refuses an enrollment that is
`loading` without `force`. Errors keep only the Connect code, never the server
message or the token. It handles only local agents, never writes under
`~/.gemini/`, and never calls `DeleteConversation`. The endpoint, headers and
payload follow the behavior recorded in DIS-169 against `agy 1.5.27`; tests use
a local Connect stand-in, and the adapter has not yet been run against a real
Antigravity language server.

The Claude adapter
([DIS-170](https://linear.app/outfitter/issue/DIS-170)) always reports
`unsupported` with `claude_no_native_local_archive_api`, for archive and
unarchive. DIS-170 found no local archive command in Claude Code 2.1.340 and no
documented archive field in its session files; the 2.1.358 command list has none
either. The agent is archived in Dispatch only: it
leaves default listings and refuses messages. A local Claude transcript stays as
it was and `claude --resume <session-id>` still works. A Claude Project cloud
session has no local transcript, so the result names no local command for it. The
adapter never starts `claude`, never writes under `~/.claude/`, and `runtime
workspace reconcile` does not retry it.

## Pagination and recovery

Inventory reads are bounded to 1–50 agents and ordered by creation time plus
canonical ID. The first page freezes a SQLite row-membership high-water mark,
so later registrations do not leak into subsequent pages even when their
timestamps sort inside the original page range. Event reads are bounded to
1–200 records and use the observation store's fixed through-sequence snapshot;
events appended after the first page are excluded from that continuation.

Continuation cursors are opaque, versioned, length-bounded base64url values.
Their decoded JSON shape is strict. Event cursors are bound to the exact agent
ID, inventory cursors are bound to their `includeArchived` value, and both
cursor types are bound to their read scope. A malformed, cross-agent,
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
