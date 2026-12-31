import { z } from 'zod';
import type { createHostedCorrespondence } from './correspondence.js';
import {
  hostedCorrespondenceRejectionReasonSchema,
  hostedCorrespondenceReplySchema,
  hostedCorrespondenceTargetSchema,
  hostedProviderReceiptSchema,
} from './correspondence-types.js';
import type { HostSession, HostIdentity } from './host-auth.js';
import { openHostQueue } from './host-queue.js';
import { HOST_WIRE_LIMIT, readHostJson } from './host-wire.js';
import type { HostedSqlDatabase } from './sql.js';

export type RelayMailbox = Pick<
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
    error instanceof Error &&
    (error.message === 'host_lease_unavailable' ||
      (method !== 'claim' && error.message === 'host_unavailable'))
  ) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  if (
    error instanceof Error &&
    (error.message === 'host_lease_lost' ||
      (method === 'directory' && error.message === 'host_request_retryable'))
  ) {
    return Response.json({ error: 'host_request_retryable' }, { status: 503 });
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

/** All RPCs must prove ownership of the current socket both before and after
 * consuming input. A connection can expire while a request body stalls. */
export const createHostRpc =
  (options: {
    authenticate: (request: Request) => HostSession | null;
    assertLease: (
      session: HostSession,
      request: Request,
      method: string
    ) => void;
    authorize: (session: HostSession, id: string) => void;
    database: HostedSqlDatabase;
    mailbox: RelayMailbox;
    publishDirectory: (host: HostIdentity, input: unknown) => unknown;
  }) =>
  async (request: Request): Promise<Response> => {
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
      options.assertLease(session, request, method);
      const input = await readHostJson(
        request,
        method === 'directory' ? 1_048_576 : HOST_WIRE_LIMIT
      );
      options.assertLease(session, request, method);
      let result: unknown;
      if (method === 'authorize') {
        const value = z.strictObject({ operationId }).parse(input);
        options.authorize(session, value.operationId);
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
        options.authorize(session, value.operationId);
        options.mailbox.reserve(session.host, value.operationId, value.target);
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
  };
