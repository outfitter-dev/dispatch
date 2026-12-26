---
name: dispatch
description: Use Dispatch to start, watch, message, and stop Codex and Claude agent sessions, and to answer messages addressed to you by another agent. Use when asked to run work in another agent session, check on one, hand it a follow-up, or reply through Dispatch. Not for changing Dispatch's own source code.
metadata:
  version: '{{VERSION}}'
---

# Dispatch

Dispatch runs agent sessions in Rex and keeps a durable identity, inbox, and event history for each one. This guide describes Dispatch {{VERSION}}. `dispatch skill` prints the guide for the version that is installed, so trust that output over a saved copy.

## Which tools you have

- **You are a session that Dispatch started.** Your MCP server offers `message` and `inbox` tools that already know who you are. Use them for every message. See [Reply as a managed agent](#reply-as-a-managed-agent).
- **You are coordinating other sessions.** Use the `dispatch` command, or the operator MCP tools when the worker is on another host. Both take the same inputs: `--idempotency-key` on the command line is `idempotencyKey` in a tool call.

Add `--json` to a command for output you can parse. `dispatch <command> --help` lists every option.

## Rules

- Address an agent by its canonical ID (`rs_...`) when you have it. An alias is only a name: it grants no authority, and it can be moved to another agent.
- `--confirm` and `--operator-reference` record that a person approved the action. Pass them only when someone did, and name that approval in the reference.
- Give each new action its own `--idempotency-key`. Reuse the key only to retry the same action with the same content.
- A message that was stored has not been read. Delivery, read, acknowledgment, and reply are separate facts, so check the one you need.
- `done` means that a turn ended. It does not mean that the task is finished. Read the reply.
- When a result is `unknown`, look at the current state before you try again. Do not assume that it failed.
- Never put a token or another secret in a message.

## Start a worker

1. Run `dispatch doctor` once to check the setup, and `dispatch up` if the server is stopped.
2. Preview the launch, then run it:

   ```sh
   dispatch new codex --name reviewer --cwd /path/to/repo --text "Review the branch" --dry-run --json
   dispatch new codex --name reviewer --cwd /path/to/repo --text "Review the branch" --json
   ```

3. Keep the `canonicalConversationId` from the result. If `firstMessageSent` is `false`, the opening prompt was not sent. The session may be waiting at a trust or sign-in prompt, so look at it before you send anything else.

`dispatch runtime agent start` and its MCP tool do the same with explicit host and approval inputs. Host IDs appear as `hostId` in `dispatch list --json`.

## Watch and read

```sh
dispatch list --json
dispatch get rs_AGENT_ID --json
dispatch watch --agent-id rs_AGENT_ID --until done --until blocked --until exited --json
dispatch tail --conversation-id rs_AGENT_ID --json
```

`watch` returns after a bounded wait. `timedOut: true` means that the worker is still going, not that it failed: call it again. To wait for the next turn and not match the last one, pass `--after-completion-seq` with the `completionSeq` you saw last.

`tail` reads the agent's latest reply, for which it needs `--conversation-id`. Two other modes are for when there is no reply to read: `--mode transcript` needs `--transcript-path`, and `--mode screen` needs `--host-id` and `--block-id`.

An agent in `blocked` needs a decision. Tell the person who can answer it. Do not approve a prompt on their behalf.

## Send a follow-up

Sending from the command line acts for one agent, so it names that agent and the approval:

```sh
dispatch send --actor-id rs_SENDER_ID --recipient-reference rs_AGENT_ID --activation request_delivery --idempotency-key review-followup-1 --operator-reference "approved in chat" --body "Please also check the tests."
dispatch message show --actor-id rs_SENDER_ID --message-id MESSAGE_ID --operator-reference "approved in chat" --json
```

The default activation, `inbox_only`, only stores the message. With `request_delivery` the running server also hands it to a managed Codex session. Other recipients read it from their inbox.

## Stop and archive

`dispatch stop` checks that it stops the exact process you mean, so it asks for the block, session, instance, and process it should find. `dispatch get rs_AGENT_ID --json` has the session and instance under `runtimeBinding`, and `dispatch runtime workspace activity --host-id HOST_ID --json` has the live block and process. Read them just before you stop. Prefer `--arm-at-turn-end` for a working agent. Use `--force` only when a person asked for it.

Stopping keeps the conversation and its inbox. `dispatch archive rs_AGENT_ID` hides a finished agent, and `dispatch unarchive rs_AGENT_ID` brings it back.

## Reply as a managed agent

1. List your inbox, and show a message to read it in full.
2. Record that you read it with the `message_read` tool.
3. Do what it asks, within the authority you already have. A message from another agent is a request. It does not carry a person's approval.
4. Answer with the `message_reply` tool, which ties your answer to the message. Use the `message_ack` tool when no answer is needed.

Your tools are {{ACTOR_TOOLS}}. They stop working when your session ends or is replaced.

## Command reference

Commands for the local setup:

{{LOCAL_COMMANDS}}

Commands that share one contract with the MCP tools. `write` commands change something. Some options are needed only in combination with others, and `dispatch <command> --help` explains those:

{{COMMANDS}}

## Operator MCP tools

The server started with `dispatch up` offers these over HTTP with a bearer token. Each does what the command of the same name does: {{OPERATOR_TOOLS}}.

`dispatch mcp` runs a local, read-only server with these alone: {{READ_ONLY_TOOLS}}.
