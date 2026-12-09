#!/usr/bin/env bun

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  appendHookRecord,
  readBoundedHookInput,
  sanitizeHookPayload,
} from '../src/hooks/capture.js';
import type { HookSource } from '../src/hooks/capture.js';
import { emitHookOscForCapture } from '../src/hooks/osc-emit.js';
import { evaluateUserPromptTombstone } from '../src/runtime/agent-stop.js';
import { resolveIdentityStorePath } from '../src/services/identity.js';
import { openIdentityStore } from '../src/store/identity/store.js';

const getSource = (): HookSource | null => {
  const sourceIndex = process.argv.indexOf('--source');
  const source = process.argv[sourceIndex + 1];
  return source === 'claude' || source === 'codex' ? source : null;
};

const getStateDirectory = (): string => {
  const configured = process.env.DISPATCH_HOOK_STATE_DIR;
  if (configured) {
    return configured;
  }
  const stateRoot =
    process.env.XDG_STATE_HOME ?? join(homedir(), '.local/state');
  return join(stateRoot, 'dispatch-next/hooks');
};

const enforceUserPromptTombstone = (
  source: HookSource,
  hookEventName: unknown,
  sessionId: unknown
): void => {
  if (hookEventName !== 'UserPromptSubmit' || typeof sessionId !== 'string') {
    return;
  }
  try {
    const dbPath = resolveIdentityStorePath(process.env);
    if (!existsSync(dbPath)) {
      return;
    }
    const opened = openIdentityStore(dbPath);
    if (opened.isErr()) {
      return;
    }
    try {
      const verdict = evaluateUserPromptTombstone(opened.value, {
        hookEventName,
        nativeSessionId: sessionId,
        provider: source,
        rexBlockId: process.env.REX_BLOCK,
      });
      if (!verdict.allowed) {
        process.stdout.write(`${JSON.stringify(verdict.hookOutput)}\n`);
      }
    } finally {
      opened.value.close();
    }
  } catch {
    // Tombstone check remains fail-open when the local DB is unavailable.
  }
};

const main = async (): Promise<void> => {
  const source = getSource();
  if (source === null) {
    return;
  }

  const input = await readBoundedHookInput(Bun.stdin.stream());
  if (input === null) {
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(input);
  } catch {
    return;
  }

  const metadata = sanitizeHookPayload(payload, source);
  if (metadata === null) {
    return;
  }
  appendHookRecord(getStateDirectory(), {
    captured_at: new Date().toISOString(),
    schema_version: 1,
    ...metadata,
  });
  emitHookOscForCapture(metadata);
  enforceUserPromptTombstone(
    source,
    metadata.hook_event_name,
    metadata.session_id
  );
};

await main().catch(() => null);
