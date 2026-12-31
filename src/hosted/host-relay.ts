import { resultCutoff } from './correspondence-retention.js';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { hostedCorrespondenceEnvelopeSchema } from './correspondence-types.js';
import { createHostRpc } from './host-rpc.js';
import type { RelayMailbox } from './host-rpc.js';
import type { HostIdentity, HostSession } from './host-auth.js';
import { hostScope } from './host-auth.js';
import { openHostQueue } from './host-queue.js';
import {
  HOST_WIRE_LIMIT,
  hostClientFrameSchema,
  HOST_HANDSHAKE_MS,
  HOST_LEASE_MS,
  HOST_LEASE_HEADER,
} from './host-wire.js';
import type { HostServerFrame } from './host-wire.js';
import type { HostedSqlDatabase } from './sql.js';
import { z } from 'zod';

export interface HostSocket {
  send(frame: string): void;
  close(code: number, reason: string): void;
}
interface Connection {
  deadline: number;
  lease: string;
  published: boolean;
  ready: boolean;
  replay: boolean;
  generation: number;
  queue: ReturnType<typeof openHostQueue>;
  resumed: boolean;
  sent: { sequence: number; reconcile: boolean; expiresAt: string } | null;
  session: HostSession;
  socket: HostSocket;
}

const policyErrors = new Set([
  'host_unavailable',
  'directory_station_unavailable',
  'directory_grant_unavailable',
  'directory_duplicate_target',
  'directory_invalid_clock',
  'directory_snapshot_stale',
  'directory_snapshot_conflict',
  'connection_superseded',
  'invalid_frame',
  'invalid_resume',
  'operation_conflict',
  'admission_conflict',
  'operation_unavailable',
  'sequence_gap',
]);
const isPolicyError = (error: unknown) =>
  error instanceof SyntaxError ||
  error instanceof z.ZodError ||
  (error instanceof Error && policyErrors.has(error.message));
const disconnect = (socket: HostSocket, error: unknown) => {
  socket.close(isPolicyError(error) ? 1008 : 1011, 'Host unavailable');
};

/** Runtime supplies HTTP upgrade and storage. All host writes remain behind fresh configured host authority. */
export const createHostRelay = (options: {
  authenticate: (request: Request) => HostSession | null;
  authorizeOperation: (
    host: HostIdentity,
    envelope: z.infer<typeof hostedCorrespondenceEnvelopeSchema>
  ) => boolean;
  database: HostedSqlDatabase;
  isHostCurrent: (host: HostIdentity) => boolean;
  mailbox: RelayMailbox;
  now?: () => number;
  publishDirectory: (host: HostIdentity, input: unknown) => unknown;
}) => {
  const now = options.now ?? Date.now;
  const canDeliver = (
    host: HostIdentity,
    envelope: z.infer<typeof hostedCorrespondenceEnvelopeSchema>
  ) =>
    Date.parse(envelope.receipt.expiresAt) > now() &&
    options.authorizeOperation(host, envelope);
  const authorize = (session: HostSession, id: string) => {
    const queue = openHostQueue(options.database, session.host);
    const envelope = hostedCorrespondenceEnvelopeSchema.parse(
      queue.envelope(id)
    );
    if (!canDeliver(session.host, envelope)) {
      throw new Error('operation_unauthorized');
    }
    return envelope;
  };
  const connections = new Map<string, Connection>();
  const assertCurrent = (session: HostSession) => {
    session.assertCurrent();
    if (!options.isHostCurrent(session.host)) {
      throw new Error('host_unavailable');
    }
  };
  const assertOwner = (connection: Connection) => {
    assertCurrent(connection.session);
    if (connection.queue.current().generation !== connection.generation) {
      throw new Error('connection_superseded');
    }
    if (connection.deadline <= now()) {
      throw new Error('lease_expired');
    }
  };
  const assertLease = (
    session: HostSession,
    request: Request,
    method: string
  ) => {
    assertCurrent(session);
    const connection = connections.get(hostScope(session.host));
    const supplied = request.headers.get(HOST_LEASE_HEADER);
    // A restarted relay has no socket map. A current credential still needs
    // a fresh handshake, even when the HTTP refusal wins the close race.
    if (!connection && z.uuid().safeParse(supplied).success) {
      throw new Error('host_lease_lost');
    }
    if (
      !connection?.resumed ||
      (!connection.ready && method !== 'directory') ||
      !supplied ||
      supplied.length !== connection.lease.length ||
      !timingSafeEqual(
        Buffer.from(supplied, 'latin1'),
        Buffer.from(connection.lease, 'latin1')
      )
    ) {
      throw new Error('host_lease_unavailable');
    }
    try {
      assertOwner(connection);
    } catch (error) {
      throw new Error(
        isPolicyError(error) ? 'host_lease_unavailable' : 'host_lease_lost',
        { cause: error }
      );
    }
  };
  const send = (connection: Connection, frame: HostServerFrame) => {
    const encoded = JSON.stringify(frame);
    if (encoded.length > HOST_WIRE_LIMIT) {
      throw new Error('frame_too_large');
    }
    connection.socket.send(encoded);
  };
  const readNext = (queue: Connection['queue']) => {
    const slot = queue.next();
    return slot
      ? {
          ...slot,
          envelope: hostedCorrespondenceEnvelopeSchema.parse(slot.envelope),
        }
      : null;
  };
  const synchronize = (connection: Connection) => {
    assertOwner(connection);
    if (!connection.ready) {
      return;
    }
    connection.queue.enqueue(
      options.mailbox.pending(
        connection.session.host,
        100,
        connection.queue.lastOperationId()
      )
    );
    const cutoff = resultCutoff(now());
    if (connection.sent) {
      // Reconnect before skipping the slot. An old socket can still race its ACK.
      if (connection.sent.expiresAt <= cutoff) {
        throw new Error('result_expired');
      }
      return;
    }
    let next = readNext(connection.queue);
    if (next && next.envelope.receipt.expiresAt <= cutoff) {
      // Do at most one batch per notification. A heartbeat can continue the
      // sweep without asking the host to reconcile a result we cannot accept.
      options.mailbox.purgeExpired();
      next = readNext(connection.queue);
    }
    if (
      next &&
      next.envelope.receipt.expiresAt > cutoff &&
      connection.resumed
    ) {
      const { envelope } = next;
      const reconcile = !canDeliver(connection.session.host, envelope);
      const header = {
        generation: connection.generation,
        sequence: next.sequence,
        version: 2 as const,
      };
      connection.sent = {
        expiresAt: envelope.receipt.expiresAt,
        reconcile,
        sequence: next.sequence,
      };
      // The owner may still hold a lost result. Never re-disclose the body
      // merely because an old delivery or replay cursor was persisted.
      send(
        connection,
        reconcile
          ? {
              ...header,
              digest: next.digest,
              operationId: next.operationId,
              type: 'reconcile',
            }
          : { ...header, envelope, type: 'delivery' }
      );
    }
  };
  return {
    /** Called after mailbox admission commits. Catch failure at the producer boundary without erasing its durable receipt. */
    accept(session: HostSession, socket: HostSocket) {
      assertCurrent(session);
      const scope = hostScope(session.host);
      const previous = connections.get(scope);
      if (previous) {
        try {
          assertOwner(previous);
          throw new Error('host_already_connected');
        } catch (error) {
          if (
            !(error instanceof Error) ||
            ![
              'host_unavailable',
              'lease_expired',
              'connection_superseded',
            ].includes(error.message)
          ) {
            throw error;
          }
          connections.delete(scope);
          disconnect(previous.socket, error);
        }
      }
      const queue = openHostQueue(options.database, session.host, now);
      const generation = queue.claim();
      const connection: Connection = {
        deadline: now() + HOST_HANDSHAKE_MS,
        generation,
        lease: randomUUID(),
        published: false,
        queue,
        ready: false,
        replay: false,
        resumed: false,
        sent: null,
        session,
        socket,
      };
      connections.set(scope, connection);
      const close = () => {
        if (connections.get(scope) === connection) {
          connections.delete(scope);
        }
      };
      return {
        close,
        generation,
        receive(text: string) {
          if (connections.get(scope) !== connection) {
            return;
          }
          try {
            assertOwner(connection);
            if (text.length > HOST_WIRE_LIMIT) {
              throw new Error('invalid_frame');
            }
            const frame = hostClientFrameSchema.parse(JSON.parse(text));
            if (frame.type === 'resume') {
              if (connection.resumed) {
                throw new Error('invalid_resume');
              }
              connection.resumed = true;
              connection.replay = frame.replay === true;
              send(connection, {
                generation,
                lease: connection.lease,
                type: 'welcome',
                version: 2,
              });
              return;
            }
            if (!connection.resumed || frame.generation !== generation) {
              throw new Error('connection_superseded');
            }
            if (frame.type === 'ready') {
              if (connection.ready || !connection.published) {
                throw new Error('invalid_frame');
              }
              connection.ready = true;
              if (connection.replay) {
                queue.rewind();
              }
            } else if (!connection.ready) {
              throw new Error('invalid_frame');
            }
            connection.deadline = now() + HOST_LEASE_MS;
            if (frame.type === 'ping' || frame.type === 'ready') {
              send(connection, { generation, type: 'pong', version: 2 });
            }
            if (frame.type === 'admitted') {
              if (
                connection.sent?.sequence !== frame.sequence ||
                (!frame.admission && !connection.sent.reconcile)
              ) {
                throw new Error('invalid_frame');
              }
              queue.ack(
                generation,
                frame.sequence,
                frame.operationId,
                frame.admission
              );
              connection.sent = null;
              send(connection, {
                generation,
                operationId: frame.operationId,
                sequence: frame.sequence,
                type: 'acknowledged',
                version: 2,
              });
            }
            synchronize(connection);
          } catch (error) {
            close();
            disconnect(socket, error);
          }
        },
      };
    },
    authenticate: options.authenticate,
    fetch: createHostRpc({
      ...options,
      assertLease,
      authorize,
      publishDirectory(host, input) {
        const scope = hostScope(host);
        const owner = connections.get(scope);
        if (!owner) {
          throw new Error('host_lease_unavailable');
        }
        try {
          const receipt = options.publishDirectory(host, input);
          owner.published = true;
          return receipt;
        } catch (error) {
          connections.delete(scope);
          disconnect(owner.socket, error);
          if (isPolicyError(error)) {
            throw error;
          }
          throw new Error('host_request_retryable', { cause: error });
        }
      },
    }),
    notify(host: HostIdentity) {
      const connection = connections.get(hostScope(host));
      if (connection) {
        try {
          synchronize(connection);
        } catch (error) {
          connections.delete(hostScope(host));
          disconnect(connection.socket, error);
        }
      }
    },
    // Inspect only the existing lease. Never claim, refresh or close a connection.
    observe(host: HostIdentity) {
      const owner = connections.get(hostScope(host));
      if (!owner) {
        return { lease: 'absent' as const };
      }
      try {
        assertOwner(owner);
        if (!owner.ready) {
          return { lease: 'negotiating' as const };
        }
        const lastConfirmedAgeMs = now() - (owner.deadline - HOST_LEASE_MS);
        if (lastConfirmedAgeMs < 0) {
          return { lease: 'unavailable' as const };
        }
        return {
          awaitingAdmission: owner.sent !== null,
          lastConfirmedAgeMs,
          lease: 'current' as const,
        };
      } catch (error) {
        return error instanceof Error && error.message === 'lease_expired'
          ? { lease: 'expired' as const }
          : { lease: 'unavailable' as const };
      }
    },
  };
};
