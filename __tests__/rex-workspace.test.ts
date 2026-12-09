import { expect, test } from 'bun:test';

import { createRexWorkspaceClient } from '../src/runtime/rex-client.js';
import { ensureRexWorkspace } from '../src/runtime/rex-workspace.js';
import type { RexWorkspaceClient } from '../src/runtime/rex-workspace.js';
import { openIdentityStore } from '../src/store/identity/store.js';

const server = 'unix:///tmp/rex.sock';
const host = { name: 'local', server, sessionLabel: 'dispatch' };

const fakeRex = () => {
  const sessions: { id: string; label: string }[] = [];
  let instance = 'instance-one';
  let creations = 0;
  const client: RexWorkspaceClient = {
    create: (label, expectedInstance) => {
      if (instance !== expectedInstance) {
        return null;
      }
      creations += 1;
      const session = { id: 'session:owned', label };
      sessions.push(session);
      return {
        id: session.id,
        starterBlockId: 'block:owned',
        starterWindowId: 'window:owned',
      };
    },
    instance: () => instance,
    sessions: () => sessions,
  };
  return {
    client,
    creations: () => creations,
    restart: () => {
      instance = 'instance-two';
    },
    sessions,
  };
};

test('reuses the exact recorded session and holds after the Rex instance changes', () => {
  const store = openIdentityStore(':memory:').unwrap();
  try {
    const rex = fakeRex();
    const first = ensureRexWorkspace(store, host, rex.client).unwrap();
    const second = ensureRexWorkspace(store, host, rex.client).unwrap();
    expect(first).toMatchObject({
      created: true,
      instanceId: 'instance-one',
      sessionId: 'session:owned',
      starterBlockId: 'block:owned',
      starterWindowId: 'window:owned',
    });
    expect(second).toEqual({ ...first, created: false });
    rex.restart();
    expect(ensureRexWorkspace(store, host, rex.client).isErr()).toBe(true);
    expect(rex.creations()).toBe(1);
  } finally {
    store.close();
  }
});

test('does not adopt a matching session label or retry an ambiguous creation', () => {
  const store = openIdentityStore(':memory:').unwrap();
  try {
    const rex = fakeRex();
    rex.sessions.push({ id: 'session:user', label: 'dispatch' });
    expect(ensureRexWorkspace(store, host, rex.client).isErr()).toBe(true);
    expect(rex.creations()).toBe(0);
    rex.sessions.pop();
    const interrupted: RexWorkspaceClient = {
      ...rex.client,
      create: (label, expectedInstance) => {
        rex.client.create(label, expectedInstance);
        throw new Error('lost creation response');
      },
    };
    expect(ensureRexWorkspace(store, host, interrupted).isErr()).toBe(true);
    expect(ensureRexWorkspace(store, host, rex.client).isErr()).toBe(true);
    expect(rex.creations()).toBe(1);
  } finally {
    store.close();
  }
});

test('reserves the workspace before calling Rex', () => {
  const store = openIdentityStore(':memory:').unwrap();
  try {
    const rex = fakeRex();
    const competing: RexWorkspaceClient = {
      ...rex.client,
      create: (label, expectedInstance) => {
        expect(ensureRexWorkspace(store, host, rex.client).isErr()).toBe(true);
        return rex.client.create(label, expectedInstance);
      },
    };
    expect(ensureRexWorkspace(store, host, competing).isOk()).toBe(true);
    expect(rex.creations()).toBe(1);
  } finally {
    store.close();
  }
});

test('does not create a session if Rex is replaced before the mutation', () => {
  const store = openIdentityStore(':memory:').unwrap();
  try {
    const rex = fakeRex();
    const replaced: RexWorkspaceClient = {
      ...rex.client,
      create: (label, expectedInstance) => {
        rex.restart();
        return rex.client.create(label, expectedInstance);
      },
    };
    expect(ensureRexWorkspace(store, host, replaced).isErr()).toBe(true);
    expect(rex.creations()).toBe(0);
    expect(rex.sessions).toEqual([]);
    expect(ensureRexWorkspace(store, host, rex.client).isOk()).toBe(true);
    expect(rex.creations()).toBe(1);
  } finally {
    store.close();
  }
});

test('createRexWorkspaceClient defaults starterCommand to /usr/bin/true and supports custom TUI starter commands', () => {
  const seenCommands: unknown[] = [];
  const makeInvoke = () => (args: string[]) => {
    const argsIndex = args.indexOf('--args');
    if (argsIndex !== -1) {
      const payload = JSON.parse(args[argsIndex + 1] ?? '{}') as {
        starter_command?: unknown;
      };
      seenCommands.push(payload.starter_command);
    }
    return {
      initial_windows: [
        { block_ids: ['block:starter'], window_id: 'window:starter' },
      ],
      session_id: 'session:owned',
    };
  };

  const defaultClient = createRexWorkspaceClient(server, {
    invoke: makeInvoke(),
  });
  defaultClient.create('dispatch', 'instance-one');

  const customCommand = ['/opt/homebrew/bin/bun', '/repo/bin/tui.ts'];
  const tuiClient = createRexWorkspaceClient(server, {
    invoke: makeInvoke(),
    starterCommand: customCommand,
  });
  tuiClient.create('dispatch', 'instance-one');

  expect(seenCommands).toEqual([['/usr/bin/true'], customCommand]);
  expect(() =>
    createRexWorkspaceClient(server, { starterCommand: [] })
  ).toThrow();
  expect(() =>
    createRexWorkspaceClient(server, { starterCommand: ['bad\0arg'] })
  ).toThrow();
});
