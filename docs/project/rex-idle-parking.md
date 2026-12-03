# Opt-in parking of live Rex-hosted agents

[DIS-127](https://linear.app/outfitter/issue/DIS-127) covers graceful stopping and resuming of still-live Dispatch-owned agents. This December 3, 2026 assessment records inspected capabilities and a proposed acceptance contract. Live provider parking is awaiting qualification. Exited-pane cleanup is tracked in [DIS-126](https://linear.app/outfitter/issue/DIS-126).

## Inspected provider capabilities

The installed versions inspected were Codex CLI `0.172.0`, Claude Code `2.1.335`, and Rex `0.1.0-preview.27` at API revision 31. The following read-only commands were run during this assessment.

```sh
codex -V
codex --help
codex resume --help
codex exec resume --help
codex agents --help
codex debug --help
codex debug app-server --help
codex app-server --help
codex app-server daemon --help
claude -v
claude --help
claude agents --help
claude stop --help
```

`codex resume <SESSION_ID>` and `claude --resume <SESSION_ID>` select an explicit saved native conversation. A new owner must be independently matched to that native ID, the intended cwd, and its new process and Rex resource identities before Dispatch restores management authority.

Claude exposes `claude stop <id>` for background sessions and documents retaining their conversations for `attach` or `resume`. Its `--background` option can resume the same ID or create a copy when an owner already runs. The existing Dispatch native proof launches foreground interactive owners inside Rex. The inspected help supplies no assurance that `stop` safely applies to those foreground owners, or that it refuses a session that became busy after an idle observation.

Codex's CLI exposes exact-ID resume, message queueing, and shared app-server daemon control. The generated protocol from `codex app-server generate-json-schema --experimental --out <dir>` exposes thread status, unsubscribe, archive, realtime stop, and turn interruption. The unsubscribe and archive requests accept only a thread ID, while interruption targets a thread and turn. These requests supply no expected idle state, and none establishes a conditional graceful stop of a foreground Rex-owned process.

The earlier [native collector proof](proofs/2026-10-26-global-hook-capture.md) observed foreground owners exiting through native prompt controls. The [collector isolation proof](proofs/2026-10-27-collector-isolation.md) also observed graceful Codex exit. These dated results establish an existing path worth retesting. They do not qualify unattended parking on the current installed versions.

## Safe boundary

Parking needs an explicit per-launch opt-in policy. A recent idle display is insufficient evidence to issue a stop. Before a live stop, the operation needs all of the following facts for the same owned launch.

- The Rex server instance, session, window, block, process identity, native conversation, and Dispatch binding generation still match the ownership receipt.
- A provider-specific fresh status establishes a completed turn boundary with no running tools, background work, approval, elicitation, or unfinished native operation.
- The inbox has no outstanding message requiring handling and no unresolved delivery attempt for the target. Read, ACK, task acceptance, and task completion retain their existing distinct meanings.
- A durable parking intent freezes that target before provider I/O. The admission and submission paths enforce its gate so a concurrent request cannot start work during stopping.
- Every work ingress relevant to that owner participates in the gate or supplies an equivalent provider-side exclusion guarantee. A Dispatch database gate cannot exclude a person typing in the terminal or another client calling a provider's native queue.

If any fact is unavailable, the safe result is a visible hold. A successful write of `/exit` or another control input establishes only submission of terminal input. Parked state requires provider exit evidence matched to the owned process. A timeout or lost result leaves the stop attempt unresolved.

The present observation projection cannot establish this full boundary. `Stop` and `StopFailure` both project activity to `boundary`, task state remains `unknown`, and attention records notifications without a clearing transition. A recent projection can inform inspection, but supplies no complete no-work or no-approval certificate. Rex process observations deliberately corroborate routing independently of native lifecycle state. These contracts are implemented in [projections.ts](../../src/store/observations/projections.ts), [observation types](../../src/store/observations/types.ts), and [Rex observations](../../src/store/observations/rex.ts).

## New traffic and restart

A proposed parking intent should be durable and tied to one launch generation. Admission, delivery reservation, and delivery submission must examine it in the same database transaction that changes their own state. Checking the inbox once before external I/O leaves a race.

For a message admitted before the stop linearizes, the policy should cancel or hold the stop and leave that message available. A message arriving after the stop has begun must remain durable and cause a visible resume-needed condition. It cannot be treated as delivered merely because parking was requested. The policy needs an explicit decision about inbox-only admission while parked and about when a new activation may be scheduled.

On restart, Dispatch must inspect an existing stop intent before issuing another mutation. If the exact owned process exited, it can reconcile the intent to parked. If it still runs, the intent remains held until the adapter establishes the original result and current safe boundary. Missing resources, changed native identity, changed Rex instance, or uncertain process generation remain held. Restart must preserve inbox, native conversation identity, and the original operation evidence.

## Resume and frozen delivery targets

Resume retains the logical conversation and exact native conversation ID while registering the newly verified process in a fresh runtime binding generation. An old process receipt supplies no authority over the resumed process.

Inbox admission currently freezes the recipient native ID, authority, and binding generation. Delivery rejects a message whose frozen generation no longer matches the current managed binding. The existing behavior is in [message admission](../../src/store/inbox/messages.ts) and [attempt reservation](../../src/store/inbox/attempts.ts).

Parking must preserve those message and attempt records. An automatic resume cannot silently rewrite their frozen targets or replay accepted or unknown attempts. The minimum recovery path leaves original messages available through the recipient inbox and explicit read/ACK/reply tools, with any new provider activation recorded through an explicit generation-aware decision. A general automatic reactivation policy needs its own implementation and proof.

## Bounded provider probes

The December 3 Codex probe used disposable foreground owners in `radio-test`. Codex returned the native ID for a synthetic turn, a resumed owner showed its earlier reply, and `/exit` finished the exact test process. A new Dispatch CLI launch resumed the same native ID and displayed the same reply. A fresh CLI invocation recovered its verified receipt without creating another pane, then the owner exited with code 0. The fixture issued terminal input only after checking the recorded Rex instance, session, window, block, and process. This proves controlled foreground exit and continuity. The fixture did not exercise concurrent provider work ingress or a durable parking intent.

Claude's `stop` and `attach` commands offer a second narrow probe for a deliberately launched disposable background owner. That would qualify a background-owner mode separately, including whether Rex's pane hosts the owner or only its attachment. The current help does not establish conditional idle stopping, so this probe must also control incoming work and record that limitation.

Claude print mode exposes `--input-format stream-json` and `--output-format stream-json`. A controlled worker could potentially use terminal result events and an owned input stream as its boundary. EOF and graceful shutdown behavior were not tested. Adopting this mode would change the runtime and delivery contract and needs a focused integration decision.

## Acceptance before enabling live parking

1. Opt in one disposable launch and verify a fresh safe boundary for its provider. An otherwise identical launch without opt-in remains running.
2. Request graceful stop once, verify the exact owned process exited, and retain the native conversation and inbox. Record the actual provider version and resource identities.
3. Resume the exact native ID in a fresh binding generation, verify the same synthetic conversation, and retrieve and acknowledge a preserved inbox message.
4. Inject work before parking reserves its gate and after the durable intent is recorded. Verify the defined cancellation or resume-needed behavior, retained messages, and absence of duplicate provider submission.
5. Repeat with an approval pending, unfinished tool work, stale observations, a changed process generation, and an unverified target. Each must hold without issuing a live stop.
6. Restart after persisting intent and after losing the provider stop result. Reconcile the original attempt and verify that terminal control input is never blindly repeated.
7. Preserve a manual pane alongside the fixture and verify its identity and process remain present after parking and cleanup.

The last verified step is controlled Codex exit and exact-ID resume. The first unverified step is a provider guarantee that the same owner is still idle at graceful stop, or a runtime that can exclude every competing source of new work. Automatic live parking stays disabled pending that proof.
