# Durable local correspondence

DIS-102 adds addressed messages, recipient facts, and delivery-attempt history
to the existing private SQLite database. The identity resource owns the
connection; messaging does not choose another path or own another database.
Provider submission follows in DIS-103/104.

## Operator workflow

Use [local enrollment](enrollment.md) to obtain the station and exact logical
conversation IDs. Operator commands require an acting conversation and bounded
evidence reference:

```sh
bun bin/cli.ts message send --actor-id rs_EXACT_SENDER_ID --operator-reference local/operator-action --recipient-reference rs_EXACT_RECIPIENT_ID --idempotency-key request-001 --activation request_delivery --body 'Please review the change.'
bun bin/cli.ts inbox list --actor-id rs_EXACT_RECIPIENT_ID --operator-reference local/operator-action --limit 20
bun bin/cli.ts message show --actor-id rs_EXACT_SENDER_ID --operator-reference local/operator-action --message-id EXACT_MESSAGE_ID
```

The IDs above are placeholders for returned canonical IDs. `inbox_only` is the
default activation. `request_delivery` records intent; admission does not call a
provider. Bodies are limited to 64 KiB of UTF-8. Native transcripts remain
canonical; this database stores only intentionally addressed message bodies and
bounded operational evidence.

`--recipient-reference` accepts a full canonical logical conversation ID, a
unique 12–26 character `rs_` prefix, or an alias scoped to the sender's station.
An alias may name its host, as in `mini/reviewer`. That finds the agent on that
host, and a send to another host is refused, because an address is not a grant.
It does not accept a provider-native conversation ID. Native IDs remain frozen
routing metadata behind the logical identity; resolving them would also require
an explicit provider/profile ambiguity policy.

Admission freezes the logical recipient, native target, profile, authority, and
binding generation. An identical request with the same sender-scoped idempotency
key returns the original message. A changed body, recipient request, or activation
conflicts. Alias changes cannot redirect an admitted message or its retry.

`message.read`, `message.ack`, and `message.reply` require the recipient actor.
Operator use records `operator` provenance. A reply atomically creates the
correlated return message and a provenance-bearing reply fact on the original;
ordinary send cannot inject a reply relationship. Read, ACK, reply, provider
acceptance, task responsibility, and completion remain separate facts.

## Actor-bound MCP

Ordinary `bin/mcp.ts` continues to expose only status and the three inspection
reads. It cannot call messaging or administration writes.

Launch `bun bin/mcp-actor.ts` with trusted local configuration for the exact
authorized native owner:

| Environment variable | Meaning |
| --- | --- |
| `DISPATCH_NEXT_DB` | Absolute path to the same private database |
| `DISPATCH_NEXT_ACTOR_ID` | Full canonical conversation ID |
| `DISPATCH_NEXT_ACTOR_NATIVE_ID` | Exact native conversation ID |
| `DISPATCH_NEXT_ACTOR_GENERATION` | Current managed binding generation |
| `DISPATCH_NEXT_ACTOR_PROVIDER` | `claude` or `codex` |
| `DISPATCH_NEXT_ACTOR_PROFILE` | Exact profile; defaults to `default` |

This process exposes exactly `inbox.list`, `message.show`, `message.read`,
`message.reply`, `message.ack`, and `message.send`. Authored factories share
domain operations with operator contracts while omitting actor and provenance
fields from model input. Every operation rechecks the exact current managed
binding. A changed generation or native scope invalidates the old process.
Teardown through `runtime.agent.stop` ends the binding, and an ended binding no
longer authorizes its actor, so the stopped process's credential is revoked
without a separate downgrade step.
Authorization and the selected synchronous operation share one immediate
transaction, so a concurrent authority change cannot slip between validation and
an inbox write. No provider I/O occurs while that transaction is held.

Recipient facts carry generated `native_tool` provenance with bound logical ID,
provider, native ID, and generation. This is a trusted local process binding,
not independent native-process attestation. Live proof must additionally
correlate the tool call to the actual native owner. Remote authentication and
automatic session takeover are outside this slice.

## Attempts and recovery

`message.attempts` and `attempt.show` expose bounded attempt and reconciliation
pages. `attempt.show` also reports the one-shot native notification marker,
including its scope, timestamp, and whether it records an `actual_dispatch` or
a conservative `legacy_unresolved` hold created while upgrading a pre-marker
submitting Claude attempt. `attempt.reconcile` appends explicit `unknown`,
`consumed`, or `not_consumed` evidence. `attempt.retry-allow` records a separate
operator disposition; actor MCP exposes neither operation.

Submission transitions from reserved to submitting before provider I/O. Provider
acceptance becomes `accepted_pending`, never an ACK. Lost or ambiguous results
become `unknown` and hold automatic retry. An interrupted process may leave
`submitting` durable: reopening does not establish whether another caller is
still active. The attempt stays held until explicit reconciliation.

```sh
bun bin/cli.ts attempt reconcile --actor-id rs_EXACT_ACTOR_ID --operator-reference local/interrupted-owner-review --attempt-id EXACT_ATTEMPT_ID --result unknown
bun bin/cli.ts attempt show --actor-id rs_EXACT_ACTOR_ID --operator-reference local/interrupted-owner-review --attempt-id EXACT_ATTEMPT_ID
```

Status preserves submission evidence; reconciliation and retry disposition are
separately inspectable history. Positive non-consumption evidence or explicit
operator disposition can release a retry hold. Proven consumption is terminal
and cannot be overridden into another submission. Idempotent retries of the
original attempt return its existing state.
Recipient read, ACK, and reply facts also prove message consumption and block
new reservations, submission of an already-reserved retry, and retry release.
Those facts do not identify which attempt caused consumption, so no attempt
reconciliation or task-completion record is fabricated from them.

For the Claude channel, `actual_dispatch` is committed before the external
native notification. It prevents concurrent or replayed HTTP requests from
publishing the same attempt twice, including after restart. It is not evidence
that Claude consumed the notification: a subsequent transport failure remains
ambiguous, and the marker is never deleted or reissued. `legacy_unresolved`
means the attempt was already submitting when this protection was introduced;
it remains held rather than being treated as newly eligible.

Inbox, fact, attempt, and reconciliation queries are bounded. Inbox/attempt
continuations are scoped to the actor or message. These are live history pages;
event inspection retains its separate fixed-snapshot cursor contract.
