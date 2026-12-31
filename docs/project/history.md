# Local conversation history

December 31, 2026. DIS-5 adds an operator-requested index of plain Claude and Codex JSONL files. Provider transcripts stay canonical. Dispatch startup, worker attachment, archive and reconciliation never start this index. No App Server, terminal inspection, provider invocation or network request supplies its content.

## Find a conversation

Use a registered local host. The CLI uses an explicit host selector, the saved host name or the sole registered host. The operator MCP server fixes its own host. Index only data that the operator is authorized to read. Tools and messages can contain sensitive text. Enabling operator MCP makes the indexed text available to holders of that operator token.

```sh
dispatch history index --provider codex --json
dispatch history query --mode list --provider codex --json
dispatch history query --mode read --source-id 1 --json
dispatch history query --mode search --provider codex --text "regression" --item-type tool_call --tool shell --file-path src/ --from 2026-12-01T00:00:00Z --to 2027-01-01T00:00:00Z --json
dispatch history index --source-id 1 --json
```

Replace `1` with a returned source ID. Use `--agent-id` for an exact native session ID or a Dispatch conversation ID associated through the host's existing default-profile native key. Discovery cannot register an agent or grant it authority. Claude subagent files have distinct source IDs and do not inherit their parent's identity. When a native ID matches both providers, `read` requires `--provider` or `--source-id` to select one conversation. Item filters cannot disambiguate a read. List and search can still span both providers.

`history.query` is the single read contract for the CLI and bearer-authenticated `dispatch_next_history_query`. Plain stdio, agent channels and hosted MCP have no history access. MCP uses the JSON fields `agentId`, `sourceId`, `itemType` and `filePath`. The CLI alone can run `history.index`.

List orders files by modification time. Read orders items by source and byte position. Search sorts newest timestamps first. Date filters use an inclusive start and exclusive end and skip undated items. Text search is literal with ASCII case folding, tool names are exact and path fragments are case-sensitive. Only structured tool arguments expose a file path. Pages default to 20 entries and allow up to 50. Repeat the same filters with `--cursor` set to `nextCursor`. A changed index or identity binding invalidates that cursor.

## Coverage and freshness

Both `partial` and `stale` apply across the requested scope, including an empty result. A stale answer is also partial. `status` on each source describes that individual file. Reads check stored file and directory metadata without enumerating profiles or refreshing content. Directory changes can mark a broad search stale even when the listed files are unchanged. A targeted index cannot establish complete provider coverage.

An explicit scan visits up to 2,048 directory entries and processes up to four changed files per provider. It uses `CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects` and `CODEX_HOME/sessions` plus the optional `archived_sessions` or their equivalents under `~/.codex`. Pass `--provider` and `--path` to select a single absolute transcript inside that layout. Symlinks and nonregular files are refused. Compressed transcripts and unavailable roots leave coverage partial.

Each large file starts with 64 KiB at the beginning and 192 KiB at the end. Repeat indexing to fill the middle in 256 KiB pages. An append can also refresh the recent tail. Additional bounded reads check line alignment and sample both file boundaries. Device, inode, size, modification time, offsets and the sampled bytes distinguish common replacements and appends. This cannot detect arbitrary interior changes that preserve metadata and both samples.

The index keeps text, tool calls and results from public message blocks. It skips duplicate events, hidden reasoning and images. Malformed or oversized records, missing segments and clipped content keep the result partial. Text is limited to 4,096 characters per item, tools to 128, paths to 1,024 and a message to 64 items. A partial final record can recover on append.

## Retention

DIS-13 remains open for the wider store policy. This index has no timed eviction. The private database admits at most 2,048 active sources, 100,000 items and 64 MiB of estimated item storage across hosts. This budget counts UTF-8 text, tool and path bytes plus 128 bytes per item. SQLite pages, directory metadata, recovery pointers and audit receipts are separate. A page that exceeds capacity rolls back with `saturated` and `partial` set. It never evicts an unrelated source.

```sh
dispatch history index --source-id 1 --clear --confirm --json
dispatch history index --source-id 1 --json
```

The first command removes only that file's derived items and frees its slot. Ordinary discovery leaves it cleared. Keep the ID for the second command, which rebuilds the file if it still exists. An explicit refresh of a replaced or truncated file also retires the prior generation. Both paths record the previous file identity, revision, time, reason and removed count. No operation deletes a provider file, correspondence, attempt or receipt. Clearing does not guarantee physical erasure from SQLite or backups.

An unchanged Codex rollout moved between its active and archive directories retains its source ID, byte coverage and cleanup marker when device, inode and filename match and its former path is safely absent. Independent copies and changed files retain separate sources.

## Verification

`bun test __tests__/history-*.test.ts` uses synthetic files and disposable databases. `bun test __tests__/operator-mcp-http.test.ts -t 'indexed local history'` compares the real CLI and bearer MCP on loopback and checks that MCP cannot index. These checks do not establish coverage of a particular live profile.
