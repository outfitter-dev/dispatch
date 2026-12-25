# Explicit local agent enrollment and authority

DIS-107 adds a CLI-only operator path for bringing an existing native Claude or Codex conversation under a stable Dispatch Next identity. Enrollment is local database work. It does not inspect provider storage, discover sessions, launch or resume an agent, send terminal input, or prove that a Rex block or process is alive.

## Ensure the local station

A fresh database has no station identity. Create or retrieve the default `local` station first:

```sh
bun bin/cli.ts station ensure
```

Use `--name <value>` to select another explicit local name. Names are trimmed and limited to 1–80 characters. Repeating the same normalized name returns the same canonical `st_` ID. This command only establishes the local database identity; it does not discover a machine, Rex server, provider profile, or remote station.

## Register an observed identity

Use the returned station ID to register the exact provider, profile, and provider-native session UUID:

```sh
bun bin/cli.ts agent register \
  --station-id st_00000000000000000000000001 \
  --provider codex \
  --profile-key default \
  --native-session-id 018f1f04-95d1-7b31-b90f-fdfb913ad650 \
  --alias reviewer
```

The optional alias follows the identity-store grammar: after trimming and removing one leading `@`, it is 1–80 characters, begins with a letter or number, and contains only letters, numbers, dots, underscores, or hyphens. The `rs_` prefix is reserved.

The result contains the canonical conversation ID and `authority: "observe"`. Repeating the same exact native key returns that same logical ID with `created: false`. Registration creates no runtime binding, control grant, process claim, or provider side effect. An unknown station or alias collision fails visibly instead of guessing or retargeting another identity.

## Authorize local management explicitly

Management is a separate compare-and-set operation. Supply the full canonical conversation ID, the same exact native key, the current binding generation, a bounded operator reference, and the explicit `--confirm` flag:

```sh
bun bin/cli.ts agent authorize \
  --canonical-conversation-id rs_00000000000000000000000001 \
  --station-id st_00000000000000000000000001 \
  --provider codex \
  --profile-key default \
  --native-session-id 018f1f04-95d1-7b31-b90f-fdfb913ad650 \
  --expected-generation 0 \
  --operator-reference terminal:operator-approval-1 \
  --confirm
```

The operator reference is required, trimmed, and limited to 256 characters. Missing confirmation, a stale generation, a noncanonical logical ID, or a native-key mismatch leaves both the binding and audit unchanged.

Optional `--rex-server`, `--rex-instance-id`, `--rex-session-id`, `--rex-block-id`, and `--process-pid` values retain current operator-corroborated association fields. Omitted values preserve the latest persisted association when one exists; no PID or Rex location is invented. These values are routing evidence only. They are not independently verified by authorization and do not establish current process liveness.

## Evidence and retry behavior

A successful authorization creates a generation-fenced `manage` binding and an append-only audit row atomically on the identity store's existing SQLite connection. The returned evidence states the limits directly:

- `nativeIdentityEvidence: "operator-attestation"`
- `rexAssociationVerified: false`
- `processLivenessVerified: false`
- `currentAssociationProvesLiveness: false`

The audit row must match the exact manage binding's canonical ID, generation, station, provider, profile, native session, and binding timestamp. Database triggers reject mismatched inserts, updates, and deletes. An identical immediate CAS replay returns the existing binding and evidence. Authorizing again after `runtime.agent.stop` ended the current generation starts the next generation; the Rex block and process of the ended generation are not carried over, so supply the new association when there is one. A different attestation for an already-audited generation conflicts; history is never rewritten.

The `station.ensure`, `agent.register`, and `agent.authorize` trails are intentionally excluded from the MCP allowlist. A real MCP `tools/call` cannot execute these commands. Future read surfaces may expose bounded evidence separately, but discovery or observation will not upgrade authority automatically.
