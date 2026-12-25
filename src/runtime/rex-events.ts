import { setTimeout } from 'node:timers/promises';

import * as Trails from '@ontrails/core';
import { z } from 'zod';

const rawEnvelopeSchema = z.looseObject({
  payload: z.unknown().optional(),
  type: z.string().min(1),
});

const sessionEventPayloadSchema = z.looseObject({
  event: rawEnvelopeSchema,
  session_id: z.string().startsWith('session:'),
});

const blockIdPayloadSchema = z.looseObject({
  block_id: z.string().startsWith('block:'),
});

const windowIdPayloadSchema = z.looseObject({
  label: z.string().optional(),
  window_id: z.string().startsWith('window:'),
});

const blockCustomEventPayloadSchema = z.looseObject({
  block_id: z.string().startsWith('block:'),
  creator_name: z.string().min(1),
  name: z.string().min(1),
  payload: z.unknown().optional(),
});

const childExitedPayloadSchema = z.looseObject({
  exit_code: z.number().int(),
});

const sessionCreatedPayloadSchema = z.looseObject({
  session: z.looseObject({
    label: z.string(),
    session_id: z.string().startsWith('session:'),
  }),
});

const sessionIdPayloadSchema = z.looseObject({
  session_id: z.string().startsWith('session:'),
});

const clientJoinedPayloadSchema = z.looseObject({
  client: z.looseObject({
    client_id: z.string().startsWith('client:'),
  }),
});

const clientIdPayloadSchema = z.looseObject({
  client_id: z.string().startsWith('client:'),
});

export type RexEvent =
  | Readonly<{
      blockId: string;
      kind: 'block_closed';
      raw: unknown;
      sessionId: string;
    }>
  | Readonly<{
      blockId: string;
      kind: 'block_created';
      raw: unknown;
      sessionId: string;
    }>
  | Readonly<{
      kind: 'window_closed';
      raw: unknown;
      sessionId: string;
      windowId: string;
    }>
  | Readonly<{
      kind: 'window_created';
      label: string | null;
      raw: unknown;
      sessionId: string;
      windowId: string;
    }>
  | Readonly<{
      blockId: string;
      creatorName: string;
      exitCode: number;
      kind: 'child_exited';
      raw: unknown;
      sessionId: string;
    }>
  | Readonly<{
      blockId: string;
      creatorName: string;
      kind: 'program_status_changed';
      payload: unknown;
      raw: unknown;
      sessionId: string;
    }>
  | Readonly<{
      blockId: string;
      creatorName: string;
      kind: 'program_resume_changed';
      payload: unknown;
      raw: unknown;
      sessionId: string;
    }>
  | Readonly<{
      blockId: string;
      creatorName: string;
      kind: 'process_changed';
      payload: unknown;
      raw: unknown;
      sessionId: string;
    }>
  | Readonly<{
      blockId: string;
      creatorName: string;
      kind: 'block_event';
      name: string;
      payload: unknown;
      raw: unknown;
      sessionId: string;
    }>
  | Readonly<{
      kind: 'session_created';
      label: string;
      raw: unknown;
      sessionId: string;
    }>
  | Readonly<{
      kind: 'session_destroyed';
      raw: unknown;
      sessionId: string;
    }>
  | Readonly<{
      clientId: string;
      kind: 'client_joined' | 'client_left';
      raw: unknown;
    }>
  | Readonly<{
      kind: 'unknown';
      raw: unknown;
      sessionId: string | null;
      type: string;
    }>;

const parseBlockEvent = (
  sessionId: string,
  payload: unknown,
  raw: unknown
): RexEvent => {
  const custom = blockCustomEventPayloadSchema.safeParse(payload);
  if (!custom.success) {
    return { kind: 'unknown', raw, sessionId, type: 'block_event' };
  }
  const { block_id: blockId, creator_name: creatorName, name } = custom.data;
  if (name === 'child_exited') {
    const exit = childExitedPayloadSchema.safeParse(custom.data.payload);
    if (exit.success) {
      return {
        blockId,
        creatorName,
        exitCode: exit.data.exit_code,
        kind: 'child_exited',
        raw,
        sessionId,
      };
    }
  }
  if (name === 'program_status_changed' || name === 'program_status') {
    return {
      blockId,
      creatorName,
      kind: 'program_status_changed',
      payload: custom.data.payload ?? null,
      raw,
      sessionId,
    };
  }
  if (name === 'program_resume_changed') {
    return {
      blockId,
      creatorName,
      kind: 'program_resume_changed',
      payload: custom.data.payload ?? null,
      raw,
      sessionId,
    };
  }
  if (name === 'process_changed') {
    return {
      blockId,
      creatorName,
      kind: 'process_changed',
      payload: custom.data.payload ?? null,
      raw,
      sessionId,
    };
  }
  return {
    blockId,
    creatorName,
    kind: 'block_event',
    name,
    payload: custom.data.payload ?? null,
    raw,
    sessionId,
  };
};

const parseSessionEvent = (
  sessionId: string,
  event: z.infer<typeof rawEnvelopeSchema>,
  raw: unknown
): RexEvent => {
  if (event.type === 'block_closed') {
    const parsed = blockIdPayloadSchema.safeParse(event.payload);
    if (parsed.success) {
      return {
        blockId: parsed.data.block_id,
        kind: 'block_closed',
        raw,
        sessionId,
      };
    }
  }
  if (event.type === 'block_created') {
    const parsed = blockIdPayloadSchema.safeParse(event.payload);
    if (parsed.success) {
      return {
        blockId: parsed.data.block_id,
        kind: 'block_created',
        raw,
        sessionId,
      };
    }
  }
  if (event.type === 'window_closed') {
    const parsed = windowIdPayloadSchema.safeParse(event.payload);
    if (parsed.success) {
      return {
        kind: 'window_closed',
        raw,
        sessionId,
        windowId: parsed.data.window_id,
      };
    }
  }
  if (event.type === 'window_created') {
    const parsed = windowIdPayloadSchema.safeParse(event.payload);
    if (parsed.success) {
      return {
        kind: 'window_created',
        label: parsed.data.label ?? null,
        raw,
        sessionId,
        windowId: parsed.data.window_id,
      };
    }
  }
  if (event.type === 'block_event') {
    return parseBlockEvent(sessionId, event.payload, raw);
  }
  return { kind: 'unknown', raw, sessionId, type: event.type };
};

export const parseRexEventObject = (raw: unknown): RexEvent | null => {
  const envelope = rawEnvelopeSchema.safeParse(raw);
  if (!envelope.success) {
    return null;
  }
  const { payload, type } = envelope.data;
  if (type === 'session_event') {
    const sessionEvent = sessionEventPayloadSchema.safeParse(payload);
    if (sessionEvent.success) {
      return parseSessionEvent(
        sessionEvent.data.session_id,
        sessionEvent.data.event,
        raw
      );
    }
  }
  if (type === 'session_created') {
    const created = sessionCreatedPayloadSchema.safeParse(payload);
    if (created.success) {
      return {
        kind: 'session_created',
        label: created.data.session.label,
        raw,
        sessionId: created.data.session.session_id,
      };
    }
  }
  if (type === 'session_destroyed' || type === 'session_closed') {
    const closed = sessionIdPayloadSchema.safeParse(payload);
    if (closed.success) {
      return {
        kind: 'session_destroyed',
        raw,
        sessionId: closed.data.session_id,
      };
    }
  }
  if (type === 'client_joined') {
    const joined = clientJoinedPayloadSchema.safeParse(payload);
    if (joined.success) {
      return {
        clientId: joined.data.client.client_id,
        kind: 'client_joined',
        raw,
      };
    }
  }
  if (type === 'client_left') {
    const left = clientIdPayloadSchema.safeParse(payload);
    if (left.success) {
      return {
        clientId: left.data.client_id,
        kind: 'client_left',
        raw,
      };
    }
  }
  return { kind: 'unknown', raw, sessionId: null, type };
};

export const parseRexEventLine = (line: string): RexEvent | null => {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    return parseRexEventObject(JSON.parse(trimmed));
  } catch {
    return null;
  }
};

export type RexEventProcess = Readonly<{
  exited: Promise<number>;
  kill: () => void;
  stdout: ReadableStream<Uint8Array>;
}>;

export type RexEventStreamState = Readonly<{
  attempt: number;
  state: 'connected' | 'reconnecting' | 'stopped';
}>;

export type RexEventStreamOptions = Readonly<{
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** Runs each time the event process starts, before its events are read. */
  onConnected?: () => void | Promise<void>;
  onError?: (error: unknown) => void;
  onEvent: (event: RexEvent) => void | Promise<void>;
  /**
   * Runs once for each event process, when its first line arrives and before
   * that line is handled. Rex gives no other sign that it is sending events to
   * this process: anything that happened between `onConnected` and this call
   * may have produced no event.
   */
  onFirstLine?: () => void | Promise<void>;
  onStateChange?: (state: RexEventStreamState) => void;
  server: string;
  session?: string;
  signal?: AbortSignal;
  spawn?: (command: readonly string[]) => RexEventProcess;
}>;

export type RexEventStreamHandle = Readonly<{
  close: () => Promise<void>;
  done: Promise<void>;
}>;

const defaultSpawn = (command: readonly string[]): RexEventProcess => {
  const child = Bun.spawn([...command], {
    stderr: 'ignore',
    stdin: 'ignore',
    stdout: 'pipe',
  });
  return {
    exited: child.exited,
    kill: () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Process already exited.
      }
    },
    stdout: child.stdout,
  };
};

const consumeLines = async (
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onLine: (line: string) => Promise<void>
): Promise<boolean> => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let receivedData = false;
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value.byteLength > 0) {
        receivedData = true;
      }
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        await onLine(line);
        newlineIndex = buffer.indexOf('\n');
      }
    }
    const tail = buffer + decoder.decode();
    if (tail.trim().length > 0 && !signal.aborted) {
      await onLine(tail);
    }
    return receivedData;
  } finally {
    reader.releaseLock();
  }
};

export const createRexEventStream = (
  options: RexEventStreamOptions
): RexEventStreamHandle => {
  const executable = options.spawn ? 'rex' : Bun.which('rex');
  if (executable === null) {
    throw new Trails.NotFoundError('Rex executable is unavailable on PATH');
  }
  const spawn = options.spawn ?? defaultSpawn;
  const baseBackoffMs = Math.max(10, options.baseBackoffMs ?? 200);
  const maxBackoffMs = Math.max(baseBackoffMs, options.maxBackoffMs ?? 5000);
  const controller = new AbortController();
  const onExternalAbort = () => {
    controller.abort();
  };
  if (options.signal?.aborted) {
    controller.abort();
  } else {
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  }

  let activeProcess: RexEventProcess | null = null;
  const killActive = () => {
    activeProcess?.kill();
    activeProcess = null;
  };
  controller.signal.addEventListener('abort', killActive, { once: true });

  const command: string[] = [
    executable,
    '-S',
    options.server,
    '--autostart=false',
    'events',
    ...(options.session ? ['--session', options.session] : ['--all']),
    '--json',
  ];

  const announce = async (
    notify: (() => void | Promise<void>) | undefined
  ): Promise<void> => {
    try {
      await notify?.();
    } catch (callbackError) {
      // Isolate callback failures so the stream is still read.
      options.onError?.(callbackError);
    }
  };

  const run = async (): Promise<void> => {
    let attempt = 0;
    try {
      while (!controller.signal.aborted) {
        attempt += 1;
        options.onStateChange?.({ attempt, state: 'connected' });
        let child: RexEventProcess;
        try {
          child = spawn(command);
        } catch {
          if (controller.signal.aborted) {
            break;
          }
          options.onStateChange?.({ attempt, state: 'reconnecting' });
          const delay = Math.min(
            maxBackoffMs,
            baseBackoffMs * 2 ** Math.min(attempt - 1, 6)
          );
          try {
            await setTimeout(delay, undefined, { signal: controller.signal });
          } catch {
            break;
          }
          continue;
        }
        activeProcess = child;
        let receivedAnyLine = false;
        let streamFailed = false;
        try {
          await announce(options.onConnected);
          let sawLine = false;
          receivedAnyLine = await consumeLines(
            child.stdout,
            controller.signal,
            async (line) => {
              if (!sawLine && line.trim().length > 0) {
                sawLine = true;
                await announce(options.onFirstLine);
              }
              const event = parseRexEventLine(line);
              if (event !== null) {
                try {
                  await options.onEvent(event);
                } catch (callbackError) {
                  // Isolate transient callback failures so consumption never stalls.
                  options.onError?.(callbackError);
                }
              }
            }
          );
        } catch (streamError) {
          streamFailed = true;
          options.onError?.(streamError);
        } finally {
          if (controller.signal.aborted || streamFailed) {
            child.kill();
          }
          await child.exited.catch(() => -1);
          if (activeProcess === child) {
            activeProcess = null;
          }
        }
        if (controller.signal.aborted) {
          break;
        }
        if (receivedAnyLine) {
          attempt = 0;
        }
        options.onStateChange?.({
          attempt: attempt + 1,
          state: 'reconnecting',
        });
        const delay = Math.min(
          maxBackoffMs,
          baseBackoffMs * 2 ** Math.min(attempt, 6)
        );
        try {
          await setTimeout(delay, undefined, { signal: controller.signal });
        } catch {
          break;
        }
      }
    } finally {
      killActive();
      options.signal?.removeEventListener('abort', onExternalAbort);
      options.onStateChange?.({ attempt, state: 'stopped' });
    }
  };

  const done = run();
  return {
    close: async () => {
      controller.abort();
      await done;
    },
    done,
  };
};
