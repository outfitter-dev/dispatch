import { resultCutoff } from './correspondence-retention.js';
import type { createHostedCorrespondence } from './correspondence.js';
import {
  hostedCorrespondenceEnvelopeSchema,
  hostedCorrespondenceRejectionReasonSchema,
  hostedCorrespondenceReplySchema,
  hostedCorrespondenceTargetSchema,
  hostedProviderReceiptSchema,
} from './correspondence-types.js';
import type { HostIdentity, HostSession } from './host-auth.js';
import { hostScope } from './host-auth.js';
import { openHostQueue } from './host-queue.js';
import {
  HOST_WIRE_LIMIT,
  hostClientFrameSchema,
  readHostJson,
} from './host-wire.js';
import type { HostServerFrame } from './host-wire.js';
import type { HostedSqlDatabase } from './sql.js';
import { z } from 'zod';

type Mailbox = Pick<
  ReturnType<typeof createHostedCorrespondence>,
  | 'claimSubmission'
  | 'pending'
  | 'purgeExpired'
  | 'recoverReservation'
  | 'reserve'
  | 'recordReceipt'
  | 'recordReply'
  | 'reject'
>;
export interface HostSocket {
  send(frame: string): void;
  close(code: number, reason: string): void;
}
const operationId = z.string().min(1).max(256);
const claimSchema = z.strictObject({
  claimant: z.string().min(1).max(256),
  operationId,
  probe: z.boolean().default(false),
});
/** The only answers to a claim that a host may treat as settled. */
const claimRefusals = new Set([
  'operation_unavailable',
  'operation_unreserved',
  'result_expired',
]);
const isFinalRefusal = (method: string, error: unknown) =>
  method !== 'claim' ||
  // A bad request or an unreadable stored record stays that way.
  error instanceof z.ZodError ||
  error instanceof SyntaxError ||
  (error instanceof Error && claimRefusals.has(error.message));
const refusal = (method: string, error: unknown) => {
  if (
    method !== 'claim' &&
    error instanceof Error &&
    error.message === 'host_unavailable'
  ) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  return isFinalRefusal(method, error)
    ? Response.json({ error: 'host_request_rejected' }, { status: 409 })
    : Response.json({ error: 'host_request_retryable' }, { status: 503 });
};
const reserveSchema = z.strictObject({
  operationId,
  target: hostedCorrespondenceTargetSchema,
});
const receiptSchema = z.strictObject({
  operationId,
  receipt: hostedProviderReceiptSchema,
});
const replySchema = z.strictObject({
  operationId,
  reply: hostedCorrespondenceReplySchema,
});
const rejectSchema = z.strictObject({
  operationId,
  reason: hostedCorrespondenceRejectionReasonSchema,
});
interface Connection {
  generation: number;
  queue: ReturnType<typeof openHostQueue>;
  resumed: boolean;
  sent: { sequence: number; reconcile: boolean; expiresAt: string } | null;
  session: HostSession;
  socket: HostSocket;
}

const policyErrors = new Set([
  'host_unavailable',
  'connection_superseded',
  'invalid_frame',
  'invalid_resume',
  'operation_conflict',
  'admission_conflict',
  'operation_unavailable',
  'sequence_gap',
]);
const disconnect = (socket: HostSocket, error: unknown) => {
  const policy =
    error instanceof SyntaxError ||
    error instanceof z.ZodError ||
    (error instanceof Error && policyErrors.has(error.message));
  socket.close(policy ? 1008 : 1011, 'Host unavailable');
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
  mailbox: Mailbox;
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
    assertCurrent(connection.session);
    if (connection.queue.current().generation !== connection.generation) {
      throw new Error('connection_superseded');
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
        version: 1 as const,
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
      const queue = openHostQueue(options.database, session.host);
      const generation = queue.claim();
      connections.get(scope)?.socket.close(1008, 'Superseded');
      const connection: Connection = {
        generation,
        queue,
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
            assertCurrent(session);
            if (
              text.length > HOST_WIRE_LIMIT ||
              queue.current().generation !== generation
            ) {
              throw new Error('invalid_frame');
            }
            const frame = hostClientFrameSchema.parse(JSON.parse(text));
            if (frame.type === 'resume') {
              if (connection.resumed) {
                throw new Error('invalid_resume');
              }
              connection.resumed = true;
              if (frame.replay) {
                queue.rewind();
              }
              send(connection, { generation, type: 'welcome', version: 1 });
              synchronize(connection);
              return;
            }
            if (!connection.resumed || frame.generation !== generation) {
              throw new Error('connection_superseded');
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
                version: 1,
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
    async fetch(request: Request): Promise<Response> {
      const session = options.authenticate(request);
      if (!session) {
        return Response.json({ error: 'unauthorized' }, { status: 401 });
      }
      const path = new URL(request.url).pathname;
      const base = `/hosts/${encodeURIComponent(session.host.hostId)}`;
      if (request.method !== 'POST' || !path.startsWith(`${base}/`)) {
        return new Response(null, { status: 404 });
      }
      const method = path.slice(base.length + 1);
      try {
        assertCurrent(session);
        const input = await readHostJson(
          request,
          method === 'directory' ? 1_048_576 : HOST_WIRE_LIMIT
        );
        assertCurrent(session);
        let result: unknown;
        if (method === 'authorize') {
          const value = z.strictObject({ operationId }).parse(input);
          authorize(session, value.operationId);
          result = { authorized: true };
        } else if (method === 'claim') {
          // No grant check: a host whose grant was revoked must still learn that
          // the work was already submitted. Submission itself needs `authorize`.
          const value = claimSchema.parse(input);
          result = options.mailbox.claimSubmission(
            session.host,
            value.operationId,
            value.claimant,
            value.probe
          );
        } else if (method === 'reserve') {
          const value = reserveSchema.parse(input);
          authorize(session, value.operationId);
          options.mailbox.reserve(
            session.host,
            value.operationId,
            value.target
          );
          result = { id: value.operationId };
        } else if (method === 'recover') {
          // No grant or current target check: the work was already submitted,
          // and this cannot permit another submission.
          const value = reserveSchema.parse(input);
          options.mailbox.recoverReservation(
            session.host,
            value.operationId,
            value.target
          );
          result = { id: value.operationId };
        } else if (method === 'receipt') {
          const value = receiptSchema.parse(input);
          const admission = openHostQueue(
            options.database,
            session.host
          ).admission(value.operationId);
          if (
            admission?.state !== 'admitted' ||
            admission.localMessageId !== value.receipt.localMessageId
          ) {
            throw new Error('admission_unavailable');
          }
          options.mailbox.recordReceipt(
            session.host,
            value.operationId,
            value.receipt
          );
          result = { id: value.operationId };
        } else if (method === 'reply') {
          const value = replySchema.parse(input);
          options.mailbox.recordReply(
            session.host,
            value.operationId,
            value.reply
          );
          result = { id: value.operationId };
        } else if (method === 'reject') {
          const value = rejectSchema.parse(input);
          options.mailbox.reject(session.host, value.operationId, value.reason);
          result = { id: value.operationId };
        } else if (method === 'directory') {
          result = options.publishDirectory(session.host, input);
        } else {
          return new Response(null, { status: 404 });
        }
        return Response.json(
          { result },
          { headers: { 'cache-control': 'no-store' } }
        );
      } catch (error) {
        return refusal(method, error);
      }
    },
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
  };
};
