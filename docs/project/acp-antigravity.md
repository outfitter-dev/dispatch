# Local ACP and first-class Antigravity

The [Linear project](https://linear.app/outfitter/project/dispatch-next-acp-and-antigravity-c75694071517) and [implementation plan](https://linear.app/outfitter/document/implementation-plan-for-dispatch-acp-and-first-class-antigravity-6faf843d9048) track this work. [DIS-120](https://linear.app/outfitter/issue/DIS-120) proved a correlated text ACK and exact session load in a disposable Antigravity ACP session.

[DIS-128](https://linear.app/outfitter/issue/DIS-128) introduces a local ACP v1 client using the official TypeScript SDK. A caller selects an absolute executable and working directory, and can create or load one session within a bounded subprocess lifetime. The client forwards updates for that session, declines permission requests, and serializes prompt ownership by rejecting concurrent prompts. Provider setup, actor identity, and durable delivery are specified in the follow-up issues.

[DIS-130](https://linear.app/outfitter/issue/DIS-130) adds named Antigravity launch and operator diagnostics. [DIS-132](https://linear.app/outfitter/issue/DIS-132) connects the existing delivery ledger and actor-bound ACK, then qualifies restart recovery on the installed provider. [DIS-131](https://linear.app/outfitter/issue/DIS-131) runs that contract against OpenCode. [DIS-129](https://linear.app/outfitter/issue/DIS-129) tracks attachment to existing interactive Antigravity sessions separately.

## Antigravity CLI enrollment

With Antigravity CLI on `PATH`, obtain the local Dispatch station ID with `dispatch-next station ensure`. Set `DISPATCH_AGY_PATH` to an absolute executable path for an explicit local override. Choose an ACP app-data profile and use the same profile for the lifetime of the enrollment.

```sh
agy --version
dispatch-next runtime antigravity launch --station-id "$station" --name reviewer --profile "$profile" --cwd "$workspace"
dispatch-next runtime antigravity status --station-id "$station" --name reviewer
```

The launch command runs `agy acp` over stdio with sandboxing and closes the owned subprocess when the operation ends. The first call reserves the local name before creating the session. Repetition with the same station, name, profile, executable and working directory loads the exact recorded native session without sending a prompt. The persisted Dispatch enrollment ID is distinct from the ACP session ID. Authentication and provider data stay in the selected CLI profile. If the profile needs sign-in, use `agy acp --login --app-data-dir "$profile"` before enrolling.

The status command reads the local enrollment. A `pending` creation or interrupted `loading` operation is held for inspection. An enrollment records ownership and does not report a running model turn. Antigravity delivery and actor-bound ACK are tracked in DIS-132, which must preserve the enrollment's Dispatch ID when joining the messaging path.

On December 4, 2026, a disposable CLI profile on Antigravity 1.5.22 passed creation, fresh-process exact reload, and local status readback in `radio-test`. The launch and reload commands sent no prompts. A separate synthetic, no-tools turn against the same session verified authenticated CLI operation and returned the expected marker with `end_turn`.
