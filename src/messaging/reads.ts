import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import type { InboxServices } from '../services/inbox.js';
import {
  attemptFromRow,
  attemptSelect,
  factFromRow,
  messageFromRow,
  messageSelect,
} from '../store/inbox/records.js';
import type {
  AttemptRow,
  FactRow,
  MessageRow,
} from '../store/inbox/records.js';
import type {
  AddressedMessage,
  DeliveryAttempt,
  MessageFact,
} from '../store/inbox/types.js';
import { internalError } from '../store/identity/errors.js';

export type Page<T> = Readonly<{
  items: T[];
  nextCursor: string | null;
}>;

type ReadError = Trails.TrailsError;

interface MessageCursorRow {
  created_at: string;
  id: string;
}

interface AttemptCursorRow {
  id: string;
  reserved_at: string;
}

const validLimit = (
  limit: number,
  maximum: number
): Trails.Result<number, Trails.ValidationError> =>
  Number.isSafeInteger(limit) && limit >= 1 && limit <= maximum
    ? Trails.Result.ok(limit)
    : Trails.Result.err(new Trails.ValidationError('Invalid page limit'));

const page = <T>(
  values: T[],
  limit: number,
  cursorOf: (value: T) => string
): Page<T> => {
  const hasMore = values.length > limit;
  if (hasMore) {
    values.pop();
  }
  const last = values.at(-1);
  return {
    items: values,
    nextCursor: hasMore && last !== undefined ? cursorOf(last) : null,
  };
};

const databaseOf = (services: InboxServices): Database =>
  services.identityStore.databaseConnection();

export const readInboxPage = (
  services: InboxServices,
  input: Readonly<{ actorId: string; after?: string; limit: number }>
): Trails.Result<Page<AddressedMessage>, ReadError> => {
  const limit = validLimit(input.limit, 100);
  if (limit.isErr()) {
    return limit;
  }
  try {
    const database = databaseOf(services);
    const cursor =
      input.after === undefined
        ? null
        : database
            .query<MessageCursorRow, [string, string]>(
              `SELECT id, created_at FROM inbox_messages
               WHERE id = ? AND recipient_actor_id = ?`
            )
            .get(input.after, input.actorId);
    if (input.after !== undefined && cursor === null) {
      return Trails.Result.err(new Trails.ValidationError('Invalid cursor'));
    }
    const rows =
      cursor === null
        ? database
            .query<MessageRow, [string, number]>(
              `${messageSelect} WHERE recipient_actor_id = ?
               ORDER BY created_at, id LIMIT ?`
            )
            .all(input.actorId, limit.value + 1)
        : database
            .query<MessageRow, [string, string, string, string, number]>(
              `${messageSelect} WHERE recipient_actor_id = ?
               AND (created_at > ? OR (created_at = ? AND id > ?))
               ORDER BY created_at, id LIMIT ?`
            )
            .all(
              input.actorId,
              cursor.created_at,
              cursor.created_at,
              cursor.id,
              limit.value + 1
            );
    return Trails.Result.ok(
      page(rows.map(messageFromRow), limit.value, (message) => message.id)
    );
  } catch (error) {
    return Trails.Result.err(internalError('Could not read inbox page', error));
  }
};

export const readFactPage = (
  services: InboxServices,
  input: Readonly<{
    afterFactId?: number;
    limit: number;
    messageId: string;
  }>
): Trails.Result<
  { facts: MessageFact[]; nextAfterFactId: number | null },
  ReadError
> => {
  const limit = validLimit(input.limit, 100);
  if (limit.isErr()) {
    return limit;
  }
  const after = input.afterFactId ?? 0;
  if (!Number.isSafeInteger(after) || after < 0) {
    return Trails.Result.err(new Trails.ValidationError('Invalid fact cursor'));
  }
  try {
    const database = databaseOf(services);
    if (
      after > 0 &&
      database
        .query<{ id: number }, [number, string]>(
          `SELECT id FROM inbox_message_facts
           WHERE id = ? AND message_id = ?`
        )
        .get(after, input.messageId) === null
    ) {
      return Trails.Result.err(
        new Trails.ValidationError('Invalid fact cursor')
      );
    }
    const rows = database
      .query<FactRow, [string, number, number]>(
        `SELECT id, message_id, fact_type, actor_id, provenance_kind,
           provenance_reference, related_message_id, recorded_at
         FROM inbox_message_facts
         WHERE message_id = ? AND id > ? ORDER BY id LIMIT ?`
      )
      .all(input.messageId, after, limit.value + 1);
    const hasMore = rows.length > limit.value;
    if (hasMore) {
      rows.pop();
    }
    const facts = rows.map(factFromRow);
    return Trails.Result.ok({
      facts,
      nextAfterFactId: hasMore ? (facts.at(-1)?.id ?? null) : null,
    });
  } catch (error) {
    return Trails.Result.err(internalError('Could not read fact page', error));
  }
};

export const readAttemptPage = (
  services: InboxServices,
  input: Readonly<{
    after?: string;
    limit: number;
    messageId: string;
  }>
): Trails.Result<Page<DeliveryAttempt>, ReadError> => {
  const limit = validLimit(input.limit, 100);
  if (limit.isErr()) {
    return limit;
  }
  try {
    const database = databaseOf(services);
    const cursor =
      input.after === undefined
        ? null
        : database
            .query<AttemptCursorRow, [string, string]>(
              `SELECT id, reserved_at FROM inbox_delivery_attempts
               WHERE id = ? AND message_id = ?`
            )
            .get(input.after, input.messageId);
    if (input.after !== undefined && cursor === null) {
      return Trails.Result.err(new Trails.ValidationError('Invalid cursor'));
    }
    const rows =
      cursor === null
        ? database
            .query<AttemptRow, [string, number]>(
              `${attemptSelect} WHERE message_id = ?
               ORDER BY reserved_at, id LIMIT ?`
            )
            .all(input.messageId, limit.value + 1)
        : database
            .query<AttemptRow, [string, string, string, string, number]>(
              `${attemptSelect} WHERE message_id = ?
               AND (reserved_at > ? OR (reserved_at = ? AND id > ?))
               ORDER BY reserved_at, id LIMIT ?`
            )
            .all(
              input.messageId,
              cursor.reserved_at,
              cursor.reserved_at,
              cursor.id,
              limit.value + 1
            );
    return Trails.Result.ok(
      page(rows.map(attemptFromRow), limit.value, (attempt) => attempt.id)
    );
  } catch (error) {
    return Trails.Result.err(
      internalError('Could not read attempt page', error)
    );
  }
};
