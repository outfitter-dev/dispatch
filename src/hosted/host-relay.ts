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
]);
const isFinalRefusal = (method: string, error: unknown) =>
  method !== 'claim' ||
  // A bad request or an unreadable stored record stays that way.
  error instanceof z.ZodError ||
  error instanceof SyntaxError ||
  (error instanceof Error && claimRefusals.has(error.message));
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
  sentSequence: number | null;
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
  publishDirectory: (host: HostIdentity, input: unknown) => unknown;
}) => {
  const authorize = (session: HostSession, id: string) => {
    const queue = openHostQueue(options.database, session.host);
    const envelope = hostedCorrespondenceEnvelopeSchema.parse(
      queue.envelope(id)
    );
    if (!options.authorizeOperation(session.host, envelope)) {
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
    const next = connection.queue.next();
    if (
      next &&
      connection.resumed &&
      next.sequence !== connection.sentSequence
    ) {
      send(connection, {
        envelope: hostedCorrespondenceEnvelopeSchema.parse(next.envelope),
        generation: connection.generation,
        sequence: next.sequence,
        type: 'delivery',
        version: 1,
      });
      connection.sentSequence = next.sequence;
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
        sentSequence: null,
        session,
        socket,
      };
      connections.set(scope, connection);
      return {
        close() {
          if (connections.get(scope) === connection) {
            connections.delete(scope);
          }
        },
        generation,
        receive(text: string) {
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
              queue.ack(
                generation,
                frame.sequence,
                frame.operationId,
                frame.admission
              );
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
          result = options.mailbox.reserve(
            session.host,
            value.operationId,
            value.target
          );
        } else if (method === 'recover') {
          // No grant or current target check: the work was already submitted,
          // and this cannot permit another submission.
          const value = reserveSchema.parse(input);
          result = options.mailbox.recoverReservation(
            session.host,
            value.operationId,
            value.target
          );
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
          result = options.mailbox.recordReceipt(
            session.host,
            value.operationId,
            value.receipt
          );
        } else if (method === 'reply') {
          const value = replySchema.parse(input);
          result = options.mailbox.recordReply(
            session.host,
            value.operationId,
            value.reply
          );
        } else if (method === 'reject') {
          const value = rejectSchema.parse(input);
          result = options.mailbox.reject(
            session.host,
            value.operationId,
            value.reason
          );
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
        return isFinalRefusal(method, error)
          ? Response.json({ error: 'host_request_rejected' }, { status: 409 })
          : Response.json({ error: 'host_request_retryable' }, { status: 503 });
      }
    },
    notify(host: HostIdentity) {
      const connection = connections.get(hostScope(host));
      if (connection) {
        try {
          synchronize(connection);
        } catch (error) {
          disconnect(connection.socket, error);
        }
      }
    },
  };
};
