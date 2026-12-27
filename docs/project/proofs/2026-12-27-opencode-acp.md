# OpenCode against the shared ACP client

OpenCode 1.19.6 works with Dispatch's ACP client and delivery ledger without a change to either. It needs its own launch settings and its own rule for approving the ACK tool. Dispatch cannot enroll an OpenCode agent yet; [DIS-206](https://linear.app/outfitter/issue/DIS-206) tracks that.

## What ran

On December 27, 2026, on Linux x64 with Bun 1.4.4, `withLocalAcpSession`, `launchAntigravity` and `deliverAntigravityMessage` ran against the real `opencode acp` process and the real actor MCP server. A scratch script swapped in OpenCode's executable and arguments. The database therefore records the provider as `antigravity`.

The model was a stand-in on localhost that calls the ACK tool once and then ends its turn. No account was used. **Not verified:** a real model, macOS, a remote host, and OpenCode's own sign-in.

| Check | Result |
| --- | --- |
| Create a session | Native ID returned in 2.6 to 7.4 s, with no prompt sent |
| Load it in a new process | Same native ID, `created: false` |
| Load an unknown ID | Refused, as `Internal error: OpenCode service failure` |
| Deliver one message | One attempt, `accepted_pending`, and one `native_tool` ACK for the right actor and message |
| Same delivery key again | Same attempt, no second prompt |
| Another key after the ACK | Refused |
| ACK for a different message ID | Refused by the actor MCP process, no ACK recorded |
| Process killed during the prompt | Attempt held as `unknown`, another key refused, session loads again |
| Three actors at once, each with its own profile and process | Each ACK named its own actor and message |

## Settings that differ from Antigravity

* **Launch:** `opencode acp --pure`. There is no `--app-data-dir`. A private profile needs `OPENCODE_CONFIG`, `XDG_DATA_HOME`, `XDG_CONFIG_HOME` and `XDG_STATE_HOME`, so the launcher must be able to set environment variables. `AcpOptions` has no field for them; the test used `/usr/bin/env`.
* **Workspace settings win.** An `opencode.json` in the working directory overrode the profile's permissions, exposed `bash` and the file tools, and started its own MCP server. `OPENCODE_DISABLE_PROJECT_CONFIG=1` prevented all of that, and an adapter must set it.
* **Tool name:** the ACK tool is `dispatch_dispatch_next_message_ack`, in the request's `title`. Antigravity sends `mcp_dispatch_dispatch_next_message_ack` in `name`.
* **Approval comes too early to check the message.** OpenCode asks for permission with an empty `rawInput` and sends the message ID only afterwards. The Antigravity rule, which compares that ID, refuses the call. The turn then still ends normally, so the attempt reads `accepted_pending` with no ACK.
* **What works instead:** in the profile's config, deny every tool except the ACK tool. The model was then offered only that tool. The actor MCP process still checks the actor, generation and message ID by itself.
* **Extra model call:** the first prompt in a session also sends the message text to `small_model` to make a title.
