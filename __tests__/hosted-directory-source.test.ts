import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { createStationControl } from '../src/hosted/station-control.js';
import { hostIdentitySchema } from '../src/hosted/host-auth.js';
import { directorySnapshotSchema } from '../src/hosted/directory.js';
import { createStudioDirectorySource } from '../src/hosted/directory-source.js';
import { openIdentityStore } from '../src/store/identity/store.js';

test('source exports only explicitly granted current managed routes and persists sequence across restart', () => {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-directory-'));
  const path = join(root, 'identity.sqlite');
  let identity = openIdentityStore(path).unwrap();
  try {
    const host = identity.ensureHost({ name: 'Studio' }).unwrap();
    const nativeKey = {
      hostId: host.id,
      nativeConversationId: 'native-private',
      profileKey: 'default',
      provider: 'codex' as const,
    };
    const { conversation } = identity.registerConversation(nativeKey).unwrap();
    identity
      .bindRuntime({
        ...nativeKey,
        authority: 'observe',
        conversationId: conversation.id,
        expectedGeneration: 0,
      })
      .unwrap();
    const config = {
      contractHash: 'b'.repeat(64),
      hostId: host.id,
      incarnation: 'boot',
      tenantId: 'tenant',
    };
    let source = createStudioDirectorySource(identity, config);
    const grant = {
      actorId: 'actor',
      conversationId: conversation.id,
      expectedGeneration: 1,
      grantId: 'grant',
      label: 'Selected worker',
      operatorReference: 'approved-test',
    };
    expect(() => source.enroll(grant)).toThrow('directory_target_unavailable');
    identity
      .bindRuntime({
        ...nativeKey,
        authority: 'manage',
        conversationId: conversation.id,
        expectedGeneration: 1,
      })
      .unwrap();
    source.enroll({ ...grant, expectedGeneration: 2 });
    expect(source.preview()).toEqual({
      active: 1,
      enrolled: 1,
      omitted: 0,
      relinkRequired: 0,
    });
    const first = source.publish(1000);
    expect(first.sequence).toBe(1);
    expect(first.entries).toHaveLength(1);
    const enrolledIdentity = identity;
    const control = new Database(':memory:');
    try {
      for (const field of ['hostId', 'incarnation', 'tenantId'] as const) {
        const padded = {
          hostId: config.hostId,
          incarnation: config.incarnation,
          tenantId: config.tenantId,
          [field]: `${config[field]} `,
        };
        expect(() =>
          createStudioDirectorySource(enrolledIdentity, {
            ...config,
            ...padded,
          })
        ).toThrow();
        expect(() =>
          createStationControl(control, {
            gatewayOrigin: 'https://fixture.example.test',
            host: padded,
          })
        ).toThrow();
        expect(hostIdentitySchema.safeParse(padded).success).toBe(false);
        expect(
          directorySnapshotSchema.safeParse({ ...first, ...padded }).success
        ).toBe(false);
      }
      expect(() =>
        source.revoke({
          actorId: grant.actorId,
          conversationId: grant.conversationId,
          grantId: `${grant.grantId} `,
          operatorReference: 'padded',
        })
      ).toThrow();
      expect(
        control
          .query("SELECT name FROM sqlite_master WHERE name='hosted_ingress'")
          .get()
      ).toBeNull();
    } finally {
      control.close();
    }
    const replacement = createStudioDirectorySource(identity, {
      ...config,
      incarnation: 'replacement',
    });
    expect(replacement.publish(1001).entries).toEqual([]);
    replacement.enroll({ ...grant, expectedGeneration: 2 });
    const renewed = replacement.publish(1002);
    expect(renewed.entries[0]?.routeFingerprint).not.toBe(
      first.entries[0]?.routeFingerprint
    );
    replacement.revoke({
      actorId: grant.actorId,
      conversationId: grant.conversationId,
      grantId: grant.grantId,
      operatorReference: 'revoke-replacement',
    });
    expect(replacement.publish(1003).entries).toEqual([]);
    expect(JSON.stringify(first)).not.toContain('native-private');
    const [route] = first.entries;
    if (!route) {
      throw new Error('Expected enrolled route');
    }
    expect(
      source.resolveLocalTarget(
        { actorId: 'actor', grantId: 'grant', tenantId: 'tenant' },
        conversation.id,
        2,
        route.routeFingerprint
      ).nativeConversationId
    ).toBe('native-private');
    expect(() =>
      source.resolveLocalTarget(
        { actorId: 'other', grantId: 'grant', tenantId: 'tenant' },
        conversation.id,
        2,
        route.routeFingerprint
      )
    ).toThrow('directory_target_unavailable');
    identity.close();
    identity = openIdentityStore(path).unwrap();
    source = createStudioDirectorySource(identity, config);
    const second = source.publish(2000);
    expect(second.sequence).toBe(first.sequence + 1);
    expect(second.entries[0]?.routeFingerprint).toBe(route.routeFingerprint);
    identity
      .bindRuntime({
        ...nativeKey,
        authority: 'manage',
        conversationId: conversation.id,
        expectedGeneration: 2,
        renewGeneration: true,
      })
      .unwrap();
    expect(source.preview()).toEqual({
      active: 0,
      enrolled: 1,
      omitted: 1,
      relinkRequired: 0,
    });
    expect(source.publish(3000).entries).toEqual([]);
    expect(() =>
      source.resolveLocalTarget(
        { actorId: 'actor', grantId: 'grant', tenantId: 'tenant' },
        conversation.id,
        2,
        route.routeFingerprint
      )
    ).toThrow('directory_target_unavailable');
    source.enroll({ ...grant, expectedGeneration: 3 });
    expect(source.publish(4000).entries).toHaveLength(1);
    source.revoke({
      actorId: 'actor',
      conversationId: conversation.id,
      grantId: 'grant',
      operatorReference: 'revoke-test',
    });
    expect(source.preview().enrolled).toBe(0);
    expect(source.publish(5000).entries).toEqual([]);
  } finally {
    identity.close();
    rmSync(root, { force: true, recursive: true });
  }
});
