import type { Database } from 'bun:sqlite';

import * as Trails from '@ontrails/core';

import { internalError } from '../store/identity/errors.js';
import type { IdentityStoreError } from '../store/identity/errors.js';
import { validateIdentityId } from '../store/identity/ids.js';
import type { IdentityStore } from '../store/identity/store.js';
import { managedLaunchReservation } from '../store/identity/launch-reservation.js';
import { transactionResult } from '../store/identity/transaction.js';
import type {
  Provider,
  RuntimeBinding,
  RuntimeBindingInput,
} from '../store/identity/types.js';
import type {
  AuthorizationEvidence,
  AuthorizeAgentInput,
  ManagedRuntimeBinding,
} from './types.js';
import {
  normalizeOperatorReference,
  validateNativeSession,
} from './validation.js';

interface AuthorityAuditRow {
  authorized_at: string;
  conversation_id: string;
  generation: number;
  native_session_id: string;
  operator_reference: string;
  profile_key: string;
  provider: Provider;
  host_id: string;
}

const auditSelect = `SELECT
  conversation_id, generation, host_id, provider, profile_key,
  native_session_id, operator_reference, authorized_at
  FROM agent_authority_audit`;

const optionalAssociationValue = (
  provided: string | undefined,
  current: string | null | undefined
): string | undefined => provided ?? current ?? undefined;

const evidenceFrom = (
  row: AuthorityAuditRow,
  binding: ManagedRuntimeBinding
): AuthorizationEvidence => ({
  authorizedAt: row.authorized_at,
  binding,
  currentAssociationProvesLiveness: false,
  nativeIdentityEvidence: 'operator-attestation',
  operatorReference: row.operator_reference,
  processLivenessVerified: false,
  rexAssociationVerified: false,
});

const auditMatches = (
  row: AuthorityAuditRow,
  input: AuthorizeAgentInput,
  operatorReference: string
): boolean =>
  row.conversation_id === input.canonicalConversationId &&
  row.host_id === input.hostId &&
  row.provider === input.provider &&
  row.profile_key === input.profileKey.trim() &&
  row.native_session_id === input.nativeSessionId &&
  row.operator_reference === operatorReference;

const managedBinding = (
  binding: RuntimeBinding
): Trails.Result<ManagedRuntimeBinding, Trails.InternalError> =>
  binding.authority === 'manage'
    ? Trails.Result.ok({ ...binding, authority: binding.authority })
    : Trails.Result.err(
        new Trails.InternalError(
          'Authorization evidence requires a manage binding'
        )
      );

const bindingInput = (
  input: AuthorizeAgentInput,
  current: RuntimeBinding | null,
  renewGeneration: boolean
): RuntimeBindingInput => {
  // An ended generation's Rex block and process are gone; only a live
  // generation lends its association to a request that omits it.
  const live = current !== null && current.endedAt === null ? current : null;
  const associations = [
    'processPid',
    'rexBlockId',
    'rexInstanceId',
    'rexServer',
    'rexSessionId',
  ] as const;
  const sameProcess = associations.every(
    (key) => input[key] === undefined || input[key] === live?.[key]
  );
  return {
    [managedLaunchReservation]: input[managedLaunchReservation],
    authority: 'manage',
    conversationId: input.canonicalConversationId,
    expectedGeneration: input.expectedGeneration,
    hostId: input.hostId,
    // The recorded version describes one process, so another one drops it.
    launchedCliVersion: optionalAssociationValue(
      input.launchedCliVersion,
      sameProcess ? live?.launchedCliVersion : null
    ),
    nativeConversationId: input.nativeSessionId,
    processPid: input.processPid ?? live?.processPid ?? undefined,
    profileKey: input.profileKey,
    provider: input.provider,
    renewGeneration,
    rexBlockId: optionalAssociationValue(input.rexBlockId, live?.rexBlockId),
    rexInstanceId: optionalAssociationValue(
      input.rexInstanceId,
      live?.rexInstanceId
    ),
    rexServer: optionalAssociationValue(input.rexServer, live?.rexServer),
    rexSessionId: optionalAssociationValue(
      input.rexSessionId,
      live?.rexSessionId
    ),
  };
};

const validateAuthorization = (
  input: AuthorizeAgentInput
): Trails.Result<void, Trails.ValidationError> => {
  if (!input.confirm) {
    return Trails.Result.err(
      new Trails.ValidationError('Explicit confirmation is required')
    );
  }
  const conversationId = validateIdentityId(
    input.canonicalConversationId,
    'rs'
  );
  return conversationId.isErr()
    ? conversationId
    : validateNativeSession(input.nativeSessionId);
};

export class AuthorizationRepository {
  private readonly database: Database;
  private readonly identity: IdentityStore;

  constructor(identity: IdentityStore) {
    this.identity = identity;
    this.database = identity.databaseConnection();
  }

  authorize(
    input: AuthorizeAgentInput
  ): Trails.Result<AuthorizationEvidence, IdentityStoreError> {
    const validation = validateAuthorization(input);
    if (validation.isErr()) {
      return validation;
    }
    const operatorReference = normalizeOperatorReference(
      input.operatorReference
    );
    if (operatorReference.isErr()) {
      return operatorReference;
    }
    try {
      return transactionResult(this.database, () =>
        this.authorizeInTransaction(input, operatorReference.value)
      );
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not authorize agent', error)
      );
    }
  }

  get(
    canonicalConversationId: string,
    generation: number
  ): Trails.Result<AuthorizationEvidence, IdentityStoreError> {
    try {
      const row = this.auditRow(canonicalConversationId, generation);
      return row === null
        ? Trails.Result.err(
            new Trails.NotFoundError('Authorization evidence not found')
          )
        : this.evidenceForRow(row);
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not get authorization evidence', error)
      );
    }
  }

  list(
    canonicalConversationId: string
  ): Trails.Result<AuthorizationEvidence[], IdentityStoreError> {
    try {
      const rows = this.database
        .query<AuthorityAuditRow, [string]>(
          `${auditSelect} WHERE conversation_id = ? ORDER BY generation`
        )
        .all(canonicalConversationId);
      const bindings = this.identity.listBindings(canonicalConversationId);
      if (bindings.isErr()) {
        return bindings;
      }
      const evidence: AuthorizationEvidence[] = [];
      for (const row of rows) {
        const item = this.evidenceForRow(row, bindings.value);
        if (item.isErr()) {
          return item;
        }
        evidence.push(item.value);
      }
      return Trails.Result.ok(evidence);
    } catch (error) {
      return Trails.Result.err(
        internalError('Could not list authorization evidence', error)
      );
    }
  }

  private authorizeInTransaction(
    input: AuthorizeAgentInput,
    operatorReference: string
  ): Trails.Result<AuthorizationEvidence, IdentityStoreError> {
    const current = this.identity.currentBinding(input.canonicalConversationId);
    if (current.isErr()) {
      return current;
    }
    const currentAudit =
      current.value === null
        ? null
        : this.auditRow(
            input.canonicalConversationId,
            current.value.generation
          );
    const renewGeneration =
      current.value?.authority === 'manage' && currentAudit === null;
    const binding = this.identity.bindRuntime(
      bindingInput(input, current.value, renewGeneration)
    );
    if (binding.isErr()) {
      return binding;
    }
    const managed = managedBinding(binding.value);
    if (managed.isErr()) {
      return managed;
    }
    const existing = this.auditRow(
      input.canonicalConversationId,
      managed.value.generation
    );
    if (existing !== null) {
      return auditMatches(existing, input, operatorReference)
        ? Trails.Result.ok(evidenceFrom(existing, managed.value))
        : Trails.Result.err(
            new Trails.ConflictError(
              'Authorization evidence already exists for this generation'
            )
          );
    }
    const row: AuthorityAuditRow = {
      authorized_at: managed.value.boundAt,
      conversation_id: input.canonicalConversationId,
      generation: managed.value.generation,
      host_id: input.hostId,
      native_session_id: input.nativeSessionId,
      operator_reference: operatorReference,
      profile_key: input.profileKey.trim(),
      provider: input.provider,
    };
    this.insertAudit(row);
    return Trails.Result.ok(evidenceFrom(row, managed.value));
  }

  private auditRow(
    canonicalConversationId: string,
    generation: number
  ): AuthorityAuditRow | null {
    return this.database
      .query<AuthorityAuditRow, [string, number]>(
        `${auditSelect} WHERE conversation_id = ? AND generation = ?`
      )
      .get(canonicalConversationId, generation);
  }

  private evidenceForRow(
    row: AuthorityAuditRow,
    knownBindings?: readonly RuntimeBinding[]
  ): Trails.Result<AuthorizationEvidence, IdentityStoreError> {
    let bindings = knownBindings;
    if (bindings === undefined) {
      const listed = this.identity.listBindings(row.conversation_id);
      if (listed.isErr()) {
        return listed;
      }
      bindings = listed.value;
    }
    const binding = bindings.find(
      (candidate) => candidate.generation === row.generation
    );
    if (binding === undefined) {
      return Trails.Result.err(
        new Trails.InternalError(
          'Authorization evidence has no matching runtime binding'
        )
      );
    }
    const managed = managedBinding(binding);
    return managed.isErr()
      ? managed
      : Trails.Result.ok(evidenceFrom(row, managed.value));
  }

  private insertAudit(row: AuthorityAuditRow): void {
    this.database.run(
      `INSERT INTO agent_authority_audit(
        conversation_id, generation, host_id, provider, profile_key,
        native_session_id, operator_reference, authorized_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.conversation_id,
        row.generation,
        row.host_id,
        row.provider,
        row.profile_key,
        row.native_session_id,
        row.operator_reference,
        row.authorized_at,
      ]
    );
  }
}
