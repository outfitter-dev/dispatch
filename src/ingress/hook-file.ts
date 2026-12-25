import { createHash } from 'node:crypto';
import { closeSync } from 'node:fs';
import { resolve } from 'node:path';

import * as Trails from '@ontrails/core';

import type { Provider } from '../store/identity/types.js';
import type { ObservationStore } from '../store/observations/store.js';
import type {
  ObservationGapReason,
  ObservationSource,
  ObservationSourceGeneration,
} from '../store/observations/types.js';
import type { OpenHookFile } from './hook-file-io.js';
import {
  checkpointPrefix,
  fingerprint,
  openPrivateHookFile,
  readExactly,
  transitionReason,
} from './hook-file-io.js';
import { ingestHookLines } from './hook-lines.js';

export const MAX_HOOK_IMPORT_BYTES = 8 * 1024 * 1024;
/** Maximum complete record eligible for observation ingestion. */
export const MAX_HOOK_RECORD_BYTES = 256 * 1024;

/**
 * Canonical hook-source identity shared across the worker daemon, Codex cold
 * start and `event.wait` so all share the exact same observation source and cursor
 * without duplicating persisted lifecycle events or parent notifications.
 */
export const canonicalHookSourceKey = (
  provider: Provider,
  filePath: string,
  day: string
): string => {
  const pathHash = createHash('sha256')
    .update(resolve(filePath), 'utf-8')
    .digest('hex')
    .slice(0, 12);
  return `daemon:${provider}:${day}:${pathHash}`;
};

export type HookFileInput = Readonly<{
  key: string;
  path: string;
  profileKey: string;
  provider: Provider;
  hostId: string;
}>;

export type HookFileImportSummary = Readonly<{
  bytesRead: number;
  cursorOffset: number;
  gaps: number;
  generation: number;
  observations: number;
  replayed: number;
  resetReason: ObservationGapReason | null;
  skipped: number;
  sourceId: number;
  trailingBytes: number;
}>;

const prepareGeneration = (
  store: ObservationStore,
  source: ObservationSource,
  current: ObservationSourceGeneration | null,
  file: OpenHookFile
): Trails.Result<
  {
    generation: ObservationSourceGeneration;
    resetReason: ObservationGapReason | null;
  },
  Trails.TrailsError
> => {
  const resetReason = current === null ? null : transitionReason(file, current);
  if (current !== null && resetReason === null) {
    return Trails.Result.ok({ generation: current, resetReason });
  }
  const started = store.startSourceGeneration({
    device: file.device,
    expectedGeneration: current?.generation ?? 0,
    headFingerprint: fingerprint(file.descriptor, file.length),
    inode: file.inode,
    length: file.length,
    reason: resetReason ?? 'initial',
    sourceId: source.id,
  });
  return started.isErr()
    ? Trails.Result.err(started.error)
    : Trails.Result.ok({ generation: started.value, resetReason });
};

export const importHookFile = (
  store: ObservationStore,
  input: HookFileInput
): Trails.Result<HookFileImportSummary, Trails.TrailsError> => {
  const opened = openPrivateHookFile(input.path);
  if (opened.isErr()) {
    return opened;
  }
  const file = opened.value;
  try {
    const ensured = store.ensureSource(input);
    if (ensured.isErr()) {
      return Trails.Result.err(ensured.error);
    }
    const source = ensured.value;
    const state = store.getSourceState(source.id);
    if (state.isErr()) {
      return Trails.Result.err(state.error);
    }
    const prepared = prepareGeneration(
      store,
      source,
      state.value.generation,
      file
    );
    if (prepared.isErr()) {
      return prepared;
    }
    const { generation, resetReason } = prepared.value;
    const readLength = Math.min(
      MAX_HOOK_IMPORT_BYTES,
      Math.max(0, file.length - generation.cursorOffset)
    );
    const bytes = readExactly(
      file.descriptor,
      generation.cursorOffset,
      readLength
    );
    const previousByte =
      generation.cursorOffset === 0
        ? undefined
        : readExactly(file.descriptor, generation.cursorOffset - 1, 1)[0];
    const ingested = ingestHookLines({
      bytes,
      checkpointPrefix: checkpointPrefix(
        file.descriptor,
        generation.cursorOffset
      ),
      clock: () => new Date().toISOString(),
      discarding: previousByte !== undefined && previousByte !== 10,
      fileLength: file.length,
      generation,
      maxRecordBytes: MAX_HOOK_RECORD_BYTES,
      provider: input.provider,
      source,
      store,
    });
    return ingested.isErr()
      ? Trails.Result.err(ingested.error)
      : Trails.Result.ok({
          bytesRead: bytes.byteLength,
          generation: generation.generation,
          resetReason,
          sourceId: source.id,
          ...ingested.value,
        });
  } catch (error) {
    return Trails.Result.err(
      new Trails.InternalError('Could not import hook capture file', {
        cause: error instanceof Error ? error : new Error(String(error)),
      })
    );
  } finally {
    try {
      closeSync(file.descriptor);
    } catch {
      // A close failure cannot invalidate already committed source receipts.
    }
  }
};
