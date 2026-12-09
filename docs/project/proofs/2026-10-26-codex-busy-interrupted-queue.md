# Codex native queue proof

Date: 2026-10-26

## Scope

- Codex CLI v0.164.0.
- Synthetic Codex thread: `01a17a2d-2548-76f1-911b-2e25786bd7bf`.
- Rex session: `radio-test` (`session:01a17a09-1198-7aec-b38d-fe8fbfdadc7e`).
- Rex terminal block: `block:01a17a2d-0921-7330-9157-5bef80ef177e`.
- Read-only sandbox, approval policy `never`.
- No user session, global configuration, or repo source was changed.

Native delivery used only:

```text
codex queue --thread <thread-id> --message <text>
```

## Busy-turn result: delivered

The first turn was actively waiting on `/bin/sleep 20`. While that tool call was
running, the native queue command returned:

```text
Queued message 01a17a2d-7312-71f2-bb72-407e357b67af for thread 01a17a2d-2548-76f1-911b-2e25786bd7bf.
```

After the active turn completed at `2026-10-26T21:46:08.778Z`, Codex created a
new queued turn at `2026-10-26T21:46:08.942Z` and replied:

```text
DIS98-CODEX-BUSY-QUEUE-ACK-91C2.
```

The TUI rendered the same ordering:

```text
• Ran /bin/sleep 20
  └ (no output)

• DIS98-CODEX-BUSY-INITIAL-DONE

› Reply exactly DIS98-CODEX-BUSY-QUEUE-ACK-91C2.

• DIS98-CODEX-BUSY-QUEUE-ACK-91C2.
```

Result: `codex queue` is a supported addressable path to an already-running,
busy Codex owner. The queued item begins automatically as the next turn after
the current turn completes normally.

## Interrupted-turn result: accepted, then unknown

A second queued turn started `/bin/sleep 30`. While that turn was active, a
follow-up queue command returned:

```text
Queued message 01a17a2d-f083-7bd3-b47d-7db605481c52 for thread 01a17a2d-2548-76f1-911b-2e25786bd7bf.
```

The active turn was then canceled through Codex's native `Cancel task` dialog.
The rollout records:

```text
2026-10-26T21:46:41.495Z custom_tool_call_output: aborted by user after 3.9s
2026-10-26T21:46:41.506Z <turn_aborted> ... interrupted on purpose ...
2026-10-26T21:46:41.516Z turn_aborted reason=interrupted
```

After the original background sleep finished, the TUI remained idle. The
accepted follow-up nonce `DIS98-CODEX-INTERRUPT-QUEUE-ACK-5B8D` never appeared
in the native rollout and was never processed before the owner exited.

Result: the queue acceptance receipt does **not** prove durable delivery across
an interruption of the active turn. In this probe, the already-accepted
follow-up was not observable in the owner history after cancellation. That
absence does not prove the provider performed no work, so the correct terminal
observation is `unknown`, not `not_consumed` or `safe_to_retry`.

## Adapter implication

Treat the native queue result as `accepted_pending`, not `delivered`:

- A normal active-turn completion promotes the item only when its matching user
  turn appears.
- A `turn_aborted`/interruption moves unmatched accepted work to
  `reconciliation_required` / `unknown`.
- Do not automatically retry an accepted/unknown item. Hold it until there is
  positive evidence that the provider did not consume it or an operator gives
  an explicit disposition.
- Include an idempotency marker in the queued payload to aid reconciliation and
  deduplication. The marker does not guarantee exactly-once provider work.

Rollout source:

```text
/Users/operator/.codex/sessions/2026/10/26/rollout-2026-10-26T17-45-41-01a17a2d-2548-76f1-911b-2e25786bd7bf.jsonl
```

Operational note: Codex showed one pre-existing hook failure (`exit code 127`)
after startup. It did not prevent either queue probe; no hook or trust setting
was changed during this work.
