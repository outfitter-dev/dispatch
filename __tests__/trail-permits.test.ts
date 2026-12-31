import { describe, expect, test } from 'bun:test';

import { app } from '../src/app.js';
import { operatorHttpMcpAllowlist } from '../src/mcp-boundary.js';
import {
  allDispatchScopes,
  dispatchScopes,
  localOperatorPermit,
} from '../src/permits.js';

const expectedScopes: Readonly<Record<string, string>> = {
  'agent.archive': dispatchScopes.runtime,
  'agent.authorize': dispatchScopes.admin,
  'agent.list': dispatchScopes.read,
  'agent.register': dispatchScopes.admin,
  'agent.show': dispatchScopes.read,
  'agent.unarchive': dispatchScopes.runtime,
  'attempt.reconcile': dispatchScopes.message,
  'attempt.retry-allow': dispatchScopes.message,
  'attempt.show': dispatchScopes.read,
  'event.list': dispatchScopes.read,
  'event.wait': dispatchScopes.read,
  'history.index': dispatchScopes.admin,
  'history.query': dispatchScopes.read,
  'host.ensure': dispatchScopes.admin,
  'inbox.list': dispatchScopes.read,
  'message.ack': dispatchScopes.message,
  'message.attempts': dispatchScopes.read,
  'message.deliver': dispatchScopes.message,
  'message.read': dispatchScopes.message,
  'message.reply': dispatchScopes.message,
  'message.send': dispatchScopes.message,
  'message.show': dispatchScopes.read,
  'observation.import': dispatchScopes.runtime,
  'runtime.agent.attach': dispatchScopes.runtime,
  'runtime.agent.detach': dispatchScopes.runtime,
  'runtime.agent.focus': dispatchScopes.runtime,
  'runtime.agent.launch': dispatchScopes.runtime,
  'runtime.agent.output': dispatchScopes.read,
  'runtime.agent.start': dispatchScopes.runtime,
  'runtime.agent.stop': dispatchScopes.runtime,
  'runtime.antigravity.launch': dispatchScopes.runtime,
  'runtime.antigravity.status': dispatchScopes.read,
  'runtime.claude-project.enroll': dispatchScopes.admin,
  'runtime.claude-project.show': dispatchScopes.read,
  'runtime.workspace.activity': dispatchScopes.read,
  'runtime.workspace.ensure': dispatchScopes.runtime,
  'runtime.workspace.jump': dispatchScopes.runtime,
  'runtime.workspace.reconcile': dispatchScopes.runtime,
  'session.notify': dispatchScopes.runtime,
  'system.status': dispatchScopes.read,
  'system.update': dispatchScopes.admin,
  'system.usage': dispatchScopes.read,
  'system.versions': dispatchScopes.read,
};

const scopesOf = (id: string): readonly string[] => {
  const permit = app.get(id)?.permit;
  return permit === undefined || permit === 'public' ? [] : permit.scopes;
};

describe('local trail permits', () => {
  test('every local trail declares exactly its expected scope', () => {
    const ids = app.list().map((trail) => trail.id);
    expect(ids.toSorted()).toEqual(Object.keys(expectedScopes).toSorted());
    for (const [id, scope] of Object.entries(expectedScopes)) {
      expect(scopesOf(id)).toEqual([scope]);
    }
  });

  test('read-intent trails need only the read scope', () => {
    for (const trail of app.list()) {
      if (trail.intent === 'read') {
        expect(scopesOf(trail.id)).toEqual([dispatchScopes.read]);
      }
    }
  });

  test('the local operator permit satisfies every local trail', () => {
    const held = new Set(localOperatorPermit('dispatch-cli').scopes);
    expect([...held].toSorted()).toEqual([...allDispatchScopes].toSorted());
    for (const trail of app.list()) {
      for (const scope of scopesOf(trail.id)) {
        expect(held.has(scope)).toBe(true);
      }
    }
  });

  test('local scopes never satisfy a hosted scope', () => {
    for (const scope of allDispatchScopes) {
      expect(scope.startsWith('dispatch:local:')).toBe(true);
    }
  });

  test('operator HTTP MCP tools are covered by the local permit', () => {
    const held = new Set(localOperatorPermit('operator-http-mcp').scopes);
    for (const id of operatorHttpMcpAllowlist) {
      expect(scopesOf(id).every((scope) => held.has(scope))).toBe(true);
    }
  });
});
