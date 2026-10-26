import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConflictError, InternalError, ValidationError } from '@ontrails/core';

import {
  authorizeAgent,
  createAdminStore,
  registerAgent,
} from '../src/admin/store.js';
import type { AuthorizeAgentInput } from '../src/admin/types.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import type {
  IdentityIdKind,
  IdentityStoreDependencies,
} from '../src/store/identity/types.js';

const directories: string[] = [];

const temporaryDatabase = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-admin-'));
  directories.push(directory);
  return join(directory, 'identity.sqlite');
};

const dependencies = (): IdentityStoreDependencies => {
  let stationSequence = 0;
  let conversationSequence = 0;
  return {
    clock: () => '2026-10-26T23:00:00.000Z',
    idGenerator: (kind: IdentityIdKind) => {
      if (kind === 'st') {
        stationSequence += 1;
        return `st_${stationSequence.toString().padStart(26, '0')}`;
      }
      conversationSequence += 1;
      return `rs_${conversationSequence.toString().padStart(26, '0')}`;
    },
  };
};

const nativeSessionId = '018f1f04-95d1-7b31-b90f-fdfb913ad650';

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('agent admin store', () => {
  test('registers and resumes an observe-only identity without a binding', () => {
    const identity = openIdentityStore(
      temporaryDatabase(),
      dependencies()
    ).unwrap();
    const station = identity.ensureStation({ name: 'Studio' }).unwrap();

    const first = registerAgent(identity, {
      alias: 'reviewer',
      nativeSessionId,
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    }).unwrap();
    const resumed = registerAgent(identity, {
      alias: 'reviewer',
      nativeSessionId,
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    }).unwrap();

    expect(first.authority).toBe('observe');
    expect(first.created).toBe(true);
    expect(resumed).toEqual({ ...first, created: false });
    expect(
      identity.currentBinding(first.canonicalConversationId).unwrap()
    ).toBe(null);
    expect(
      createAdminStore(identity)
        .unwrap()
        .listAuthorizationEvidence(first.canonicalConversationId)
        .unwrap()
    ).toEqual([]);
    identity.close();
  });

  test('keeps aliases scoped and rejects ambiguous same-provider ownership', () => {
    const identity = openIdentityStore(
      temporaryDatabase(),
      dependencies()
    ).unwrap();
    const station = identity.ensureStation({ name: 'Studio' }).unwrap();
    registerAgent(identity, {
      alias: 'reviewer',
      nativeSessionId,
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    }).unwrap();

    const collision = registerAgent(identity, {
      alias: 'Reviewer',
      nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad651',
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    });
    expect(collision.isErr()).toBe(true);
    expect(identity.listConversations().unwrap()).toHaveLength(1);
    identity.close();
  });

  test('requires explicit confirmation without changing bindings or audit', () => {
    const identity = openIdentityStore(
      temporaryDatabase(),
      dependencies()
    ).unwrap();
    const station = identity.ensureStation({ name: 'Studio' }).unwrap();
    const registered = registerAgent(identity, {
      nativeSessionId,
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    }).unwrap();

    const denied = authorizeAgent(identity, {
      canonicalConversationId: registered.canonicalConversationId,
      confirm: false,
      expectedGeneration: 0,
      nativeSessionId,
      operatorReference: 'terminal:operator-approval-1',
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    });

    expect(denied.isErr()).toBe(true);
    if (denied.isErr()) {
      expect(denied.error).toBeInstanceOf(ValidationError);
    }
    expect(
      identity.currentBinding(registered.canonicalConversationId).unwrap()
    ).toBe(null);
    expect(
      createAdminStore(identity)
        .unwrap()
        .listAuthorizationEvidence(registered.canonicalConversationId)
        .unwrap()
    ).toEqual([]);
    identity.close();
  });

  test('rejects a mismatched exact native key and stale generation', () => {
    const identity = openIdentityStore(
      temporaryDatabase(),
      dependencies()
    ).unwrap();
    const station = identity.ensureStation({ name: 'Studio' }).unwrap();
    const registered = registerAgent(identity, {
      nativeSessionId,
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    }).unwrap();
    const base: Omit<AuthorizeAgentInput, 'nativeSessionId'> = {
      canonicalConversationId: registered.canonicalConversationId,
      confirm: true,
      expectedGeneration: 0,
      operatorReference: 'terminal:operator-approval-1',
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    };

    const mismatch = authorizeAgent(identity, {
      ...base,
      nativeSessionId: '018f1f04-95d1-7b31-b90f-fdfb913ad651',
    });
    expect(mismatch.isErr()).toBe(true);
    if (mismatch.isErr()) {
      expect(mismatch.error).toBeInstanceOf(ConflictError);
    }

    authorizeAgent(identity, { ...base, nativeSessionId }).unwrap();
    const stale = authorizeAgent(identity, {
      ...base,
      nativeSessionId,
      operatorReference: 'terminal:operator-approval-2',
      rexBlockId: 'different-association',
    });
    expect(stale.isErr()).toBe(true);
    if (stale.isErr()) {
      expect(stale.error).toBeInstanceOf(ConflictError);
    }
    identity.close();
  });

  test('persists manage authority and append-only evidence across reopen', () => {
    const path = temporaryDatabase();
    const identity = openIdentityStore(path, dependencies()).unwrap();
    const station = identity.ensureStation({ name: 'Studio' }).unwrap();
    const registered = registerAgent(identity, {
      nativeSessionId,
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    }).unwrap();
    const evidence = authorizeAgent(identity, {
      canonicalConversationId: registered.canonicalConversationId,
      confirm: true,
      expectedGeneration: 0,
      nativeSessionId,
      operatorReference: 'terminal:operator-approval-1',
      profileKey: 'default',
      provider: 'codex',
      rexBlockId: 'block-1',
      rexServer: 'studio-rex',
      stationId: station.id,
    }).unwrap();

    expect(evidence.binding.authority).toBe('manage');
    expect(evidence.nativeIdentityEvidence).toBe('operator-attestation');
    expect(evidence.rexAssociationVerified).toBe(false);
    expect(evidence.processLivenessVerified).toBe(false);
    expect(evidence.currentAssociationProvesLiveness).toBe(false);
    expect(evidence.binding.processPid).toBe(null);
    identity.close();

    const reopenedIdentity = openIdentityStore(path).unwrap();
    const reopenedAdmin = createAdminStore(reopenedIdentity).unwrap();
    expect(
      reopenedAdmin
        .getAuthorizationEvidence(
          registered.canonicalConversationId,
          evidence.binding.generation
        )
        .unwrap()
    ).toEqual(evidence);
    expect(
      reopenedAdmin
        .listAuthorizationEvidence(registered.canonicalConversationId)
        .unwrap()
    ).toEqual([evidence]);
    expect(
      reopenedIdentity
        .currentBinding(registered.canonicalConversationId)
        .unwrap()?.authority
    ).toBe('manage');
    reopenedIdentity.close();
  });

  test('makes an identical immediate CAS replay idempotent', () => {
    const identity = openIdentityStore(
      temporaryDatabase(),
      dependencies()
    ).unwrap();
    const station = identity.ensureStation({ name: 'Studio' }).unwrap();
    const registered = registerAgent(identity, {
      nativeSessionId,
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    }).unwrap();
    const input: AuthorizeAgentInput = {
      canonicalConversationId: registered.canonicalConversationId,
      confirm: true,
      expectedGeneration: 0,
      nativeSessionId,
      operatorReference: 'terminal:operator-approval-1',
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    };

    const first = authorizeAgent(identity, input).unwrap();
    expect(authorizeAgent(identity, input).unwrap()).toEqual(first);
    expect(
      createAdminStore(identity)
        .unwrap()
        .listAuthorizationEvidence(registered.canonicalConversationId)
        .unwrap()
    ).toEqual([first]);

    const rewritten = authorizeAgent(identity, {
      ...input,
      operatorReference: 'terminal:different-attestation',
    });
    expect(rewritten.isErr()).toBe(true);
    if (rewritten.isErr()) {
      expect(rewritten.error).toBeInstanceOf(ConflictError);
    }
    expect(
      createAdminStore(identity)
        .unwrap()
        .getAuthorizationEvidence(
          registered.canonicalConversationId,
          first.binding.generation
        )
        .unwrap()
    ).toEqual(first);
    identity.close();
  });

  test('creates fresh authority when a legacy manage binding has no audit', () => {
    const path = temporaryDatabase();
    let now = '2026-10-01T12:00:00.000Z';
    const identity = openIdentityStore(path, {
      ...dependencies(),
      clock: () => now,
    }).unwrap();
    const station = identity.ensureStation({ name: 'Studio' }).unwrap();
    const registered = registerAgent(identity, {
      nativeSessionId,
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    }).unwrap();
    const legacy = identity
      .bindRuntime({
        authority: 'manage',
        conversationId: registered.canonicalConversationId,
        expectedGeneration: 0,
        nativeConversationId: nativeSessionId,
        profileKey: 'default',
        provider: 'codex',
        stationId: station.id,
      })
      .unwrap();
    expect(legacy.boundAt).toBe(now);

    now = '2026-10-26T23:00:00.000Z';
    const input: AuthorizeAgentInput = {
      canonicalConversationId: registered.canonicalConversationId,
      confirm: true,
      expectedGeneration: legacy.generation,
      nativeSessionId,
      operatorReference: 'terminal:fresh-operator-attestation',
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    };
    const evidence = authorizeAgent(identity, input).unwrap();

    expect(evidence.authorizedAt).toBe(now);
    expect(evidence.binding.boundAt).toBe(now);
    expect(evidence.binding.generation).toBe(legacy.generation + 1);
    expect(
      identity.listBindings(registered.canonicalConversationId).unwrap()
    ).toMatchObject([
      { endedAt: now, generation: legacy.generation },
      { endedAt: null, generation: evidence.binding.generation },
    ]);
    identity.close();

    const reopenedIdentity = openIdentityStore(path).unwrap();
    const retried = authorizeAgent(reopenedIdentity, input).unwrap();
    expect(retried).toEqual(evidence);
    expect(
      createAdminStore(reopenedIdentity)
        .unwrap()
        .listAuthorizationEvidence(registered.canonicalConversationId)
        .unwrap()
    ).toEqual([evidence]);
    expect(
      reopenedIdentity.listBindings(registered.canonicalConversationId).unwrap()
    ).toHaveLength(2);
    reopenedIdentity.close();
  });

  test('preserves observed Rex fields without claiming they are verified or alive', () => {
    const identity = openIdentityStore(
      temporaryDatabase(),
      dependencies()
    ).unwrap();
    const station = identity.ensureStation({ name: 'Studio' }).unwrap();
    const registered = registerAgent(identity, {
      nativeSessionId,
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    }).unwrap();
    identity
      .bindRuntime({
        conversationId: registered.canonicalConversationId,
        expectedGeneration: 0,
        nativeConversationId: nativeSessionId,
        processPid: 1234,
        profileKey: 'default',
        provider: 'codex',
        rexBlockId: 'block-1',
        rexServer: 'studio-rex',
        stationId: station.id,
      })
      .unwrap();

    const evidence = authorizeAgent(identity, {
      canonicalConversationId: registered.canonicalConversationId,
      confirm: true,
      expectedGeneration: 1,
      nativeSessionId,
      operatorReference: 'terminal:operator-approval-1',
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    }).unwrap();

    expect(evidence.binding.authority).toBe('manage');
    expect(evidence.binding.generation).toBe(2);
    expect(evidence.binding.rexServer).toBe('studio-rex');
    expect(evidence.binding.rexBlockId).toBe('block-1');
    expect(evidence.binding.processPid).toBe(1234);
    expect(evidence.rexAssociationVerified).toBe(false);
    expect(evidence.processLivenessVerified).toBe(false);
    expect(evidence.currentAssociationProvesLiveness).toBe(false);
    identity.close();
  });

  test('installs migration four and prevents audit rewrites', () => {
    const identity = openIdentityStore(
      temporaryDatabase(),
      dependencies()
    ).unwrap();
    const admin = createAdminStore(identity).unwrap();
    const database = identity.databaseConnection();

    expect(
      database
        .query<{ version: number }, [number]>(
          'SELECT version FROM schema_migrations WHERE version = ?'
        )
        .get(4)?.version
    ).toBe(4);
    expect(
      database
        .query<{ name: string }, [string]>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"
        )
        .get('agent_authority_audit')?.name
    ).toBe('agent_authority_audit');
    const station = identity.ensureStation({ name: 'Studio' }).unwrap();
    const registered = admin
      .registerAgent({
        nativeSessionId,
        profileKey: 'default',
        provider: 'codex',
        stationId: station.id,
      })
      .unwrap();
    const evidence = admin
      .authorizeAgent({
        canonicalConversationId: registered.canonicalConversationId,
        confirm: true,
        expectedGeneration: 0,
        nativeSessionId,
        operatorReference: 'terminal:operator-approval-1',
        profileKey: 'default',
        provider: 'codex',
        stationId: station.id,
      })
      .unwrap();

    expect(() =>
      database.run(
        'UPDATE agent_authority_audit SET operator_reference = ? WHERE conversation_id = ? AND generation = ?',
        [
          'terminal:replacement',
          registered.canonicalConversationId,
          evidence.binding.generation,
        ]
      )
    ).toThrow('append-only');
    expect(() =>
      database.run(
        'DELETE FROM agent_authority_audit WHERE conversation_id = ? AND generation = ?',
        [registered.canonicalConversationId, evidence.binding.generation]
      )
    ).toThrow('append-only');
    expect(
      admin
        .getAuthorizationEvidence(
          registered.canonicalConversationId,
          evidence.binding.generation
        )
        .unwrap()
    ).toEqual(evidence);
    identity.close();
  });

  test('rejects audit evidence that does not exactly match its manage binding', () => {
    const identity = openIdentityStore(
      temporaryDatabase(),
      dependencies()
    ).unwrap();
    const admin = createAdminStore(identity).unwrap();
    const station = identity.ensureStation({ name: 'Studio' }).unwrap();
    const registered = admin
      .registerAgent({
        nativeSessionId,
        profileKey: 'default',
        provider: 'codex',
        stationId: station.id,
      })
      .unwrap();
    const binding = identity
      .bindRuntime({
        authority: 'manage',
        conversationId: registered.canonicalConversationId,
        expectedGeneration: 0,
        nativeConversationId: nativeSessionId,
        profileKey: 'default',
        provider: 'codex',
        stationId: station.id,
      })
      .unwrap();
    const database = identity.databaseConnection();

    expect(() =>
      database.run(
        `INSERT INTO agent_authority_audit(
          conversation_id, generation, station_id, provider, profile_key,
          native_session_id, operator_reference, authorized_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          registered.canonicalConversationId,
          binding.generation,
          station.id,
          'claude',
          'wrong-profile',
          '018f1f04-95d1-7b31-b90f-fdfb913ad651',
          'terminal:forged-attestation',
          binding.boundAt,
        ]
      )
    ).toThrow('must match manage binding');
    expect(
      admin
        .listAuthorizationEvidence(registered.canonicalConversationId)
        .unwrap()
    ).toEqual([]);
    identity.close();
  });

  test('rolls back the manage binding when the atomic audit append fails', () => {
    const identity = openIdentityStore(
      temporaryDatabase(),
      dependencies()
    ).unwrap();
    const admin = createAdminStore(identity).unwrap();
    const station = identity.ensureStation({ name: 'Studio' }).unwrap();
    const registered = admin
      .registerAgent({
        nativeSessionId,
        profileKey: 'default',
        provider: 'codex',
        stationId: station.id,
      })
      .unwrap();
    const database = identity.databaseConnection();
    database.run(`
      CREATE TRIGGER test_reject_authority_audit
      BEFORE INSERT ON agent_authority_audit
      BEGIN
        SELECT RAISE(ABORT, 'forced audit failure');
      END
    `);

    const failed = admin.authorizeAgent({
      canonicalConversationId: registered.canonicalConversationId,
      confirm: true,
      expectedGeneration: 0,
      nativeSessionId,
      operatorReference: 'terminal:operator-approval-1',
      profileKey: 'default',
      provider: 'codex',
      stationId: station.id,
    });

    expect(failed.isErr()).toBe(true);
    if (failed.isErr()) {
      expect(failed.error).toBeInstanceOf(InternalError);
    }
    expect(
      identity.currentBinding(registered.canonicalConversationId).unwrap()
    ).toBe(null);
    expect(
      admin
        .listAuthorizationEvidence(registered.canonicalConversationId)
        .unwrap()
    ).toEqual([]);
    identity.close();
  });
});
