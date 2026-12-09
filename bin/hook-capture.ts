#!/usr/bin/env bun

import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  appendHookRecord,
  readBoundedHookInput,
  sanitizeHookPayload,
} from '../src/hooks/capture.js';
import type { HookSource } from '../src/hooks/capture.js';
import { emitHookOscForCapture } from '../src/hooks/osc-emit.js';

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
};

await main().catch(() => null);
