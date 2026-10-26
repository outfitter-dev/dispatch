import {
  chmodSync,
  closeSync,
  constants,
  mkdirSync,
  openSync,
  writeSync,
} from 'node:fs';

export const MAX_HOOK_INPUT_BYTES = 256 * 1024;
export const HOOK_INPUT_TIMEOUT_MS = 750;

const metadataFields = [
  'session_id',
  'turn_id',
  'hook_event_name',
  'cwd',
  'transcript_path',
  'prompt_id',
  'tool_use_id',
  'tool_name',
  'agent_id',
  'agent_type',
  'reason',
  'permission_mode',
  'notification_type',
] as const;

export type HookSource = 'claude' | 'codex';
export type HookMetadata = Readonly<Record<string, boolean | string>>;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const sanitizeHookPayload = (
  payload: unknown,
  source: HookSource
): HookMetadata | null => {
  if (!isObject(payload)) {
    return null;
  }

  const metadata: Record<string, boolean | string> = { source };
  if (typeof payload.source === 'string') {
    metadata.native_source = payload.source;
  }
  for (const field of metadataFields) {
    const value = payload[field];
    if (typeof value === 'string') {
      metadata[field] = value;
    }
  }
  if (typeof payload.stop_hook_active === 'boolean') {
    metadata.stop_hook_active = payload.stop_hook_active;
  }
  return metadata;
};

export const appendHookRecord = (
  stateDirectory: string,
  record: Readonly<Record<string, unknown>>,
  now = new Date()
): boolean => {
  let fileDescriptor: number | undefined;
  try {
    mkdirSync(stateDirectory, { mode: 0o700, recursive: true });
    chmodSync(stateDirectory, 0o700);
    const day = now.toISOString().slice(0, 10);
    const path = `${stateDirectory}/${day}.jsonl`;
    fileDescriptor = openSync(
      path,
      // oxlint-disable-next-line no-bitwise -- Node combines open flags this way.
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
      0o600
    );
    chmodSync(path, 0o600);
    writeSync(fileDescriptor, `${JSON.stringify(record)}\n`);
    return true;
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
