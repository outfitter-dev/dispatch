# Claude existing-owner native delivery proof

Date: 2026-10-26

## Scope

- Synthetic, one-way, localhost-only channel named `dispatch-probe`.
- Claude Code session ID: `42cf4487-c0e8-4def-8d0e-8fdabd028286`.
- Rex session: `radio-test` (`session:01a17a09-1198-7aec-b38d-fe8fbfdadc7e`).
- Rex terminal block: `block:01a17a2b-6e1f-7883-8bc2-42d3acaaad34`.
- No plugin installation, global MCP/config mutation, competing resume, or user-session reuse.

## Native route

Claude Code v2.1.310 was started interactively with the isolated MCP config and:

```text
--session-id 42cf4487-c0e8-4def-8d0e-8fdabd028286
--strict-mcp-config
--dangerously-load-development-channels server:dispatch-probe
```

After accepting the native local-development warning, Claude displayed:

```text
Channels (experimental) messages from server:dispatch-probe inject directly in
this session · restart without --dangerously-load-development-channels to stop
```

The locally spawned MCP subprocess bound only `127.0.0.1:18788`. A POST to
`/native-delivery-probe` returned `ok`.

## Observable delivery

The already-running terminal rendered the inbound event:

```text
← dispatch-probe: Reply exactly: DIS98-CLAUDE-CHANNEL-ACK-7F3A
```

It then rendered the owner response:

```text
⏺ DIS98-CLAUDE-CHANNEL-ACK-7F3A
```

The native Claude transcript records the same session ID for both edges:

```json
{"type":"user","uuid":"a0078969-d499-46b9-8ea8-2cd5a69b4029","sessionId":"42cf4487-c0e8-4def-8d0e-8fdabd028286","timestamp":"2026-10-26T21:44:43.963Z","content":"<channel source=\"dispatch-probe\" path=\"/native-delivery-probe\" method=\"POST\" probe=\"dispatch-next-native-delivery\">...DIS98-CLAUDE-CHANNEL-ACK-7F3A...</channel>"}
{"type":"assistant","uuid":"1a62ba43-cf38-4303-b9ac-151fd29e1723","sessionId":"42cf4487-c0e8-4def-8d0e-8fdabd028286","timestamp":"2026-10-26T21:44:47.525Z","text":"DIS98-CLAUDE-CHANNEL-ACK-7F3A","stop_reason":"end_turn"}
```

Transcript source (not copied here because it contains unrelated injected user
context):

```text
/Users/operator/.claude/projects/-Users-operator-grid-artifacts-dispatch-next-full-implementation-native-delivery/42cf4487-c0e8-4def-8d0e-8fdabd028286.jsonl
```

## Conclusion

Supported Claude native Channels provide an addressable route into an already
running, explicitly launched owner session. The delivery boundary is the MCP
channel notification; no terminal text injection or second process resuming the
same conversation is needed.

The startup banner also showed `server:dispatch-probe · no MCP server configured
with that name`, but this was contradicted by the spawned server listener, the
rendered inbound event, and the same-session transcript/response. Treat the
banner line as a diagnostic-display defect, not a delivery failure.
