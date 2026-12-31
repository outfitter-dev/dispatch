# Session notifications

December 31, 2026. DIS-209 records notifications in the private local Dispatch database. Use the CLI or the authenticated operator MCP tool `dispatch_next_session_notify`. Both derive from `session.notify`. The read-only, actor and hosted MCP surfaces do not receive this operator capability. The operator attests to a result for a session. A bearer token does not prove who typed it.

## Subscribe and check the outcome

Use the canonical Dispatch IDs of a registered local session and a different [enrolled Claude Project thread](claude-project-delivery.md). The CLI uses the explicit host environment, the saved server host name, or the sole registered host. Operator MCP uses its server's registered host. The operator chooses a short public session name and a new subscription ID. The subscription freezes the destination session and binding generation. A coordinator needs an independent resolver and cannot be selected here.

```sh
dispatch session notify review-1 --action subscribe --source-id "$SOURCE" --target-id "$THREAD" --name "Release review" --confirm --json
dispatch session notify review-1 --action show --json
dispatch session notify review-1 --action complete --source-id "$SOURCE" --operation-key review-pass --result "The release review passed all checks." --links https://github.com/example/project/pull/25 --json
```

Give the agent the subscription ID, source ID and any run ID. It reports completion only after checking the task outcome. Each explicit report addresses that subscription alone, so its result cannot leak to a different subscriber. Use a short paragraph without credentials or URLs. Put up to four direct GitHub issue or PR links or Linear issue links in `links`. Omit queries, credentials and fragments. Hook payloads and raw transcript content are never copied into a firing.

By default the first `session.completed`, `session.blocked` or `session.exited` fires once. The normal worker consumes the existing lifecycle events for blocks and exits. A crash is an exit, never successful completion. To select signals explicitly, pass a JSON array in `signals` with the other inputs. Include `session.turn_stopped` only if a turn boundary is itself useful. `repeat: true` keeps the subscription active for subsequent events. Run `dispatch session notify review-1 --action cancel --json` to prevent future firings. Cancellation does not erase committed events.

A session subscription follows its canonical conversation. Optional `runId` requires the matching explicit completion input, lifecycle correlation or managed launch key. Launch keys may include spaces and slashes and are trimmed to the same 1–256 character contract as managed launches. A hook without a matching correlation or attributable launch cannot complete a specific run. Use a stable `operationKey` per result. Repeating the request reads the current state and a changed payload under the same key is rejected. Reusing a subscription ID cannot rearm a closed subscription.

When a shutdown hook matches one managed binding at capture time, the hook and the confirmed launch closure share a single exit identity. This includes a hook captured after the worker reported the closure while that binding still owns the session. If the hook matches two runs at the instant a binding changes, it cannot fire either subscription. The worker waits for an unambiguous exit or a confirmed closure. Unmanaged shutdown observations keep their individual identities. A verified stop records closure evidence without guessing an exit code.

The daemon commits a firing with its observation cursor or exit claim. The subscription starts at the current observation and closed-launch positions, even before the first daemon start. `fireCount` and `latest` describe committed events. DIS-210 adds opt-in delivery to a Claude Project thread. DIS-211 is the separate check for visible arrival.

## Opt in to Claude Project delivery

Use a long-lived enrolled thread. The [Claude CLI](https://code.claude.com/docs/en/claude-code-on-the-web#send-follow-ups-from-the-cli) accepts a known session ID. We have no verified lookup from a project to the current coordinator session after recycling. Coordinator delivery stays held until a trusted resolver can verify the current destination at send time.

After authorizing this destination and reviewing any pending notifications, set all three variables on the worker process. Omitting any one disables notification delivery.

- `DISPATCH_AUTO_DELIVERY_SENDERS` lists approved canonical source IDs, comma separated. This list also controls existing automatic Codex deliveries. Prefer a dedicated proof database for a test.
- `DISPATCH_NOTIFY_THREADS` lists approved canonical Dispatch IDs for enrolled Claude Project threads, comma separated. Every listed sender can notify every listed thread. Wildcards, implicit operator status and parent relationships confer no authority here.
- `DISPATCH_CLAUDE_PATH` pins an absolute executable. The worker never searches the path for an unattended submission.

An enabled worker checks that executable at startup and again before admitting a pending notification. An unavailable or nonexecutable path produces a configuration error and leaves those notifications pending for a corrected configuration. The adapter repeats its check immediately before submission.

Each new firing persists a pending delivery in the same transaction. Pending firings remain eligible if permission is enabled later. Earlier DIS-209 local-only firings have no delivery record and are never backfilled. The worker admits at most one pending firing per pass. It freezes the enrolled session and generation, reserves a single inbox attempt per event and destination, then passes the message on stdin through the [existing Claude Project adapter](claude-project-delivery.md). The body contains only the public name, outcome, paragraph, direct links and correlation ID. Credential and URL checks catch common mistakes. Use public text only and never paste logs, secrets or signed links. The recipient is never asked to acknowledge.

For overlapping subscriptions on the same event and frozen destination, the first admitted name and links form the message. Other authorized subscriptions with the same result share its attempt and receipt. A conflicting explicit result is held without borrowing that receipt. Older stored text remains readable and cancellable after validation rules change, while every outgoing notification must satisfy the current stricter checks.

`session notify ... --action show --json` includes `latest.delivery` with message and attempt IDs when assigned. A changed binding or denied admission is held. A pending or reserved entry has no confirmed submission. A `submitting` attempt after interruption or an `unknown` result needs reconciliation. The worker never resends either. A rejection stays rejected. `accepted_pending` means the provider returned a matching receipt. It cannot establish arrival, read status, acknowledgment or task completion.

## Local verification

Run `bun test __tests__/session-notify*.test.ts`. The process test uses an isolated database and a synthetic executable. It exercises the real enrollment, subscription, completion and status commands and worker restart. The attempt tests cover concurrent workers, overlapping subscriptions, stale enrollment, rollback and lost receipts. No live Claude acceptance or visible arrival has been established by these tests.

The worker and CLI share SQLite's write-ahead log. A Linux regression reproduced the short-lived CLI removing the worker's shared-memory file. Opening and closing another descriptor can [cancel the process's SQLite locks](https://www.sqlite.org/howtocorrupt.html#posix_advisory_locks_canceled_by_a_separate_thread_doing_close_). Verify private modes by inspecting metadata while SQLite owns the connection. The two-process regression in `identity-database-open.test.ts` checks that the worker retains its shared-memory file.
