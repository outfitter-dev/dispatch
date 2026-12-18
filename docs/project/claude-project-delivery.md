# Claude Project delivery

December 10, 2026. DIS-177 adds explicit local operator enrollment and native cloud delivery for Claude Project threads. The CLI submits through `claude -p --cloud SESSION --output-format json`, with the body piped on stdin. This documented input path keeps bodies out of process arguments and prevents message text from being parsed as options. [Native follow-up documentation](https://code.claude.com/docs/en/claude-code-on-the-web#send-follow-ups-from-the-cli). This path uses the host's existing Claude sign-in. Hosted OAuth and per-caller linking are separate integration layers.

## Enrollment and delivery

`runtime.claude-project.enroll` records the host, project, role, optional thread, native session, operator reference, and binding generation. It requires `confirm: true` and the current `expectedGeneration` (zero for a new target). A thread requires its `cmsg_` thread ID. A coordinator uses its `chan_` project ID and omits the thread ID. The CLI returns a logical conversation ID with a managed `claude-project` profile. `session_` and `cse_` aliases normalize to the same `session_` address.

Enroll through the local CLI using `--input-json` or a private `--input` file. The input fields are `hostId`, `projectId`, `role`, `threadId` for a thread, `nativeSessionId`, `expectedGeneration`, `operatorReference`, and `confirm`. Supply `conversationId` only when explicitly relinking an already enrolled target. A thread's native session stays frozen. Enrolling a new session for that thread requires a new identity.

Send an addressed message to the returned logical conversation with `request_delivery`, then use the existing `message.deliver` operator command. It selects the native cloud adapter from the frozen recipient profile. `DISPATCH_CLAUDE_PATH` can pin an absolute executable. Otherwise the host resolves Claude on its own `PATH`.

The adapter sends the stored body unchanged. It adds no status question or acknowledgement instruction. Read and ACK remain separate inbox facts. Successful CLI JSON establishes provider acceptance only when it names the exact target session. The receipt lives in the existing attempt ledger, available through `message.attempts` and `attempt.show`.

## Coordinator replacement

A coordinator send requires a host-supplied `CoordinatorResolver` that independently resolves the current native session for the project. That resolver is a trusted integration dependency, outside model and CLI inputs. The standalone CLI currently has no qualified resolver. It holds coordinator delivery with `relink_required` instead of asserting freshness from the enrollment record.

A changed, unavailable, or failing resolver persists the same hold. Inspect it with `runtime.claude-project.show --conversation-id ID`. An operator verifies the replacement, then reenrolls the existing conversation with its current generation. Enrollment adds an immutable native association and enrollment record and advances the binding generation. Earlier messages and attempts keep their original target and generation. The operator must explicitly address a new message to the replacement after reviewing the held intent. Unknown previous submissions remain subject to reconciliation and explicit retry disposition.

## Failure and recovery

The adapter reserves and claims a durable attempt before provider I/O. Repeating an attempt key returns the stored result even if the executable later becomes unavailable. The inbox store blocks a fresh key while an unresolved submission exists. A timed-out process, interrupted invocation, nonzero exit, malformed or truncated output, wrong-session receipt, or exception produces `unknown`. These outcomes require the existing reconciliation workflow before any retry. A definite local executable or input validation failure records rejection before any provider submission.

Route holds and enrollment generations use the same private identity database as messages. The active-route check and submission claim share one immediate SQLite transaction, so a hold committed before the claim prevents provider I/O. Transactional checks reject stale operator generations and overlapping native ownership. An explicit replacement never rewrites a frozen attempt. A single host/project/role/thread tuple has one enrolled target. Generation-specific enrollment evidence preserves the operator reference.

## Verification boundary

Regression tests exercise the real message-delivery trail with a synthetic executable, durable attempt ordering and replay, unknown-result holds, thread freeze, coordinator replacement, failed resolver holds, resolver races, and refusal of enrollment over MCP. These checks establish the local adapter contract. Native Claude acceptance and end-to-end hosted return delivery require the ascent's separately recorded synthetic live acceptance run.

The [live native submission proof](proofs/2026-12-10-claude-project-native.md) records exact-session provider acceptance and duplicate suppression from the source adapter. Provider transcript arrival remained unverified while the machine was locked.
