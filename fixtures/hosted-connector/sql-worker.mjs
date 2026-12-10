import { durableObjectDatabase } from '../../src/hosted/sql.ts';
import { DurableObject } from 'cloudflare:workers';
import { createHostedSessionLinks } from '../../src/hosted/session-links.ts';
import { createHostedCorrespondence } from '../../src/hosted/correspondence.ts';

const principal = { actorId: 'actor', grantId: 'grant', tenantId: 'fixture' };
const host = { hostId: 'host', incarnation: 'one', tenantId: 'fixture' };
const target = {
  bindingGeneration: 1,
  contractHash: 'fixture-v1',
  hostId: 'host',
  hostIncarnation: 'one',
  id: 'local',
  routeFingerprint: 'a'.repeat(64),
};

const assertEqual = (actual, expected) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error('fixture_assertion_failed');
  }
};

const assertThrows = (work, expected) => {
  try {
    work();
  } catch (error) {
    if (expected && error.message !== expected) {
      throw error;
    }
    return error;
  }
  throw new Error('fixture_expected_failure');
};

export class SqlFixture extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.database = durableObjectDatabase(ctx.storage);
    this.instance = crypto.randomUUID();
    this.challenges = new Map();
    this.links = createHostedSessionLinks(this.database, {
      deliverChallenge: (destination, code) => {
        this.challenges.set(destination.conversationId, code);
        return Promise.resolve();
      },
      resolveTarget: (_caller, conversationId) => ({
        bindingGeneration: 1,
        conversationId,
        routeFingerprint: `route-${conversationId}`,
        state: 'active',
      }),
    });
    this.correspondence = createHostedCorrespondence({
      database: this.database,
      resolveSender: (caller, capability) =>
        this.links.authorize(caller, caller.sessionMarker, capability),
      resolveTarget: () => target,
    });
    this.database.run(
      'CREATE TABLE IF NOT EXISTS fixture_rows (scope TEXT, name TEXT, value INTEGER, PRIMARY KEY (scope,name)) STRICT'
    );
  }

  snapshot() {
    return {
      instance: this.instance,
      rows: this.database
        .query('SELECT scope,name,value FROM fixture_rows ORDER BY scope,name')
        .all(),
    };
  }

  exerciseSql() {
    const { database } = this;
    database.run('INSERT INTO fixture_rows VALUES (?,?,?)', [
      'one',
      'alpha',
      1,
    ]);
    database
      .query('INSERT INTO fixture_rows VALUES (?,?,?)')
      .run('two', 'alpha', 2);
    const select = database.query(
      'SELECT name,value FROM fixture_rows WHERE scope = ? AND name = ?'
    );
    assertEqual(select.get('one', 'alpha'), { name: 'alpha', value: 1 });
    assertEqual(select.all('two', 'alpha'), [{ name: 'alpha', value: 2 }]);
    assertEqual(select.get('missing', 'alpha'), null);
    const insert = database.query('INSERT INTO fixture_rows VALUES (?,?,?)');
    const commit = database.transaction((scope, value) => {
      insert.run(scope, 'committed', value);
      return value;
    });
    assertEqual(commit.immediate('one', 3), 3);
    const rollback = database.transaction((scope) => {
      insert.run(scope, 'rolled-back', 4);
      assertEqual(select.get(scope, 'rolled-back'), {
        name: 'rolled-back',
        value: 4,
      });
      insert.run(scope, 'alpha', 5);
    });
    const failure = assertThrows(() => rollback.immediate('one'));
    assertEqual(failure.message.includes('UNIQUE constraint failed'), true);
    assertEqual(select.get('one', 'rolled-back'), null);
    return this.snapshot();
  }

  async seedServices() {
    const records = [];
    for (const marker of ['A', 'B']) {
      const caller = { ...principal, sessionMarker: marker };
      await this.links.begin(principal, marker, `cloud-${marker}`);
      const code = this.challenges.get(`cloud-${marker}`);
      assertThrows(
        () => this.links.confirm(principal, `${marker}-other`, code),
        'wrong_caller'
      );
      let { capability } = this.links.confirm(principal, marker, code);
      assertThrows(
        () => this.links.confirm(principal, marker, code),
        'challenge_consumed'
      );
      if (marker === 'A') {
        const previousCapability = capability;
        const pending = await this.links.begin(
          principal,
          marker,
          `cloud-${marker}`,
          capability
        );
        const nextCode = this.challenges.get(`cloud-${marker}`);
        // Fail the second write only after confirmation cleared the old capability.
        this.database.run(`CREATE TRIGGER fixture_fail_link_confirmation
          BEFORE UPDATE OF consumed ON hosted_session_links
          WHEN NEW.consumed = 1 AND NOT EXISTS (
            SELECT 1 FROM hosted_session_links
            WHERE caller = NEW.caller AND conversation = NEW.conversation
              AND capability IS NOT NULL
          )
          BEGIN SELECT RAISE(ABORT, 'fixture_confirmation_failure'); END`);
        try {
          const failure = assertThrows(() =>
            this.links.confirm(principal, marker, nextCode)
          );
          assertEqual(
            failure.message.includes('fixture_confirmation_failure'),
            true
          );
          assertEqual(
            this.links.authorize(principal, marker, previousCapability)
              .conversationId,
            `cloud-${marker}`
          );
          assertEqual(
            this.database
              .query(
                'SELECT capability,consumed FROM hosted_session_links WHERE id = ?'
              )
              .get(pending.id),
            { capability: null, consumed: 0 }
          );
        } finally {
          this.database.run('DROP TRIGGER fixture_fail_link_confirmation');
        }
        ({ capability } = this.links.confirm(principal, marker, nextCode));
      }
      const request = {
        body: `synthetic-${marker}`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        operationKey: `operation-${marker}`,
        targetId: target.id,
      };
      const receipt = this.correspondence.admit(caller, capability, request);
      assertEqual(
        this.correspondence.admit(caller, capability, request).id,
        receipt.id
      );
      this.correspondence.reserve(host, receipt.id, target);
      this.correspondence.recordReceipt(host, receipt.id, {
        localMessageId: `message-${marker}`,
        receiptReference: `receipt-${marker}`,
        state: 'accepted',
      });
      this.correspondence.recordReply(host, receipt.id, {
        body: `answer-${marker}`,
        localReplyId: `reply-${marker}`,
        replyToLocalMessageId: `message-${marker}`,
      });
      records.push({ capability, id: receipt.id, marker, request });
    }
    return records;
  }

  resumeServices(records) {
    for (const record of records) {
      const caller = { ...principal, sessionMarker: record.marker };
      assertEqual(
        this.links.authorize(principal, record.marker, record.capability)
          .conversationId,
        `cloud-${record.marker}`
      );
      const receipt = this.correspondence.inspect(
        caller,
        record.capability,
        record.id
      );
      assertEqual(receipt.reply.body, `answer-${record.marker}`);
      assertEqual(
        this.correspondence.admit(caller, record.capability, record.request).id,
        record.id
      );
      const sibling = records.find((entry) => entry.marker !== record.marker);
      assertThrows(
        () =>
          this.correspondence.inspect(caller, record.capability, sibling.id),
        'operation_unavailable'
      );
      assertThrows(
        () =>
          this.links.authorize(principal, sibling.marker, record.capability),
        'unlinked_session'
      );
    }
    return { linked: records.length, replies: records.length };
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method === 'POST' && path === '/sql') {
      return Response.json(this.exerciseSql());
    }
    if (request.method === 'POST' && path === '/services') {
      return Response.json(await this.seedServices());
    }
    if (request.method === 'POST' && path === '/resume') {
      return Response.json(this.resumeServices(await request.json()));
    }
    return Response.json(this.snapshot());
  }
}

export default {
  fetch(request, env) {
    return env.SQL_FIXTURE.get(env.SQL_FIXTURE.idFromName('fixture')).fetch(
      request
    );
  },
};
