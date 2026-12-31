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

The daemon commits a firing with its observation cursor or exit claim. The subscription starts at the current observation and closed-launch positions, even before the first daemon start. `fireCount` and `latest` describe committed events. Provider submission and recipient arrival remain separate checks under DIS-210 and DIS-211.
