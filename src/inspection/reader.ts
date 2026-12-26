import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import type { IdentityStore } from '../store/identity/store.js';
import type { Conversation, RuntimeBinding } from '../store/identity/types.js';
import type { ObservationStore } from '../store/observations/store.js';
import type { ObservationProjection } from '../store/observations/types.js';
import {
  cursorRecoveryMessage,
  decodeAgentCursor,
  decodeEventCursor,
  encodeAgentCursor,
  encodeEventCursor,
} from './cursor.js';
import type { AgentCursor } from './cursor.js';
import type {
  AgentListOutput,
  AgentReadModel,
  EventListOutput,
} from './schemas.js';

interface ConversationRow {
  created_at: string;
  id: string;
  parent_id: string | null;
  provider: Conversation['provider'];
  host_id: string;
}

interface NativeKeyRow {
  native_conversation_id: string;
  profile_key: string;
}

interface SnapshotRow {
  snapshot_row_id: number;
}

const conversationSelect =
  'SELECT id, host_id, provider, parent_id, created_at FROM conversations';

const conversationFromRow = (row: ConversationRow): Conversation => ({
  createdAt: row.created_at,
  hostId: row.host_id,
  id: row.id,
  parentId: row.parent_id,
  provider: row.provider,
});

const addressLimit = 20;

const deliveryRoutes = {
  antigravity: 'antigravity-acp',
  claude: 'experimental-claude-channel',
  codex: 'codex-queue',
} as const;

const publicBinding = (binding: RuntimeBinding | null) => {
  if (binding === null) {
    return null;
  }
  return {
    authority: binding.authority,
    boundAt: binding.boundAt,
    endedAt: binding.endedAt,
    generation: binding.generation,
    launchedCliVersion: binding.launchedCliVersion,
    nativeConversationId: binding.nativeConversationId,
    processPid: binding.processPid,
    profileKey: binding.profileKey,
    rexBlockId: binding.rexBlockId,
    rexInstanceId: binding.rexInstanceId,
    rexServer: binding.rexServer,
    rexSessionId: binding.rexSessionId,
  };
};

export class InspectionReader {
  private readonly database: Database;
  private readonly identity: IdentityStore;
  private readonly observations: ObservationStore;

  constructor(identity: IdentityStore, observations: ObservationStore) {
    this.database = identity.databaseConnection();
    this.identity = identity;
    this.observations = observations;
  }

  listAgents(input: {
    cursor?: string;
    includeArchived?: boolean;
    limit: number;
  }): Trails.Result<AgentListOutput, Error> {
    const decoded =
      input.cursor === undefined
        ? Trails.Result.ok<AgentCursor | null>(null)
        : decodeAgentCursor(input.cursor);
    if (decoded.isErr()) {
      return decoded;
    }
    const includeArchived = input.includeArchived ?? false;
    try {
      const snapshotRowId =
        decoded.value?.snapshotRowId ?? this.agentSnapshot();
      if (snapshotRowId === null) {
        return Trails.Result.ok({ agents: [], nextCursor: null });
      }
      if (decoded.value !== null) {
        const validCursor = this.validateAgentCursor(
          decoded.value,
          includeArchived
        );
        if (validCursor.isErr()) {
          return validCursor;
        }
      }
      const rows = this.agentRows({
        cursor: decoded.value,
        includeArchived,
        limit: input.limit,
        snapshotRowId,
      });
      const hasMore = rows.length > input.limit;
      if (hasMore) {
        rows.pop();
      }
      const agents: AgentReadModel[] = [];
      for (const row of rows) {
        const model = this.agentModel(conversationFromRow(row));
        if (model.isErr()) {
          return model;
        }
        agents.push(model.value);
      }
      const last = rows.at(-1);
      return Trails.Result.ok({
        agents,
        nextCursor:
          hasMore && last !== undefined
            ? encodeAgentCursor({
                afterCreatedAt: last.created_at,
                afterId: last.id,
                includeArchived,
                scope: 'agent.list',
                snapshotRowId,
                version: 2,
              })
            : null,
      });
    } catch (error) {
      return Trails.Result.err(
        new Trails.InternalError('Could not list agents', {
          cause: error instanceof Error ? error : undefined,
        })
      );
    }
  }

  /**
   * Dashboard-specific inventory query that filters by host BEFORE applying
   * the limit and prioritizes actionable, working, unseen-done, active-binding,
   * and recent conversations over older idle history.
   */
  listDashboardAgents(input: {
    limit: number;
    hostId?: string;
  }): Trails.Result<AgentReadModel[], Error> {
    try {
      const limit = Math.max(1, Math.min(200, Math.trunc(input.limit)));
      const operatorFilter =
        "NOT EXISTS (SELECT 1 FROM native_keys AS nk WHERE nk.conversation_id = c.id AND nk.profile_key = 'dispatch-operator')";
      const whereClause =
        input.hostId === undefined
          ? `WHERE c.archived_at IS NULL AND ${operatorFilter}`
          : `WHERE c.host_id = ? AND c.archived_at IS NULL AND ${operatorFilter}`;
      const sql = `
        SELECT c.id, c.host_id, c.provider, c.parent_id, c.created_at
        FROM conversations AS c
        LEFT JOIN runtime_bindings AS rb
          ON rb.conversation_id = c.id AND rb.is_current = 1
        LEFT JOIN observation_projections AS op
          ON op.conversation_id = c.id
        ${whereClause}
        ORDER BY
          CASE
            WHEN op.health = 'degraded' THEN 0
            WHEN op.attention = 'observed'
              AND op.attention_notification_type IN (
                'auth_prompt',
                'elicitation_dialog',
                'permission_prompt'
              ) THEN 0
            WHEN op.activity = 'working' THEN 1
            WHEN op.completion_seq > op.last_seen_completion_seq THEN 2
            WHEN rb.conversation_id IS NOT NULL AND rb.ended_at IS NULL THEN 3
            ELSE 4
          END ASC,
          max(
            COALESCE(op.last_observed_at, ''),
            COALESCE(rb.bound_at, ''),
            c.created_at
          ) DESC,
          c.created_at DESC,
          c.id DESC
        LIMIT ?
      `;
      const rows =
        input.hostId === undefined
          ? this.database.query<ConversationRow, [number]>(sql).all(limit)
          : this.database
              .query<ConversationRow, [string, number]>(sql)
              .all(input.hostId, limit);
      const agents: AgentReadModel[] = [];
      for (const row of rows) {
        const model = this.agentModel(conversationFromRow(row));
        if (model.isErr()) {
          return model;
        }
        agents.push(model.value);
      }
      return Trails.Result.ok(agents);
    } catch (error) {
      return Trails.Result.err(
        new Trails.InternalError('Could not list dashboard agents', {
          cause: error instanceof Error ? error : undefined,
        })
      );
    }
  }

  showAgent(id: string): Trails.Result<AgentReadModel, Error> {
    const conversation = this.identity.getConversation(id);
    return conversation.isErr()
      ? conversation
      : this.agentModel(conversation.value);
  }

  listEvents(input: {
    conversationId: string;
    cursor?: string;
    limit: number;
  }): Trails.Result<EventListOutput, Error> {
    const decoded =
      input.cursor === undefined ? null : decodeEventCursor(input.cursor);
    if (decoded?.isErr()) {
      return decoded;
    }
    const eventCursor = decoded?.isOk() === true ? decoded.value : null;
    if (
      eventCursor !== null &&
      eventCursor.conversationId !== input.conversationId
    ) {
      return Trails.Result.err(
        new Trails.ValidationError(
          'Cursor does not match this agent; restart from the first page'
        )
      );
    }
    const page = this.observations.listTimeline({
      afterSequence: eventCursor?.afterSequence,
      conversationId: input.conversationId,
      limit: input.limit,
      throughSequence: eventCursor?.throughSequence,
    });
    if (page.isErr()) {
      return page;
    }
    return Trails.Result.ok({
      events: page.value.events,
      nextCursor:
        page.value.nextAfterSequence === null
          ? null
          : encodeEventCursor({
              afterSequence: page.value.nextAfterSequence,
              conversationId: input.conversationId,
              scope: 'event.list',
              throughSequence: page.value.throughSequence,
              version: 1,
            }),
      throughSequence: page.value.throughSequence,
    });
  }

  listLatestEvents(input: {
    conversationId: string;
    limit: number;
  }): Trails.Result<EventListOutput, Error> {
    const page = this.observations.listLatestTimeline({
      conversationId: input.conversationId,
      limit: input.limit,
    });
    if (page.isErr()) {
      return page;
    }
    return Trails.Result.ok({
      events: page.value.events,
      nextCursor: null,
      throughSequence: page.value.throughSequence,
    });
  }

  private agentModel(
    conversation: Conversation
  ): Trails.Result<AgentReadModel, Error> {
    try {
      const nativeKeys = this.database
        .query<NativeKeyRow, [string, number]>(
          `SELECT profile_key, native_conversation_id FROM native_keys
           WHERE conversation_id = ?
           ORDER BY profile_key, native_conversation_id LIMIT ?`
        )
        .all(conversation.id, 21);
      const nativeKeysTruncated = nativeKeys.length > 20;
      if (nativeKeysTruncated) {
        nativeKeys.pop();
      }
      const publicNativeKeys = nativeKeys.map((row) => ({
        nativeConversationId: row.native_conversation_id,
        profileKey: row.profile_key,
      }));
      const binding = this.identity.currentBinding(conversation.id);
      if (binding.isErr()) {
        return binding;
      }
      const archive = this.identity.getConversationArchive(conversation.id);
      if (archive.isErr()) {
        return archive;
      }
      const projection = this.observations.getProjection(conversation.id);
      let observation: ObservationProjection | null;
      if (projection.isOk()) {
        observation = projection.value;
      } else if (projection.error instanceof Trails.NotFoundError) {
        observation = null;
      } else {
        return projection;
      }
      return Trails.Result.ok({
        addresses: [...this.identity.addresses(conversation.id, addressLimit)],
        capabilities: {
          delivery: {
            readiness: 'requires-preflight',
            requiresManage: true,
            route: deliveryRoutes[conversation.provider],
            scope: 'local-default-profile',
          },
          inspection: true,
        },
        ...conversation,
        ...archive.value,
        hostName:
          this.identity.hostName(conversation.hostId) ?? conversation.hostId,
        nativeKeys: publicNativeKeys,
        nativeKeysTruncated,
        observation,
        observationAvailability: observation === null ? 'absent' : 'available',
        runtimeBinding: publicBinding(binding.value),
        runtimeBindingAvailability:
          binding.value === null ? 'absent' : 'persisted-unverified',
      });
    } catch (error) {
      return Trails.Result.err(
        new Trails.InternalError('Could not inspect agent', {
          cause: error instanceof Error ? error : undefined,
        })
      );
    }
  }

  private agentRows(input: {
    cursor: AgentCursor | null;
    includeArchived: boolean;
    limit: number;
    snapshotRowId: number;
  }): ConversationRow[] {
    const afterCreatedAt = input.cursor?.afterCreatedAt ?? '';
    const afterId = input.cursor?.afterId ?? '';
    const archiveFilter = input.includeArchived
      ? ''
      : 'AND archived_at IS NULL';
    return this.database
      .query<ConversationRow, [number, string, string, string, number]>(
        `${conversationSelect}
         WHERE rowid <= ?
           AND (created_at > ? OR (created_at = ? AND id > ?))
           ${archiveFilter}
         ORDER BY created_at, id LIMIT ?`
      )
      .all(
        input.snapshotRowId,
        afterCreatedAt,
        afterCreatedAt,
        afterId,
        input.limit + 1
      );
  }

  private agentSnapshot(): number | null {
    const last = this.database
      .query<SnapshotRow, []>(
        'SELECT rowid AS snapshot_row_id FROM conversations ORDER BY rowid DESC LIMIT 1'
      )
      .get();
    return last?.snapshot_row_id ?? null;
  }

  private validateAgentCursor(
    cursor: AgentCursor,
    includeArchived: boolean
  ): Trails.Result<void, Trails.ValidationError> {
    if (cursor.includeArchived !== includeArchived) {
      return Trails.Result.err(
        new Trails.ValidationError(cursorRecoveryMessage)
      );
    }
    const snapshotExists = this.database
      .query<{ present: number }, [number]>(
        'SELECT 1 AS present FROM conversations WHERE rowid = ?'
      )
      .get(cursor.snapshotRowId);
    const afterExists = this.database
      .query<{ present: number }, [number, string, string]>(
        `SELECT 1 AS present FROM conversations
         WHERE rowid <= ? AND created_at = ? AND id = ?`
      )
      .get(cursor.snapshotRowId, cursor.afterCreatedAt, cursor.afterId);
    return snapshotExists === null || afterExists === null
      ? Trails.Result.err(new Trails.ValidationError(cursorRecoveryMessage))
      : Trails.Result.ok();
  }
}
