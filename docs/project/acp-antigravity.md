# Local ACP and first-class Antigravity

The [Linear project](https://linear.app/outfitter/project/dispatch-next-acp-and-antigravity-c75694071517) and [implementation plan](https://linear.app/outfitter/document/implementation-plan-for-dispatch-acp-and-first-class-antigravity-6faf843d9048) track this work. [DIS-120](https://linear.app/outfitter/issue/DIS-120) proved a correlated text ACK and exact session load in a disposable Antigravity ACP session.

[DIS-128](https://linear.app/outfitter/issue/DIS-128) introduces a local ACP v1 client using the official TypeScript SDK. A caller selects an absolute executable and working directory, and can create or load one session within a bounded subprocess lifetime. The client forwards updates for that session, declines permission requests, and serializes prompt ownership by rejecting concurrent prompts. Provider setup, actor identity, and durable delivery are specified in the follow-up issues.

[DIS-130](https://linear.app/outfitter/issue/DIS-130) adds named Antigravity launch and operator diagnostics. [DIS-132](https://linear.app/outfitter/issue/DIS-132) connects the existing delivery ledger and actor-bound ACK, then qualifies restart recovery on the installed provider. [DIS-131](https://linear.app/outfitter/issue/DIS-131) ran that contract against OpenCode 1.19.6 with a stand-in model. It passed with other launch and approval settings, listed in the [OpenCode proof](proofs/2026-12-27-opencode-acp.md). [DIS-129](https://linear.app/outfitter/issue/DIS-129) tracks attachment to existing interactive Antigravity sessions separately.

## Antigravity CLI enrollment

With Antigravity CLI on `PATH`, obtain the local Dispatch station ID with `dispatch-next station ensure`. Set `DISPATCH_AGY_PATH` to an absolute executable path for an explicit local override. Choose an ACP app-data profile and use the same profile for the lifetime of the enrollment.

```sh
agy --version
dispatch-next runtime antigravity launch --station-id "$station" --name reviewer --profile "$profile" --cwd "$workspace"
dispatch-next runtime antigravity status --station-id "$station" --name reviewer
```

The launch command runs `agy acp` over stdio with sandboxing and closes the owned subprocess when the operation ends. The first call reserves the local name before creating the session. Repetition with the same station, name, profile, executable and working directory loads the exact recorded native session without sending a prompt. The persisted Dispatch enrollment ID is distinct from the ACP session ID. Authentication and provider data stay in the selected CLI profile. If the profile needs sign-in, use `agy acp --login --app-data-dir "$profile"` before enrolling.

The status command reads the local enrollment. A `pending` creation or interrupted `loading` operation is held for inspection. An enrollment records ownership and does not report a running model turn. An existing DIS-130 enrollment can join messaging by repeating launch with its original settings. Dispatch keeps the enrollment ID and native ID when it adds the actor binding.

On December 4, 2026, a disposable CLI profile on Antigravity 1.5.22 passed creation, fresh-process exact reload, and local status readback in `radio-test`. The launch and reload commands sent no prompts. A separate synthetic, no-tools turn against the same session verified authenticated CLI operation and returned the expected marker with `end_turn`.


## Addressed delivery and recovery

With DIS-132, use the enrollment's returned `id` as the recipient of `dispatch-next message send --activation request_delivery`. Use that message ID with `dispatch-next message deliver`. The sender must already have a local Dispatch actor ID. The two commands each use their own idempotency key.

```sh
dispatch-next message send --actor-id "$sender" --recipient-reference "$recipient" --activation request_delivery --idempotency-key "$send_key" --operator-reference operator/local --body "$body"
dispatch-next message deliver --actor-id "$sender" --local-station-id "$station" --message-id "$message" --idempotency-key "$delivery_key" --operator-reference operator/local
dispatch-next message show --actor-id "$sender" --message-id "$message" --operator-reference operator/local
```

Delivery reserves a durable attempt, loads the exact frozen ACP session, then marks the attempt as submitting immediately before the prompt. If session load fails, restore access to the session and retry with the same delivery key. While the prompt runs, Dispatch approves at most one invocation of its own ACK tool for the exact message in that native session. The tool process independently checks the actor binding and message ID. A turn receipt and a `native_tool` ACK are recorded separately. A lost prompt response leaves an unknown attempt held for reconciliation. Delivery does not use Rex terminal input. Rex was used to isolate the test processes.

Repeat `runtime antigravity launch` with the original settings for a fresh-process reconnect. Launch reloads the session without prompting. Repeating the original delivery key returns the same recorded attempt. A new key for a consumed message is rejected.

[December 4 CLI acceptance proof](proofs/2026-12-04-antigravity-cli-delivery.md) records the exact IDs, command outcomes, and native request counts.
