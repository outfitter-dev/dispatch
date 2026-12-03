import * as Trails from '@ontrails/core';

import type { Provider } from '../store/identity/types.js';
import type { ObservationStore } from '../store/observations/store.js';
import type {
  ObservationSource,
  ObservationSourceGeneration,
  ObservationTransaction,
} from '../store/observations/types.js';
import { checkpointFromBatch, hashBytes } from './hook-file-io.js';
import { parseHookRecord } from './hook-record.js';

export type HookLineImportSummary = Readonly<{
  cursorOffset: number;
  gaps: number;
  observations: number;
  replayed: number;
  skipped: number;
  trailingBytes: number;
}>;

type HookLineImportInput = Readonly<{
  bytes: Uint8Array;
  checkpointPrefix: Uint8Array;
  clock: () => string;
  discarding: boolean;
  fileLength: number;
  generation: ObservationSourceGeneration;
  maxRecordBytes: number;
  provider: Provider;
  source: ObservationSource;
  store: ObservationStore;
}>;

const isBlank = (bytes: Uint8Array): boolean => {
  for (const byte of bytes) {
    if (byte !== 9 && byte !== 13 && byte !== 32) {
      return false;
    }
  }
  return true;
};

const sourcePosition = (
  input: HookLineImportInput,
  batchStart: number,
  batchEnd: number
) => ({
  byteEnd: input.generation.cursorOffset + batchEnd,
  byteStart: input.generation.cursorOffset + batchStart,
  checkpointHash: checkpointFromBatch(
    input.checkpointPrefix,
    input.bytes,
    batchEnd
  ),
  generation: input.generation.generation,
  length: input.fileLength,
  recordHash: hashBytes(input.bytes.subarray(batchStart, batchEnd)),
  sourceId: input.source.id,
});

const discardContinuation = (
  input: HookLineImportInput
): Trails.Result<
  { batchEnd: number; replayed: boolean },
  Trails.TrailsError
> => {
  if (!input.discarding || input.bytes.byteLength === 0) {
    return Trails.Result.ok({ batchEnd: 0, replayed: false });
  }
  const newline = input.bytes.indexOf(10);
  const batchEnd = newline === -1 ? input.bytes.byteLength : newline + 1;
  const discarded = input.store.ingestSourceRecord(
    sourcePosition(input, 0, batchEnd),
    () => Trails.Result.ok(null)
  );
  return discarded.isErr()
    ? Trails.Result.err(discarded.error)
    : Trails.Result.ok({ batchEnd, replayed: discarded.value.replayed });
};

const ingestOversizedTail = (
  input: HookLineImportInput,
  lineStart: number
): Trails.Result<{ replayed: boolean } | null, Trails.TrailsError> => {
  if (
    input.discarding ||
    input.bytes.byteLength - lineStart <= input.maxRecordBytes
  ) {
    return Trails.Result.ok(null);
  }
  const oversized = input.store.ingestSourceRecord(
    sourcePosition(input, lineStart, input.bytes.byteLength),
    (transaction: ObservationTransaction) =>
      transaction.recordGap({
        capturedAt: input.clock(),
        reason: 'malformed_record',
        sourceId: input.source.id,
      })
  );
  return oversized.isErr()
    ? Trails.Result.err(oversized.error)
    : Trails.Result.ok({ replayed: oversized.value.replayed });
};

export const ingestHookLines = (
  input: HookLineImportInput
): Trails.Result<HookLineImportSummary, Trails.TrailsError> => {
  const cursor = input.generation.cursorOffset;
  let lineStart = 0;
  let committedOffset = cursor;
  let gaps = 0;
  let observations = 0;
  let replayed = 0;
  let skipped = 0;

  const discarded = discardContinuation(input);
  if (discarded.isErr()) {
    return discarded;
  }
  committedOffset += discarded.value.batchEnd;
  replayed += discarded.value.replayed ? 1 : 0;
  lineStart = discarded.value.batchEnd;

  for (let index = lineStart; index < input.bytes.byteLength; index += 1) {
    if (input.bytes[index] !== 10) {
      continue;
    }
    const byteEnd = cursor + index + 1;
    const line = input.bytes.subarray(lineStart, index);
    const blank = isBlank(line);
    // Complete lines are already bounded by the 8 MiB read. Parse them to
    // retain provider scope, then reject oversized envelopes.
    const classified = blank
      ? { envelope: null, provider: null }
      : parseHookRecord(line);
    const parsed =
      line.byteLength > input.maxRecordBytes
        ? { ...classified, envelope: null }
        : classified;
    const fromOtherProvider =
      parsed.provider !== null && parsed.provider !== input.provider;
    const valid = parsed.envelope !== null && !fromOtherProvider;
    const ingested = input.store.ingestSourceRecord(
      sourcePosition(input, lineStart, index + 1),
      (transaction: ObservationTransaction) => {
        if (blank || fromOtherProvider) {
          return Trails.Result.ok(null);
        }
        if (!valid) {
          return transaction.recordGap({
            capturedAt: input.clock(),
            reason: 'malformed_record',
            sourceId: input.source.id,
          });
        }
        return transaction.recordNativeObservation({
          envelope: parsed.envelope,
        });
      }
    );
    if (ingested.isErr()) {
      return Trails.Result.err(ingested.error);
    }
    committedOffset = byteEnd;
    if (ingested.value.replayed) {
      replayed += 1;
    } else if (fromOtherProvider) {
      skipped += 1;
    } else if (!blank && valid) {
      observations += 1;
    } else if (!blank) {
      gaps += 1;
    }
    lineStart = index + 1;
  }

  const oversized = ingestOversizedTail(input, lineStart);
  if (oversized.isErr()) {
    return oversized;
  }
  if (oversized.value !== null) {
    committedOffset = cursor + input.bytes.byteLength;
    if (oversized.value.replayed) {
      replayed += 1;
    } else {
      gaps += 1;
    }
    lineStart = input.bytes.byteLength;
  }

  return Trails.Result.ok({
    cursorOffset: committedOffset,
    gaps,
    observations,
    replayed,
    skipped,
    trailingBytes: input.bytes.byteLength - lineStart,
  });
};
