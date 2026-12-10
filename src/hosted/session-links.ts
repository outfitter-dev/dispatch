import type { Database } from 'bun:sqlite';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';

export interface HostedLinkPrincipal {
  tenantId: string;
  grantId: string;
  actorId: string;
}

export interface HostedLinkTarget {
  state: 'active' | 'relink_required';
  conversationId: string;
  nativeSessionId: string;
  bindingGeneration: number;
}

interface LinkDependencies {
  /** Must enforce the current principal's grant and return only active enrolled targets. */
  resolveTarget: (
    principal: HostedLinkPrincipal,
    conversationId: string
  ) => HostedLinkTarget;
  /** Deliver only to the frozen target. An exception means the outcome is unknown. */
  deliverChallenge: (target: HostedLinkTarget, code: string) => Promise<void>;
  clock?: () => number;
}

interface LinkRow {
  id: string;
  caller: string;
  conversation: string;
  native: string;
  generation: number;
  challenge: string;
  expires: number;
  delivery: string;
  consumed: number;
  capability: string | null;
  capability_expires: number | null;
}

const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const challengeLifetime = 300_000;
const capabilityLifetime = 3_600_000;

/** Uses the caller's private database. Authenticate and check grant revocation before every call. */
export const createHostedSessionLinks = (
  database: Database,
  dependencies: LinkDependencies
) => {
  database.run(
    `CREATE TABLE IF NOT EXISTS hosted_link_settings (id INTEGER PRIMARY KEY CHECK (id = 1), salt TEXT NOT NULL) STRICT`
  );
  database.run(
    'INSERT OR IGNORE INTO hosted_link_settings (id, salt) VALUES (1, ?)',
    [randomBytes(32).toString('hex')]
  );
  database.run(`CREATE TABLE IF NOT EXISTS hosted_session_links (
    id TEXT PRIMARY KEY, caller TEXT NOT NULL, conversation TEXT NOT NULL,
    native TEXT NOT NULL, generation INTEGER NOT NULL, challenge TEXT NOT NULL UNIQUE,
    expires INTEGER NOT NULL, delivery TEXT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0,
    capability TEXT UNIQUE, capability_expires INTEGER
  ) STRICT`);
  const settings = database
    .query<{ salt: string }, []>(
      'SELECT salt FROM hosted_link_settings WHERE id = 1'
    )
    .get();
  if (!settings) {
    throw new Error('link_settings_unavailable');
  }
  const { salt } = settings;
  const clock = dependencies.clock ?? Date.now;
  const caller = (principal: HostedLinkPrincipal, marker: string) => {
    if (
      ![principal.tenantId, principal.grantId, principal.actorId, marker].every(
        (value) => value.trim() && value.length <= 1024
      )
    ) {
      throw new Error('invalid_caller');
    }
    return createHmac('sha256', salt)
      .update(
        JSON.stringify([
          principal.tenantId,
          principal.grantId,
          principal.actorId,
          marker,
        ])
      )
      .digest('hex');
  };
  const currentTarget = (principal: HostedLinkPrincipal, row: LinkRow) => {
    const target = dependencies.resolveTarget(principal, row.conversation);
    if (
      target.state !== 'active' ||
      target.conversationId !== row.conversation ||
      target.nativeSessionId !== row.native ||
      target.bindingGeneration !== row.generation
    ) {
      throw new Error('relink_required');
    }
    return target;
  };
  const pending = database.query<LinkRow, [string, number]>(
    'SELECT * FROM hosted_session_links WHERE caller = ? AND consumed = 0 AND expires > ? ORDER BY rowid DESC LIMIT 1'
  );
  const getChallenge = database.query<LinkRow, [string]>(
    'SELECT * FROM hosted_session_links WHERE challenge = ?'
  );
  const getCapability = database.query<LinkRow, [string, string]>(
    'SELECT * FROM hosted_session_links WHERE caller = ? AND capability = ?'
  );
  const reserve = database.transaction(
    (
      principal: HostedLinkPrincipal,
      marker: string,
      target: HostedLinkTarget,
      code: string
    ) => {
      const key = caller(principal, marker);
      const existing = pending.get(key, clock());
      if (existing) {
        if (existing.conversation !== target.conversationId) {
          throw new Error('link_pending');
        }
        return { delivery: existing.delivery, fresh: false, id: existing.id };
      }
      const id = randomUUID();
      database.run(
        'INSERT INTO hosted_session_links (id, caller, conversation, native, generation, challenge, expires, delivery) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [
          id,
          key,
          target.conversationId,
          target.nativeSessionId,
          target.bindingGeneration,
          digest(code),
          clock() + challengeLifetime,
          'submitting',
        ]
      );
      return { delivery: 'submitting', fresh: true, id };
    }
  );
  const confirm = database.transaction(
    (principal: HostedLinkPrincipal, marker: string, code: string) => {
      const row = getChallenge.get(digest(code));
      if (!row || row.caller !== caller(principal, marker)) {
        throw new Error('wrong_caller');
      }
      if (row.consumed) {
        throw new Error('challenge_consumed');
      }
      if (row.expires <= clock()) {
        throw new Error('challenge_expired');
      }
      const target = currentTarget(principal, row);
      const capability = randomBytes(32).toString('base64url');
      // A new link invalidates prior capabilities for this caller atomically.
      database.run(
        'UPDATE hosted_session_links SET capability = NULL WHERE caller = ?',
        [row.caller]
      );
      database.run(
        'UPDATE hosted_session_links SET consumed = 1, capability = ?, capability_expires = ? WHERE id = ?',
        [digest(capability), clock() + capabilityLifetime, row.id]
      );
      return { capability, expiresAt: clock() + capabilityLifetime, target };
    }
  );
  const authorize = (
    principal: HostedLinkPrincipal,
    marker: string,
    capability: string
  ) => {
    const row = getCapability.get(
      caller(principal, marker),
      digest(capability)
    );
    if (!row || !row.capability_expires || row.capability_expires <= clock()) {
      throw new Error('unlinked_session');
    }
    return { row, target: currentTarget(principal, row) };
  };
  const renew = database.transaction(
    (principal: HostedLinkPrincipal, marker: string, capability: string) => {
      const { row } = authorize(principal, marker, capability);
      const expiresAt = clock() + capabilityLifetime;
      database.run(
        'UPDATE hosted_session_links SET capability_expires = ? WHERE id = ?',
        [expiresAt, row.id]
      );
      return { expiresAt };
    }
  );
  return {
    authorize(
      principal: HostedLinkPrincipal,
      marker: string,
      capability: string
    ) {
      return authorize(principal, marker, capability).target;
    },
    async begin(
      principal: HostedLinkPrincipal,
      marker: string,
      conversationId: string
    ) {
      const target = {
        ...dependencies.resolveTarget(principal, conversationId),
      };
      if (
        target.state !== 'active' ||
        target.conversationId !== conversationId ||
        !target.nativeSessionId ||
        !Number.isSafeInteger(target.bindingGeneration) ||
        target.bindingGeneration < 1
      ) {
        throw new Error('invalid_target');
      }
      const code = randomBytes(32).toString('base64url');
      const entry = reserve.immediate(principal, marker, target, code);
      if (!entry.fresh) {
        return { delivery: entry.delivery, id: entry.id };
      }
      let delivery = 'accepted';
      try {
        await dependencies.deliverChallenge(target, code);
      } catch {
        delivery = 'unknown';
      }
      database.run(
        'UPDATE hosted_session_links SET delivery = ? WHERE id = ?',
        [delivery, entry.id]
      );
      return { delivery, id: entry.id };
    },
    confirm: confirm.immediate,
    renew: renew.immediate,
  };
};
