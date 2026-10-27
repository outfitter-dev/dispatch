# First local proof: execution plan

Created 2026-10-26. Linear owns current status, dependencies, and acceptance
criteria. This is the navigation and sequencing record, not a second status board.

## Runnable Trails foundation

- [DIS-97: runnable Bun/Trails app](https://linear.app/outfitter/issue/DIS-97) —
  shared read contract, real CLI/MCP surface checks, reproducible tooling and CI.
- [DIS-98: isolated native integration proof](https://linear.app/outfitter/issue/DIS-98) —
  exact Rex/native bindings and evidence for Claude/Codex observation and delivery.

These can begin independently. DIS-97 uses supported published Trails packages;
DIS-98 qualifies native behavior only in explicitly targeted disposable
`radio-test` resources. Neither authorizes global hook installation or changes
to existing user sessions.

## Trustworthy local observation

- [DIS-99: identities and binding generations](https://linear.app/outfitter/issue/DIS-99) — depends on DIS-97.
- [DIS-100: durable events and state projection](https://linear.app/outfitter/issue/DIS-100) — depends on DIS-99 and DIS-98.
- [DIS-101: CLI/MCP inventory and timeline](https://linear.app/outfitter/issue/DIS-101) — depends on DIS-100.

## Acknowledged local messaging

- [DIS-102: durable inbox and attempt ledger](https://linear.app/outfitter/issue/DIS-102) — depends on DIS-99; can proceed alongside event ingestion.
- [DIS-103: native Codex delivery](https://linear.app/outfitter/issue/DIS-103) — depends on DIS-98, DIS-100, and DIS-102.
- [DIS-104: native Claude delivery](https://linear.app/outfitter/issue/DIS-104) — depends on DIS-98, DIS-100, and DIS-102.
- [DIS-105: complete exchange and recovery proof](https://linear.app/outfitter/issue/DIS-105) — depends on DIS-101, DIS-103, and DIS-104.

## Delivery discipline

Use issue-recommended branches and reviewable PRs. Keep shared foundation layers
below consumers in GitHub stacks. Use independent worktrees for independent
writes, and coordinate owners before any history rewrite.

The first implementation launch is DIS-97. Native capability investigation for
DIS-98 can proceed alongside it. Remaining issues stay queued behind their actual
dependencies; no broad rollout or original Dispatch migration is implied.

TRL issues are created from observed framework gaps, with a reproduction and
consumer link. Reuse existing canonical work. The current scaffold research
identified [TRL-1360](https://linear.app/outfitter/issue/TRL-1360) as the existing
record for stale release numbers in install examples, not a reason to duplicate
the issue or block the supported published-package bootstrap.

## Authorized early global capture

On 2026-10-26 Matt explicitly authorized global Claude and Codex hooks, provided
collector failures never block the native process. [DIS-106](https://linear.app/outfitter/issue/DIS-106)
tracks this bounded exception to the earlier probe-only setup: a local,
metadata-only capture feed, preserved existing hooks, hard execution bounds,
and native verification in `radio-test`. This authorization does not expand
DIS-98 into permission for unrelated global changes.

DIS-106 can proceed before the identity database. Its files are provisional
observation evidence for DIS-100; they do not establish logical identity,
Rex ownership, state projection, delivery, or acknowledgment.

## Qualified local implementation

DIS-107 adds the explicit station/enrollment and generation-fenced manage
authority prerequisite between inspection and native delivery. DIS-108 qualifies
the scoped Trails Warden force-audit backport used by DIS-100; the upstream
framework work remains separately tracked.

The [DIS-105 final local proof](proofs/2026-10-27-local-exchange.md) records the
completed exchange/recovery gate, including exact phase pins, native recipient
facts, duplicates, busy/stale behavior, synthetic unknown outcomes, store reopen,
observation gaps, and cleanup. The [operator fixture](../../fixtures/local-exchange/README.md)
keeps repeatable commands alongside the proof. Merge, deployment, a daemon/UI,
cross-station delivery, and original Dispatch migration remain later decisions.
