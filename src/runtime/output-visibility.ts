import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import * as Trails from '@ontrails/core';
import { z } from 'zod';

import { internalError } from '../store/identity/errors.js';
import type { IdentityStore } from '../store/identity/store.js';
import type { RexCapabilities } from './rex-capabilities.js';
import { createRexInvoker } from './rex-client.js';

export const DEFAULT_TRANSCRIPT_MAX_BYTES = 16 * 1024;
export const HARD_TRANSCRIPT_MAX_BYTES = 64 * 1024;
export const DEFAULT_SCREEN_MAX_BYTES = 16 * 1024;
export const HARD_SCREEN_MAX_BYTES = 64 * 1024;

export type BoundedAssistantTurn = Readonly<{
  bytesRead: number;
  source: 'transcript';
  text: string | null;
  truncated: boolean;
  turnId: string | null;
}>;

export type BoundedTerminalScreen = Readonly<{
  blockId: string;
  liveScreenOnly: boolean;
  sessionId: string;
  source: 'screen';
  text: string;
  truncated: boolean;
}>;

export type TieredOutputResult =
  | Readonly<{
      messageId: string | null;
      source: 'reply';
      text: string | null;
    }>
  | BoundedAssistantTurn
  | BoundedTerminalScreen;

const extractTextFromContent = (content: unknown): string | null => {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (
        typeof part === 'object' &&
        part !== null &&
        'text' in part &&
        typeof part.text === 'string' &&
        part.text.trim().length > 0
      ) {
        parts.push(part.text.trim());
      }
    }
    return parts.length > 0 ? parts.join('\n') : null;
  }
  return null;
};

const extractTurnId = (obj: Record<string, unknown>): string | null => {
  if (typeof obj.turn_id === 'string') {
    return obj.turn_id;
  }
  if (typeof obj.uuid === 'string') {
    return obj.uuid;
  }
  if (typeof obj.id === 'string') {
    return obj.id;
  }
  return null;
};

const extractPayloadAssistantText = (payload: unknown): string | null => {
  if (
    typeof payload !== 'object' ||
    payload === null ||
    Array.isArray(payload)
  ) {
    return null;
  }
  const obj = payload as Record<string, unknown>;
  const isAssistant =
    obj.role === 'assistant' ||
    obj.type === 'agent_message' ||
    obj.type === 'assistant_message';
  if (!isAssistant) {
    return null;
  }
  return (
    extractTextFromContent(obj.content) ??
    extractTextFromContent(obj.message) ??
    extractTextFromContent(obj.text)
  );
};

const extractAssistantTurnFromRecord = (
  record: unknown
): { text: string; turnId: string | null } | null => {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    return null;
  }
  const obj = record as Record<string, unknown>;
  const turnId = extractTurnId(obj);

  // Format 1: { role: 'assistant', content: '...' | [{ type: 'text', text: '...' }] }
  if (obj.role === 'assistant') {
    const text = extractTextFromContent(obj.content);
    if (text !== null) {
      return { text, turnId };
    }
  }

  // Format 2: Claude Code JSONL { type: 'assistant', message: { role: 'assistant', content: [...] } }
  if (
    obj.type === 'assistant' &&
    typeof obj.message === 'object' &&
    obj.message !== null
  ) {
    const message = obj.message as Record<string, unknown>;
    const text = extractTextFromContent(message.content);
    if (text !== null) {
      return { text, turnId };
    }
  }

  // Format 3: Codex rollout JSONL { type: 'response_item', payload: { role: 'assistant', content: [...] } }
  const payloadText = extractPayloadAssistantText(obj.payload);
  if (payloadText !== null) {
    return { text: payloadText, turnId };
  }

  // Format 4: Hook-style { last_assistant_message: '...' }
  if (typeof obj.last_assistant_message === 'string') {
    const trimmed = obj.last_assistant_message.trim();
    if (trimmed.length > 0) {
      return { text: trimmed, turnId };
    }
  }

  return null;
};

const clampUtf8 = (
  text: string,
  maxBytes: number
): { text: string; truncated: boolean } => {
  const encoded = new TextEncoder().encode(text);
  if (encoded.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  const sliced = new TextDecoder().decode(encoded.slice(0, maxBytes));
  return { text: sliced, truncated: true };
};

/**
 * Opt-in bounded read of the last assistant turn from a local provider
 * transcript JSONL file. Never follows symlinks and caps both disk reads and
 * returned text bytes.
 */
export const readBoundedLastAssistantTurn = (
  transcriptPath: string,
  options: Readonly<{ maxBytes?: number }> = {}
): Trails.Result<BoundedAssistantTurn, Trails.TrailsError> => {
  if (!isAbsolute(transcriptPath) || transcriptPath.includes('\0')) {
    return Trails.Result.err(
      new Trails.ValidationError(
        'transcriptPath must be a clean absolute file path'
      )
    );
  }
  const maxBytes = Math.min(
    HARD_TRANSCRIPT_MAX_BYTES,
    Math.max(256, options.maxBytes ?? DEFAULT_TRANSCRIPT_MAX_BYTES)
  );
  // Read up to 4x maxBytes from the tail so JSON wrapper overhead still yields
  // the last assistant turn without ever reading an entire huge transcript.
  const tailWindowBytes = Math.min(256 * 1024, maxBytes * 4);
  let fd: number | undefined;
  try {
    fd = openSync(
      transcriptPath,
      // oxlint-disable-next-line no-bitwise -- POSIX open flags require bitwise OR.
      constants.O_RDONLY | constants.O_NOFOLLOW
    );
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return Trails.Result.err(
        new Trails.ValidationError(
          'transcriptPath must reference a regular file'
        )
      );
    }
    const readSize = Math.min(stat.size, tailWindowBytes);
    const startOffset = Math.max(0, stat.size - readSize);
    const buffer = Buffer.alloc(readSize);
    const bytesRead =
      readSize === 0 ? 0 : readSync(fd, buffer, 0, readSize, startOffset);
    const rawTail = buffer.subarray(0, bytesRead).toString('utf-8');
    const lines = rawTail.split('\n');
    // If we started mid-file, the first line may be a partial JSON fragment.
    const startIndex = startOffset > 0 ? 1 : 0;
    let lastTurn: { text: string; turnId: string | null } | null = null;
    for (let index = lines.length - 1; index >= startIndex; index -= 1) {
      const line = lines[index]?.trim();
      if (!line) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(line);
        const extracted = extractAssistantTurnFromRecord(parsed);
        if (extracted !== null) {
          lastTurn = extracted;
          break;
        }
      } catch {
        // Ignore malformed or partial trailing lines.
      }
    }
    if (lastTurn === null) {
      return Trails.Result.ok({
        bytesRead,
        source: 'transcript',
        text: null,
        truncated: startOffset > 0,
        turnId: null,
      });
    }
    const bounded = clampUtf8(lastTurn.text, maxBytes);
    return Trails.Result.ok({
      bytesRead,
      source: 'transcript',
      text: bounded.text,
      truncated: bounded.truncated,
      turnId: lastTurn.turnId,
    });
  } catch (error) {
    return Trails.Result.err(
      internalError(
        'Could not read bounded assistant turn from transcript',
        error
      )
    );
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
  }
};

export const readLatestActorReply = (
  identity: IdentityStore,
  conversationId: string
): Trails.Result<
  Readonly<{ messageId: string | null; source: 'reply'; text: string | null }>,
  Trails.TrailsError
> => {
  try {
    const database = identity.databaseConnection();
    const table = database
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'inbox_messages'"
      )
      .get();
    if (table === null) {
      return Trails.Result.ok({
        messageId: null,
        source: 'reply',
        text: null,
      });
    }
    const row = database
      .query<{ body: string; id: string }, [string]>(
        `SELECT id, body FROM inbox_messages
         WHERE sender_actor_id = ? AND recipient_actor_id <> sender_actor_id
         ORDER BY (reply_to_message_id IS NOT NULL) DESC, created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(conversationId);
    return Trails.Result.ok({
      messageId: row?.id ?? null,
      source: 'reply',
      text: row?.body ?? null,
    });
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not read latest actor reply', error)
    );
  }
};

const screenInspectScript = `
  local args = rex.args
  local status, status_err = rex.call("server.status")
  if status_err then error(tostring(status_err)) end
  if args.instance_id and status.instance_id ~= args.instance_id then
    return { error = "instance_mismatch" }
  end
  local resolved, resolve_err = rex.call("target.resolve", {
    kinds = { "session" },
    queries = { args.block_id },
  })
  local entry = (not resolve_err) and resolved and resolved.results and resolved.results[1]
  if not entry or entry.status ~= "resolved" or not entry.target or not entry.target.session_id then
    return { error = "block_not_found" }
  end
  local sid = entry.target.session_id
  if args.authorized_session_id and sid ~= args.authorized_session_id and not args.managed_block then
    return { error = "block_outside_workspace" }
  end
  rex.call("session.attach", { session_id = sid })
  local format_args = {
    format = "text",
    max_bytes = args.max_bytes,
    trim = true,
  }
  if args.use_live_screen then
    format_args.region = "screen"
  end
  local formatted, fmt_err = rex.call("com.superlogical.terminal.format", {
    args = format_args,
    block_id = args.block_id,
    session_id = sid,
  })
  if fmt_err then error(tostring(fmt_err)) end
  return {
    block_id = args.block_id,
    data = formatted.content or formatted.data or formatted.text or "",
    live_screen_only = args.use_live_screen == true,
    session_id = sid,
    truncated = (formatted.eof == false) or (formatted.id ~= nil) or (formatted.truncated == true),
  }
`;

const screenErrorSchema = z.object({ error: z.string() });
const screenOkSchema = z.object({
  block_id: z.string().startsWith('block:'),
  data: z.string(),
  live_screen_only: z.boolean(),
  session_id: z.string().startsWith('session:'),
  truncated: z.boolean(),
});

/**
 * Explicit debug screen inspection via `com.superlogical.terminal.format`.
 * Uses live-screen region args only when advertised by `help.all` capabilities.
 */
export const inspectTerminalScreen = (
  server: string,
  blockId: string,
  options: Readonly<{
    authorizedBlockIds?: ReadonlySet<string>;
    authorizedSessionId?: string;
    capabilities?: RexCapabilities;
    expectedInstanceId?: string;
    invoke?: (args: string[]) => unknown;
    maxBytes?: number;
  }> = {}
): Trails.Result<BoundedTerminalScreen, Trails.TrailsError> => {
  const maxBytes = Math.min(
    HARD_SCREEN_MAX_BYTES,
    Math.max(256, options.maxBytes ?? DEFAULT_SCREEN_MAX_BYTES)
  );
  const useLiveScreen =
    options.capabilities?.features.terminalFormatLiveScreen === true &&
    options.capabilities.hasBlockMethodArg(
      'com.superlogical.terminal',
      'format',
      'region'
    );
  try {
    const invoke = options.invoke ?? createRexInvoker(server);
    const raw = invoke([
      'do',
      '-e',
      screenInspectScript,
      '--args',
      JSON.stringify({
        authorized_session_id: options.authorizedSessionId ?? null,
        block_id: blockId,
        instance_id: options.expectedInstanceId ?? null,
        managed_block: options.authorizedBlockIds?.has(blockId) ?? false,
        max_bytes: maxBytes,
        use_live_screen: useLiveScreen,
      }),
      '--json',
    ]);
    const err = screenErrorSchema.safeParse(raw);
    if (err.success) {
      if (err.data.error === 'block_not_found') {
        return Trails.Result.err(
          new Trails.NotFoundError(`Rex block ${blockId} was not found`)
        );
      }
      return Trails.Result.err(
        new Trails.ConflictError(
          `Cannot inspect terminal screen for ${blockId} (${err.data.error})`
        )
      );
    }
    const parsed = screenOkSchema.parse(raw);
    const bounded = clampUtf8(parsed.data, maxBytes);
    return Trails.Result.ok({
      blockId: parsed.block_id,
      liveScreenOnly: parsed.live_screen_only,
      sessionId: parsed.session_id,
      source: 'screen',
      text: bounded.text,
      truncated: parsed.truncated || bounded.truncated,
    });
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not inspect terminal screen via Rex', error)
    );
  }
};
