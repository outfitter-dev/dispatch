# Durable local observation

DIS-100 imports private native-hook metadata into the identity resource's
single SQLite database. The append-only journal, projections, source generations,
replay receipts and byte cursor updates share transactional boundaries. Native
transcripts remain canonical; their contents are not mirrored here.

## Importing capture

The global collector writes both providers to one UTC daily file. Import one
provider-scoped pass for each provider, supplying the correct profile and station:

```sh
bun bin/cli.ts observation import --path /absolute/capture/2026-10-26.jsonl --provider claude --profile default --station local
bun bin/cli.ts observation import --path /absolute/capture/2026-10-26.jsonl --provider codex --profile default --station local
```

The path must be absolute and a private regular file; direct symlinks are refused.
Each invocation reads at most 8 MiB and accepts metadata envelopes up to 256 KiB.
Its summary reports imported observations, skipped other-provider records, gaps,
replay receipts, cursor position, and trailing bytes. Repeat the command until
the current file snapshot is consumed. Imports are explicit writes and are
excluded from the MCP allowlist. This slice does not start a background watcher.

Valid records for the other provider advance this source's cursor without an
event or false gap. Malformed records with a recognizable provider belong only
to that provider's pass. Unknown or unclassifiable records become bounded gaps.
Complete records within the read batch may be parsed for provider classification
before their envelope-size rejection; input memory remains bounded by the batch.

Blank framing lines are ignored. Small unfinished tails wait for a newline. An
overlong broken record emits a gap and is discarded across bounded passes until
a newline, so it cannot stall all later valid records. No raw broken content is
retained. File replacement, truncation and changed pinned fingerprints/checkpoints
start a fenced generation with an explicit gap; reopen resumes the committed
cursor. The fingerprints are bounded coverage checks, not full-file attestation.

## Identity, evidence and state

A valid native receipt registers its exact station/provider/profile/session key
observe-only. It does not create a Rex association or authorize delivery. The
journal retains local sequence, capture/receipt times and bounded metadata.
Capture time comes from the local collector, not an asserted native occurrence
time. Supported UTC timestamps have at most millisecond precision and normalize
to fixed ISO spelling before ordering; unsupported sub-millisecond precision
is rejected rather than silently rounded. Native prompt/turn IDs provide correlation; they do not deduplicate every
Stop. Exact source-generation/offset/hash receipts provide import replay safety.

Activity, presence, attention and task are separate dimensions. Prompt/tool
activity can establish working; Stop establishes boundary; interruption/failure
can establish interrupted. SessionStart/End are lifecycle evidence, not continuous
process probes. Notifications record observed attention without claiming a human
is blocked. Task state stays unknown. Older captured evidence remains in history
without overwriting fresher dimension state. Staleness and gaps expose uncertainty.
When a session end arrives late, its presence record can still say absent. Newer work, interruption or a blocking prompt keeps the turn unsafe to stop. Capture time orders these events, with journal sequence breaking ties.
Each dimension expires using its own capture timestamp. Overall feed freshness
is reported separately: a new notification cannot refresh old working evidence.
A later qualified record from the source that owns a gap can restore that
source's health even when importing historical capture. Each source retains its
own unresolved gap, so evidence from another source cannot clear it, and one
source recovering cannot hide another source's outstanding gap. Unscoped gaps
require sufficiently recent native capture evidence. `lastGapSequence` reports
the latest unresolved gap, or null when none remain; journal history is retained.
Migration 5 rebuilds this materialized gap state from the existing journal.

Rex observations require explicit native corroboration and the exact server,
instance, session, block and process tuple. They may establish an observe-only
association; discovery never upgrades managed authority. An unverified claim
records a gap and leaves bindings unchanged. Disconnect degrades knowledge rather
than fabricating an offline transition.

Timeline queries use a fixed through-sequence snapshot. Source-wide gaps affect
a conversation only after that conversation first appeared in the source; earlier
gaps are not retroactively attributed. Public agent/timeline contracts follow
under DIS-101.
