import { describe, expect, test } from 'bun:test';

import { executeTrail, validateInput } from '@ontrails/core';

import type {
  AgentRegistrationInput,
  AuthorizeAgentInput,
} from '../src/admin/types.js';
import { identityStoreResource } from '../src/services/identity.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { agentAuthorize, agentRegister } from '../src/trails/agent-admin.js';
import { operatorPermit } from './operator-permit-fixture.js';
import { dispatchScopes } from '../src/permits.js';

const nativeSessionId = '018f1f04-95d1-7b31-b90f-fdfb913ad650';

describe('agent admin trails', () => {
  test('declares public write contracts using only the identity resource', () => {
    expect(agentRegister.id).toBe('agent.register');
    expect(agentAuthorize.id).toBe('agent.authorize');
    expect(agentRegister.intent).toBe('write');
    expect(agentAuthorize.intent).toBe('write');
    expect(agentRegister.permit).toEqual({
      scopes: [dispatchScopes.admin],
    });
    expect(agentAuthorize.permit).toEqual({
      scopes: [dispatchScopes.admin],
    });
    expect(agentRegister.resources).toEqual([identityStoreResource]);
    expect(agentAuthorize.resources).toEqual([identityStoreResource]);
  });

  test('registers observe-only and authorizes manage through explicit inputs', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    const host = identity.ensureHost({ name: 'Studio' }).unwrap();
    const resources = { [identityStoreResource.id]: identity };
    const registrationInput: AgentRegistrationInput = {
      alias: 'reviewer',
      hostId: host.id,
      nativeSessionId,
      profileKey: 'default',
      provider: 'codex',
    };
    const registered = await executeTrail(agentRegister, registrationInput, {
      ctx: { permit: operatorPermit },
      resources,
    });
    expect(registered.isOk()).toBe(true);
    if (registered.isErr()) {
      return;
    }
    const registration = agentRegister.output?.parse(registered.value);
    expect(registration?.authority).toBe('observe');
    expect(
      identity
        .currentBinding(registration?.canonicalConversationId ?? '')
        .unwrap()
    ).toBe(null);

    const authorizationInput = {
      canonicalConversationId: registration?.canonicalConversationId ?? '',
      confirm: true,
      expectedGeneration: 0,
      hostId: host.id,
      nativeSessionId,
      operatorReference: 'terminal:operator-approval-1',
      profileKey: 'default',
      provider: 'codex',
    } satisfies AuthorizeAgentInput;
    const authorized = await executeTrail(agentAuthorize, authorizationInput, {
      ctx: { permit: operatorPermit },
      resources,
    });
    expect(authorized.isOk()).toBe(true);
    if (authorized.isOk()) {
      const evidence = agentAuthorize.output?.parse(authorized.value);
      expect(evidence?.binding.authority).toBe('manage');
      expect(evidence?.currentAssociationProvesLiveness).toBe(false);
    }
    identity.close();
  });

  test('rejects false confirmation at the authored schema boundary', () => {
    const validated = validateInput(agentAuthorize.input, {
      canonicalConversationId: `rs_${'0'.repeat(25)}1`,
      confirm: false,
      expectedGeneration: 0,
      hostId: `ho_${'0'.repeat(25)}1`,
      nativeSessionId,
      operatorReference: 'terminal:operator-approval-1',
      profileKey: 'default',
      provider: 'codex',
    });

    expect(validated.isErr()).toBe(true);
  });

  test('matches the identity store alias grammar at the authored boundary', () => {
    const input = {
      hostId: `ho_${'0'.repeat(25)}1`,
      nativeSessionId,
      profileKey: 'default',
      provider: 'codex',
    };

    expect(
      agentRegister.input.safeParse({ ...input, alias: 'a'.repeat(81) }).success
    ).toBe(false);
    expect(
      agentRegister.input.safeParse({ ...input, alias: 'rs_reserved' }).success
    ).toBe(false);
    expect(
      agentRegister.input.safeParse({ ...input, alias: 'invalid alias!' })
        .success
    ).toBe(false);
    expect(
      agentRegister.input.safeParse({ ...input, alias: `@${'a'.repeat(80)}` })
        .success
    ).toBe(true);
  });

  test('documents every operator input and uses missing-identity examples', () => {
    const registerShape = agentRegister.input.shape;
    const authorizeShape = agentAuthorize.input.shape;

    for (const field of Object.values(registerShape)) {
      expect(field.description?.length).toBeGreaterThan(0);
    }
    for (const field of Object.values(authorizeShape)) {
      expect(field.description?.length).toBeGreaterThan(0);
    }
    expect(agentRegister.examples?.[0]?.error).toBe('NotFoundError');
    expect(agentAuthorize.examples?.[0]?.error).toBe('NotFoundError');
  });
});
