import * as Trails from '@ontrails/core';
import { z } from 'zod';

const maxCursorLength = 1024;
const encodedCursor = /^[A-Za-z0-9_-]+$/;
const conversationId = /^rs_[0-7][0-9a-hjkmnp-tv-z]{25}$/;

export const cursorRecoveryMessage =
  'Invalid cursor; restart from the first page';

export const boundedCursorSchema = z
  .string()
  .min(1, cursorRecoveryMessage)
  .max(maxCursorLength, cursorRecoveryMessage);

const agentCursorSchema = z
  .object({
    afterCreatedAt: z.string().datetime({ offset: true }),
    afterId: z.string().regex(conversationId),
    includeArchived: z.boolean(),
    scope: z.literal('agent.list'),
    snapshotRowId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    version: z.literal(2),
  })
  .strict();

const eventCursorSchema = z
  .object({
    afterSequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    conversationId: z.string().regex(conversationId),
    scope: z.literal('event.list'),
    throughSequence: z
      .number()
      .int()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER),
    version: z.literal(1),
  })
  .strict();

export type AgentCursor = z.infer<typeof agentCursorSchema>;
export type EventCursor = z.infer<typeof eventCursorSchema>;

const encode = (value: AgentCursor | EventCursor): string =>
  Buffer.from(JSON.stringify(value), 'utf-8').toString('base64url');

const decode = <T>(
  cursor: string,
  schema: z.ZodType<T>
): Trails.Result<T, Trails.ValidationError> => {
  if (
    cursor.length === 0 ||
    cursor.length > maxCursorLength ||
    !encodedCursor.test(cursor)
  ) {
    return Trails.Result.err(new Trails.ValidationError(cursorRecoveryMessage));
  }
  try {
    const bytes = Buffer.from(cursor, 'base64url');
    if (bytes.toString('base64url') !== cursor || bytes.byteLength > 768) {
      return Trails.Result.err(
        new Trails.ValidationError(cursorRecoveryMessage)
      );
    }
    const parsed: unknown = JSON.parse(bytes.toString('utf-8'));
    const validated = schema.safeParse(parsed);
    return validated.success
      ? Trails.Result.ok(validated.data)
      : Trails.Result.err(new Trails.ValidationError(cursorRecoveryMessage));
  } catch {
    return Trails.Result.err(new Trails.ValidationError(cursorRecoveryMessage));
  }
};

export const encodeAgentCursor = (cursor: AgentCursor): string =>
  encode(cursor);
export const decodeAgentCursor = (
  cursor: string
): Trails.Result<AgentCursor, Trails.ValidationError> =>
  decode(cursor, agentCursorSchema);

export const encodeEventCursor = (cursor: EventCursor): string =>
  encode(cursor);
export const decodeEventCursor = (
  cursor: string
): Trails.Result<EventCursor, Trails.ValidationError> =>
  decode(cursor, eventCursorSchema);
