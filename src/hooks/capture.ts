import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  writeSync,
} from 'node:fs';

import { sanitizeLegendHookPayload } from './legend.js';
import type { HookMetadata, HookProvider } from './legend.js';

export const MAX_HOOK_INPUT_BYTES = 256 * 1024;
export const HOOK_INPUT_TIMEOUT_MS = 750;

export type HookSource = HookProvider;
export type { HookMetadata };

export const sanitizeHookPayload = (
  payload: unknown,
  source: HookSource
): HookMetadata | null => sanitizeLegendHookPayload(payload, source);

type HookRecordWriter = (fileDescriptor: number, value: Uint8Array) => number;

export const appendHookRecord = (
  stateDirectory: string,
  record: Readonly<Record<string, unknown>>,
  now = new Date(),
  writer: HookRecordWriter = writeSync
): boolean => {
  let fileDescriptor: number | undefined;
  try {
    mkdirSync(stateDirectory, { mode: 0o700, recursive: true });
    const state = lstatSync(stateDirectory);
    if (!state.isDirectory() || state.isSymbolicLink()) {
      return false;
    }
    chmodSync(stateDirectory, 0o700);
    const day = now.toISOString().slice(0, 10);
    const path = `${stateDirectory}/${day}.jsonl`;
    fileDescriptor = openSync(
      path,
      // oxlint-disable-next-line no-bitwise -- Node combines open flags this way.
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_APPEND |
        constants.O_NOFOLLOW,
      0o600
    );
    const file = fstatSync(fileDescriptor);
    if (!file.isFile()) {
      return false;
    }
    fchmodSync(fileDescriptor, 0o600);
    const framedRecord = new TextEncoder().encode(
      `\n${JSON.stringify(record)}\n`
    );
    return writer(fileDescriptor, framedRecord) === framedRecord.byteLength;
  } catch {
    return false;
  } finally {
    if (fileDescriptor !== undefined) {
      try {
        closeSync(fileDescriptor);
      } catch {
        // Hook capture is deliberately fail-open.
      }
    }
  }
};

export const readBoundedHookInput = async (
  stream: ReadableStream<Uint8Array>,
  timeoutMs = HOOK_INPUT_TIMEOUT_MS
): Promise<string | null> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  let timeout: ReturnType<typeof setTimeout> | undefined;

  const read = async (): Promise<string | null> => {
    while (true) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      byteLength += result.value.byteLength;
      if (byteLength > MAX_HOOK_INPUT_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(result.value);
    }

    const input = new Uint8Array(byteLength);
    let offset = 0;
    for (const chunk of chunks) {
      input.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(input);
  };

  // oxlint-disable-next-line promise/avoid-new -- This timer must be cleared after fast reads.
  const timedOut = new Promise<null>((resolve) => {
    timeout = setTimeout(() => resolve(null), timeoutMs);
  });

  try {
    const result = await Promise.race([read(), timedOut]);
    if (result === null) {
      await reader.cancel().catch(() => null);
    }
    return result;
  } catch {
    return null;
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
    reader.releaseLock();
  }
};
