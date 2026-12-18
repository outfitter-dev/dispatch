import {
  ConflictError,
  InternalError,
  NotFoundError,
  Result,
} from '@ontrails/core';
import type { TrailsError } from '@ontrails/core';
import { z } from 'zod';
import {
  canonicalClaudeProjectSession,
  claudeProjectSessionSchema,
} from '../providers/claude-project.js';
import type { IdentityStore } from '../store/identity/store.js';
import { transactionResult } from '../store/identity/transaction.js';

export const CLAUDE_PROJECT_PROFILE = 'claude-project';
export const claudeProjectTargetSchema = z.object({
  bindingGeneration: z.number().int().positive(),
  conversationId: z.string(),
  hostId: z.string(),
  nativeSessionId: claudeProjectSessionSchema,
  operatorReference: z.string(),
  projectId: z.string().regex(/^chan_[A-Za-z0-9]{1,128}$/),
  role: z.enum(['coordinator', 'thread']),
  state: z.enum(['active', 'relink_required']),
  threadId: z.string().nullable(),
  verifiedAt: z.string(),
});
export type ClaudeProjectTarget = z.infer<typeof claudeProjectTargetSchema>;
export const claudeProjectEnrollmentSchema = z
  .object({
    conversationId: z.string().optional(),
    expectedGeneration: z.number().int().nonnegative(),
    hostId: z.string(),
    nativeSessionId: claudeProjectSessionSchema,
    operatorReference: z.string().trim().min(1).max(256),
    projectId: claudeProjectTargetSchema.shape.projectId,
    role: claudeProjectTargetSchema.shape.role,
    threadId: z
      .string()
      .regex(/^cmsg_[A-Za-z0-9]{1,192}$/)
      .optional(),
  })
  .refine(
    (i) =>
      i.role === 'thread' ? i.threadId !== undefined : i.threadId === undefined,
    {
      message:
        'Threads require a thread ID; coordinators use the project route',
    }
  );
export type ClaudeProjectEnrollment = z.infer<
  typeof claudeProjectEnrollmentSchema
>;
const initialize = (identity: IdentityStore): void => {
  identity.databaseConnection().exec(
    `CREATE TABLE IF NOT EXISTS claude_project_targets (conversation_id TEXT PRIMARY KEY REFERENCES conversations(id), target_json TEXT NOT NULL);
       CREATE UNIQUE INDEX IF NOT EXISTS claude_project_route ON claude_project_targets (
         json_extract(target_json,'$.hostId'),json_extract(target_json,'$.projectId'),json_extract(target_json,'$.role'),coalesce(json_extract(target_json,'$.threadId'),'')
       );
       CREATE TABLE IF NOT EXISTS claude_project_enrollments (conversation_id TEXT NOT NULL REFERENCES conversations(id), generation INTEGER NOT NULL, target_json TEXT NOT NULL, PRIMARY KEY(conversation_id,generation));`
  );
};

export const getClaudeProjectTarget = (
  identity: IdentityStore,
  id: string
): Result<ClaudeProjectTarget, TrailsError> => {
  try {
    initialize(identity);
    const row = identity
      .databaseConnection()
      .query<{ target_json: string }, [string]>(
        'SELECT target_json FROM claude_project_targets WHERE conversation_id=?'
      )
      .get(id);
    return row === null
      ? Result.err(new NotFoundError('Claude project target is not enrolled'))
      : Result.ok(claudeProjectTargetSchema.parse(JSON.parse(row.target_json)));
  } catch {
    return Result.err(
      new InternalError('Could not read Claude project target')
    );
  }
};
const persist = (
  identity: IdentityStore,
  target: ClaudeProjectTarget
): void => {
  identity
    .databaseConnection()
    .query(
      'INSERT INTO claude_project_targets (conversation_id,target_json) VALUES (?,?) ON CONFLICT(conversation_id) DO UPDATE SET target_json=excluded.target_json'
    )
    .run(target.conversationId, JSON.stringify(target));
};

export const holdClaudeProjectTarget = (
  identity: IdentityStore,
  target: ClaudeProjectTarget
): Result<void, TrailsError> => {
  try {
    return transactionResult(identity.databaseConnection(), () => {
      const current = getClaudeProjectTarget(identity, target.conversationId);
      if (current.isErr()) {
        return current;
      }
      if (current.value.bindingGeneration !== target.bindingGeneration) {
        return Result.err(
          new ConflictError('Claude project target changed during resolution')
        );
      }
      persist(identity, { ...current.value, state: 'relink_required' });
      return Result.ok();
    });
  } catch {
    return Result.err(
      new InternalError('Could not hold Claude project target')
    );
  }
};

const validateRelink = (
  existing: ClaudeProjectTarget | null,
  input: ClaudeProjectEnrollment,
  nativeSessionId: string
): Result<void, TrailsError> => {
  if (
    existing !== null &&
    (existing.projectId !== input.projectId ||
      existing.role !== input.role ||
      existing.threadId !== (input.threadId ?? null))
  ) {
    return Result.err(
      new ConflictError('Relinking cannot change project or role')
    );
  }
  if (
    existing !== null &&
    existing.role === 'thread' &&
    existing.nativeSessionId !== nativeSessionId
  ) {
    return Result.err(
      new ConflictError('Thread enrollment freezes its native session')
    );
  }
  return Result.ok();
};
/** Explicit operator enrollment is separate from provider-session link verification. */
export const enrollClaudeProjectTarget = (
  identity: IdentityStore,
  input: ClaudeProjectEnrollment
): Result<ClaudeProjectTarget, TrailsError> => {
  const parsed = claudeProjectEnrollmentSchema.safeParse(input);
  if (!parsed.success) {
    return Result.err(new ConflictError('Invalid Claude project enrollment'));
  }
  const enrollment = parsed.data;
  try {
    initialize(identity);
    return transactionResult(identity.databaseConnection(), () => {
      const nativeSessionId = canonicalClaudeProjectSession(
        enrollment.nativeSessionId
      );
      let { conversationId } = enrollment;
      if (conversationId === undefined) {
        const registered = identity.registerConversation({
          hostId: enrollment.hostId,
          nativeConversationId: nativeSessionId,
          profileKey: CLAUDE_PROJECT_PROFILE,
          provider: 'claude',
        });
        if (registered.isErr()) {
          return registered;
        }
        conversationId = registered.value.conversation.id;
      }
      const existing = getClaudeProjectTarget(identity, conversationId);
      if (
        existing.isErr() &&
        (enrollment.conversationId !== undefined ||
          !(existing.error instanceof NotFoundError))
      ) {
        return existing;
      }
      const matching = validateRelink(
        existing.isOk() ? existing.value : null,
        enrollment,
        nativeSessionId
      );
      if (matching.isErr()) {
        return matching;
      }
      const conversation = identity.getConversation(conversationId);
      if (conversation.isErr()) {
        return conversation;
      }
      if (
        conversation.value.hostId !== enrollment.hostId ||
        conversation.value.provider !== 'claude'
      ) {
        return Result.err(
          new ConflictError(
            'Claude project enrollment host or provider mismatch'
          )
        );
      }
      const current = identity.currentBinding(conversationId);
      if (current.isErr()) {
        return current;
      }
      if ((current.value?.generation ?? 0) !== enrollment.expectedGeneration) {
        return Result.err(
          new ConflictError('Claude project binding generation changed')
        );
      }
      // A verified coordinator replacement adds provenance without rewriting its previous native key.
      const owner = identity
        .databaseConnection()
        .query<{ conversation_id: string }, [string, string, string]>(
          "SELECT conversation_id FROM native_keys WHERE host_id=? AND provider='claude' AND profile_key=? AND native_conversation_id=?"
        )
        .get(enrollment.hostId, CLAUDE_PROJECT_PROFILE, nativeSessionId);
      if (owner !== null && owner.conversation_id !== conversationId) {
        return Result.err(
          new ConflictError(
            'Native Claude session belongs to another conversation'
          )
        );
      }
      if (owner === null) {
        identity
          .databaseConnection()
          .query(
            "INSERT INTO native_keys (host_id,provider,profile_key,native_conversation_id,conversation_id,first_seen_at) VALUES (?,'claude',?,?,?,?)"
          )
          .run(
            enrollment.hostId,
            CLAUDE_PROJECT_PROFILE,
            nativeSessionId,
            conversationId,
            new Date().toISOString()
          );
      }
      const bound = identity.bindRuntime({
        authority: 'manage',
        conversationId,
        expectedGeneration: enrollment.expectedGeneration,
        hostId: enrollment.hostId,
        nativeConversationId: nativeSessionId,
        profileKey: CLAUDE_PROJECT_PROFILE,
        provider: 'claude',
        renewGeneration: existing.isOk(),
      });
      if (bound.isErr()) {
        return bound;
      }
      const target: ClaudeProjectTarget = {
        bindingGeneration: bound.value.generation,
        conversationId,
        hostId: enrollment.hostId,
        nativeSessionId,
        operatorReference: enrollment.operatorReference,
        projectId: enrollment.projectId,
        role: enrollment.role,
        state: 'active',
        threadId: enrollment.threadId ?? null,
        verifiedAt: bound.value.boundAt,
      };
      persist(identity, target);
      identity
        .databaseConnection()
        .query(
          'INSERT INTO claude_project_enrollments (conversation_id,generation,target_json) VALUES (?,?,?)'
        )
        .run(
          target.conversationId,
          target.bindingGeneration,
          JSON.stringify(target)
        );
      return Result.ok(target);
    });
  } catch {
    return Result.err(
      new InternalError('Could not enroll Claude project target')
    );
  }
};
