import { describe, expect, test } from 'bun:test';

import { run, ValidationError } from '@ontrails/core';
import { z } from 'zod';

import { app } from '../src/app.js';
import {
  agentListOutputSchema,
  agentShowOutputSchema,
  eventListOutputSchema,
} from '../src/inspection/schemas.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import type {
  IdentityIdKind,
  IdentityStoreDependencies,
  NativeKey,
} from '../src/store/identity/types.js';
import { ObservationStore } from '../src/store/observations/store.js';
import type { NativeObservationEnvelope } from '../src/store/observations/types.js';
import { operatorPermit } from './operator-permit-fixture.js';

const ids = (): Record<IdentityIdKind, string[]> => ({
  ho: ['ho_00000000000000000000000001'],
  rs: [
    'rs_00000000000000000000000001',
    'rs_00000000000000000000000002',
    'rs_00000000000000000000000003',
    'rs_00000000000000000000000004',
  ],
});

const setup = () => {
  let now = '2026-10-26T22:00:00.000Z';
  const remaining = ids();
  const dependencies: IdentityStoreDependencies = {
    clock: () => now,
    idGenerator: (kind) => {
      const id = remaining[kind].shift();
      if (id === undefined) {
        throw new Error(`No ${kind} ID remains`);
      }
      return id;
    },
  };
  const identity = openIdentityStore(':memory:', dependencies).unwrap();
  const observations = new ObservationStore(identity, {
    clock: () => now,
    staleAfterMs: 60_000,
  });
  const host = identity.ensureHost({ name: 'Studio' }).unwrap();
  return {
    host,
    identity,
    observations,
    options: {
      ctx: { permit: operatorPermit },
      resources: { 'store.identity': identity },
    },
    setNow: (value: string) => {
      now = value;
    },
  };
};

const key = (hostId: string, nativeConversationId: string): NativeKey => ({
  hostId,
  nativeConversationId,
  profileKey: 'default',
  provider: 'codex',
});

const envelope = (
  eventName: string,
  capturedAt: string,
  sessionId: string
): NativeObservationEnvelope => ({
  captured_at: capturedAt,
  hook_event_name: eventName,
  schema_version: 1,
  session_id: sessionId,
  source: 'codex',
});

describe('public inspection reads', () => {
  test('returns exact native and radio-test binding metadata without implying delivery', async () => {
    const { identity, observations, options, host } = setup();
    try {
      const nativeKey = key(host.id, 'native-radio-test');
      const { conversation } = identity
        .registerConversation(nativeKey)
        .unwrap();
      identity
        .bindRuntime({
          ...nativeKey,
          conversationId: conversation.id,
          expectedGeneration: 0,
          processPid: 4242,
          rexBlockId: 'block-reviewer',
          rexInstanceId: 'instance-studio',
          rexServer: 'studio-rex',
          rexSessionId: 'radio-test',
        })
        .unwrap();
      observations
        .recordNativeObservation({
          envelope: envelope(
            'SessionStart',
            '2026-10-26T22:00:00.000Z',
            nativeKey.nativeConversationId
          ),
          nativeKey,
        })
        .unwrap();

      const shown = await run(
        app,
        'agent.show',
        { id: conversation.id },
        options
      );
      expect(shown.isOk()).toBe(true);
      if (shown.isOk()) {
        const value = agentShowOutputSchema.parse(shown.value);
        expect(value.agent).toMatchObject({
          capabilities: {
            delivery: {
              readiness: 'requires-preflight',
              requiresManage: true,
              route: 'codex-queue',
              scope: 'local-default-profile',
            },
            inspection: true,
          },
          id: conversation.id,
          nativeKeys: [
            {
              nativeConversationId: 'native-radio-test',
              profileKey: 'default',
            },
          ],
          nativeKeysTruncated: false,
          observationAvailability: 'available',
          runtimeBinding: {
            authority: 'observe',
            generation: 1,
            rexBlockId: 'block-reviewer',
            rexServer: 'studio-rex',
            rexSessionId: 'radio-test',
          },
          runtimeBindingAvailability: 'persisted-unverified',
        });
        expect(value.agent.observation?.task).toEqual({ state: 'unknown' });
      }
    } finally {
      identity.close();
    }
  });

  test('distinguishes an absent projection and pages a stable bounded inventory', async () => {
    const { identity, options, setNow, host } = setup();
    try {
      const first = identity
        .registerConversation(key(host.id, 'native-1'))
        .unwrap().conversation;
      setNow('2026-10-26T22:00:01.000Z');
      const second = identity
        .registerConversation(key(host.id, 'native-2'))
        .unwrap().conversation;
      const pageOne = await run(app, 'agent.list', { limit: 1 }, options);
      expect(pageOne.isOk()).toBe(true);
      if (pageOne.isErr()) {
        return;
      }
      const firstValue = agentListOutputSchema.parse(pageOne.value);
      expect(firstValue.agents.map((agent) => agent.id)).toEqual([first.id]);
      expect(firstValue.nextCursor).not.toBeNull();

      setNow('2026-10-26T22:00:00.500Z');
      identity.registerConversation(key(host.id, 'native-3')).unwrap();
      const pageTwo = await run(
        app,
        'agent.list',
        { cursor: firstValue.nextCursor, limit: 1 },
        options
      );
      expect(pageTwo.isOk()).toBe(true);
      if (pageTwo.isOk()) {
        const value = agentListOutputSchema.parse(pageTwo.value);
        expect(value.agents.map((agent) => agent.id)).toEqual([second.id]);
        expect(value.agents[0]).toMatchObject({
          capabilities: {
            delivery: {
              readiness: 'requires-preflight',
              requiresManage: true,
              route: 'codex-queue',
              scope: 'local-default-profile',
            },
          },
          observation: null,
          observationAvailability: 'absent',
          runtimeBindingAvailability: 'absent',
        });
        expect(value.nextCursor).toBeNull();
      }
    } finally {
      identity.close();
    }
  });

  test('keeps a managed binding subject to delivery preflight', async () => {
    const { identity, options, host } = setup();
    try {
      const nativeKey: NativeKey = {
        hostId: host.id,
        nativeConversationId: 'native-managed',
        profileKey: 'default',
        provider: 'claude',
      };
      const { conversation } = identity
        .registerConversation(nativeKey)
        .unwrap();
      identity
        .bindRuntime({
          ...nativeKey,
          authority: 'manage',
          conversationId: conversation.id,
          expectedGeneration: 0,
          processPid: 5150,
          rexBlockId: 'block-managed',
          rexInstanceId: 'instance-studio',
          rexServer: 'studio-rex',
          rexSessionId: 'radio-test',
        })
        .unwrap();
      const shown = await run(
        app,
        'agent.show',
        { id: conversation.id },
        options
      );
      expect(shown.isOk()).toBe(true);
      if (shown.isOk()) {
        const value = agentShowOutputSchema.parse(shown.value);
        expect(value.agent).toMatchObject({
          capabilities: {
            delivery: {
              readiness: 'requires-preflight',
              requiresManage: true,
              route: 'experimental-claude-channel',
              scope: 'local-default-profile',
            },
          },
          runtimeBinding: { authority: 'manage' },
          runtimeBindingAvailability: 'persisted-unverified',
        });
      }
    } finally {
      identity.close();
    }
  });

  test('keeps an event cursor bound to one fixed agent snapshot', async () => {
    const { identity, observations, options, host } = setup();
    try {
      const firstKey = key(host.id, 'native-1');
      for (const [index, eventName] of [
        'SessionStart',
        'UserPromptSubmit',
        'Stop',
      ].entries()) {
        observations
          .recordNativeObservation({
            envelope: envelope(
              eventName,
              `2026-10-26T22:00:0${index}.000Z`,
              firstKey.nativeConversationId
            ),
            nativeKey: firstKey,
          })
          .unwrap();
      }
      const [conversation] = identity.listConversations().unwrap();
      expect(conversation).toBeDefined();
      if (conversation === undefined) {
        return;
      }
      const firstPage = await run(
        app,
        'event.list',
        { agentId: conversation.id, limit: 1 },
        options
      );
      expect(firstPage.isOk()).toBe(true);
      if (firstPage.isErr()) {
        return;
      }
      const firstValue = eventListOutputSchema.parse(firstPage.value);
      expect(firstValue.throughSequence).toBe(3);

      observations
        .recordNativeObservation({
          envelope: envelope(
            'PostToolUse',
            '2026-10-26T22:00:04.000Z',
            firstKey.nativeConversationId
          ),
          nativeKey: firstKey,
        })
        .unwrap();
      const remainder = await run(
        app,
        'event.list',
        {
          agentId: conversation.id,
          cursor: firstValue.nextCursor,
          limit: 200,
        },
        options
      );
      expect(remainder.isOk()).toBe(true);
      if (remainder.isOk()) {
        const value = eventListOutputSchema.parse(remainder.value);
        expect(value.events.map((event) => event.eventName)).toEqual([
          'UserPromptSubmit',
          'Stop',
        ]);
        expect(value.throughSequence).toBe(3);
      }

      const other = identity
        .registerConversation(key(host.id, 'native-2'))
        .unwrap().conversation;
      const wrongScope = await run(
        app,
        'event.list',
        {
          agentId: other.id,
          cursor: firstValue.nextCursor,
          limit: 1,
        },
        options
      );
      expect(wrongScope.isErr()).toBe(true);
      if (wrongScope.isErr()) {
        expect(wrongScope.error).toBeInstanceOf(ValidationError);
        expect(wrongScope.error.message).toContain(
          'restart from the first page'
        );
      }
    } finally {
      identity.close();
    }
  });

  test('rejects malformed cursors with explicit first-page recovery', async () => {
    const { identity, options, host } = setup();
    try {
      const result = await run(
        app,
        'agent.list',
        { cursor: 'not-a-valid-cursor', limit: 1 },
        options
      );
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error).toBeInstanceOf(ValidationError);
        expect(result.error.message).toContain('restart from the first page');
      }

      identity.registerConversation(key(host.id, 'native-1')).unwrap();
      identity.registerConversation(key(host.id, 'native-2')).unwrap();
      const first = await run(app, 'agent.list', { limit: 1 }, options);
      expect(first.isOk()).toBe(true);
      if (first.isErr()) {
        return;
      }
      const value = agentListOutputSchema.parse(first.value);
      const cursor = z
        .object({
          afterCreatedAt: z.string(),
          afterId: z.string(),
          scope: z.string(),
          snapshotRowId: z.number(),
          version: z.number(),
        })
        .parse(
          JSON.parse(
            Buffer.from(value.nextCursor ?? '', 'base64url').toString('utf-8')
          )
        );
      const forged = Buffer.from(
        JSON.stringify({ ...cursor, snapshotRowId: Number.MAX_SAFE_INTEGER }),
        'utf-8'
      ).toString('base64url');
      const future = await run(
        app,
        'agent.list',
        { cursor: forged, limit: 1 },
        options
      );
      expect(future.isErr()).toBe(true);
      if (future.isErr()) {
        expect(future.error).toBeInstanceOf(ValidationError);
        expect(future.error.message).toContain('restart from the first page');
      }
    } finally {
      identity.close();
    }
  });

  test('keeps first-page recovery in public errors for empty and overlong cursors', async () => {
    const { identity, options, host } = setup();
    try {
      const { conversation } = identity
        .registerConversation(key(host.id, 'native-lengths'))
        .unwrap();
      const overlong = 'x'.repeat(1025);
      const results = await Promise.all([
        run(app, 'agent.list', { cursor: '' }, options),
        run(app, 'agent.list', { cursor: overlong }, options),
        run(
          app,
          'event.list',
          { agentId: conversation.id, cursor: '' },
          options
        ),
        run(
          app,
          'event.list',
          { agentId: conversation.id, cursor: overlong },
          options
        ),
      ]);
      for (const result of results) {
        expect(result.isErr()).toBe(true);
        if (result.isErr()) {
          expect(result.error).toBeInstanceOf(ValidationError);
          expect(result.error.message).toContain('restart from the first page');
        }
      }
    } finally {
      identity.close();
    }
  });

  test('marks bounded native-key results when additional keys exist', async () => {
    const { identity, options, host } = setup();
    try {
      const { conversation } = identity
        .registerConversation(key(host.id, 'native-0'))
        .unwrap();
      for (let index = 1; index <= 20; index += 1) {
        identity.databaseConnection().run(
          `INSERT INTO native_keys(
             host_id, provider, profile_key, native_conversation_id,
             conversation_id, first_seen_at
           ) VALUES (?, 'codex', 'default', ?, ?, ?)`,
          [
            host.id,
            `native-${index}`,
            conversation.id,
            '2026-10-26T22:00:00.000Z',
          ]
        );
      }
      const shown = await run(
        app,
        'agent.show',
        { id: conversation.id },
        options
      );
      expect(shown.isOk()).toBe(true);
      if (shown.isOk()) {
        const value = agentShowOutputSchema.parse(shown.value);
        expect(value.agent.nativeKeys).toHaveLength(20);
        expect(value.agent.nativeKeysTruncated).toBe(true);
      }
    } finally {
      identity.close();
    }
  });
});
