# Local conversation history

December 31, 2026. The first part of DIS-5 adds internal readers for plain Claude and Codex JSONL files. Provider transcripts stay canonical. This layer has no startup, attachment or provider calls and no public operation.

An explicit scan visits up to 2,048 directory entries per provider. It uses `CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects` and `CODEX_HOME/sessions` plus the optional `archived_sessions` or their equivalents under `~/.codex`. A caller may also select an absolute transcript inside that layout. Symlinks and nonregular files are refused. Compressed transcripts and unavailable roots leave coverage partial.

Each large file starts with 64 KiB at the beginning and 192 KiB at the end. Repeat indexing to fill the middle in 256 KiB pages. An append can also refresh the recent tail. One additional alignment byte per window preserves record boundaries.

The parser keeps text, tool calls and results from public message blocks. It skips duplicate events, hidden reasoning and images. Malformed or oversized records, missing segments and clipped content keep the result partial. Text is limited to 4,096 characters per item, tools to 128, paths to 1,024 and a message to 64 items. A partial final record can recover on append.

Run `bun test __tests__/history-sources.test.ts __tests__/history-parse.test.ts __tests__/history-windows.test.ts` with synthetic files. The dependent DIS-5 change adds durable indexing, explicit cleanup and the operator read surface.
