import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

import * as Trails from '@ontrails/core';

import type {
  ObservationGapReason,
  ObservationSourceGeneration,
} from '../store/observations/types.js';

const FINGERPRINT_BYTES = 64 * 1024;
export const CHECKPOINT_BYTES = 4 * 1024;

export type OpenHookFile = Readonly<{
  descriptor: number;
  device: string;
  inode: string;
  length: number;
}>;

export const hashBytes = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

export const readExactly = (
  descriptor: number,
  position: number,
  length: number
): Uint8Array => {
  const bytes = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const count = readSync(
      descriptor,
      bytes,
      offset,
      length - offset,
      position + offset
    );
    if (count === 0) {
      break;
    }
    offset += count;
  }
  return bytes.subarray(0, offset);
};

const fileError = (error: unknown): Trails.TrailsError => {
  const code =
    error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? error.code
      : null;
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new Trails.NotFoundError('Hook capture file not found');
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP') {
    return new Trails.PermissionError('Hook capture file is not readable');
  }
  return new Trails.InternalError('Could not open hook capture file', {
    cause: error instanceof Error ? error : new Error(String(error)),
  });
};

export const openPrivateHookFile = (
  path: string
): Trails.Result<OpenHookFile, Trails.TrailsError> => {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      path,
      // oxlint-disable-next-line no-bitwise -- Node combines open flags this way.
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    const file = fstatSync(descriptor, { bigint: true });
    if (!file.isFile()) {
      closeSync(descriptor);
      descriptor = undefined;
      return Trails.Result.err(
        new Trails.ValidationError('Hook capture path must be a regular file')
      );
    }
    // oxlint-disable-next-line no-bitwise -- Permission bits are a bit mask.
    if ((file.mode & 0o077n) !== 0n) {
      closeSync(descriptor);
      descriptor = undefined;
      return Trails.Result.err(
        new Trails.ValidationError('Hook capture file must be private')
      );
    }
    if (file.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      closeSync(descriptor);
      descriptor = undefined;
      return Trails.Result.err(
        new Trails.ValidationError('Hook capture file is too large')
      );
    }
    return Trails.Result.ok({
      descriptor,
      device: String(file.dev),
      inode: String(file.ino),
      length: Number(file.size),
    });
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Preserve the error that prevented a safe open.
      }
    }
    return Trails.Result.err(fileError(error));
  }
};

export const fingerprint = (
  descriptor: number,
  fileLength: number,
  pinnedLength?: number
): string => {
  const length = pinnedLength ?? Math.min(fileLength, FINGERPRINT_BYTES);
  return `${length}:${hashBytes(readExactly(descriptor, 0, length))}`;
};

export const checkpoint = (descriptor: number, byteEnd: number): string => {
  const start = Math.max(0, byteEnd - CHECKPOINT_BYTES);
  return hashBytes(readExactly(descriptor, start, byteEnd - start));
};

export const checkpointPrefix = (
  descriptor: number,
  cursorOffset: number
): Uint8Array => {
  const start = Math.max(0, cursorOffset - CHECKPOINT_BYTES);
  return readExactly(descriptor, start, cursorOffset - start);
};

export const checkpointFromBatch = (
  prefix: Uint8Array,
  batch: Uint8Array,
  batchEnd: number
): string => {
  const totalLength = prefix.byteLength + batchEnd;
  const start = Math.max(0, totalLength - CHECKPOINT_BYTES);
  const digest = createHash('sha256');
  if (start < prefix.byteLength) {
    digest.update(prefix.subarray(start));
    digest.update(batch.subarray(0, batchEnd));
  } else {
    digest.update(batch.subarray(start - prefix.byteLength, batchEnd));
  }
  return digest.digest('hex');
};

const fingerprintLength = (value: string): number | null => {
  const separator = value.indexOf(':');
  const length = Number(value.slice(0, separator));
  return separator > 0 && Number.isSafeInteger(length) && length >= 0
    ? length
    : null;
};

export const transitionReason = (
  file: OpenHookFile,
  generation: ObservationSourceGeneration
): ObservationGapReason | null => {
  if (generation.device !== file.device || generation.inode !== file.inode) {
    return 'source_replaced';
  }
  if (
    file.length < generation.length ||
    file.length < generation.cursorOffset
  ) {
    return 'source_truncated';
  }
  const pinnedLength = fingerprintLength(generation.headFingerprint);
  if (
    pinnedLength === null ||
    pinnedLength > file.length ||
    fingerprint(file.descriptor, file.length, pinnedLength) !==
      generation.headFingerprint
  ) {
    return 'source_mutated';
  }
  if (
    generation.checkpointHash !== null &&
    checkpoint(file.descriptor, generation.cursorOffset) !==
      generation.checkpointHash
  ) {
    return 'source_mutated';
  }
  return null;
};
