import { randomUUID } from 'node:crypto';

import { authorizeAgent, registerAgent } from '../src/admin/store.js';
import type { IdentityStore } from '../src/store/identity/store.js';

export const TEST_REX_SERVER = 'unix:///tmp/dispatch-test-rex.sock';

/** A random UUID in the version-7 shape the Codex queue accepts as a thread id. */
export const codexThreadId = (): string =>
  randomUUID()
    .replace(/^(.{14})./, '$17')
    .replace(/^(.{19})./, '$1a');

export interface TestAgent {
  readonly id: string;
  readonly nativeSessionId: string;
}

export const registerTestAgent = (
  identity: IdentityStore,
  hostId: string,
  options: Readonly<{
    blockId?: string;
    manage?: boolean;
    provider?: 'claude' | 'codex';
  }> = {}
): TestAgent => {
  const nativeSessionId = codexThreadId();
  const provider = options.provider ?? 'codex';
  const registered = registerAgent(identity, {
    hostId,
    nativeSessionId,
    profileKey: 'default',
    provider,
  }).unwrap();
  if (options.manage === true) {
    authorizeAgent(identity, {
      canonicalConversationId: registered.canonicalConversationId,
      confirm: true,
      expectedGeneration: 0,
      hostId,
      nativeSessionId,
      operatorReference: 'test-operator',
      profileKey: 'default',
      provider,
      ...(options.blockId === undefined
        ? {}
        : {
            rexBlockId: options.blockId,
            rexInstanceId: 'inst-1',
            rexServer: TEST_REX_SERVER,
            rexSessionId: 'session:1',
          }),
    }).unwrap();
  }
  return { id: registered.canonicalConversationId, nativeSessionId };
};
