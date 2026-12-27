import { z } from 'zod';

import {
  hostedCorrespondenceClaimSchema,
  hostedCorrespondenceReceiptSchema,
} from './correspondence-types.js';
import type {
  HostedCorrespondenceRejectionReason,
  HostedCorrespondenceReply,
  HostedCorrespondenceTarget,
  HostedProviderReceipt,
} from './correspondence-types.js';
import type { DirectorySnapshot } from './directory.js';
import { HOST_WIRE_LIMIT, readHostJson } from './host-wire.js';

export const createHostGateway = (options: {
  hostId: string;
  origin: string;
  token: string;
}) => {
  const origin = new URL(options.origin);
  if (
    (origin.protocol !== 'https:' &&
      !(origin.protocol === 'http:' && origin.hostname === '127.0.0.1')) ||
    origin.pathname !== '/' ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    !options.token.trim() ||
    !/^[a-zA-Z0-9_-]{1,256}$/.test(options.hostId)
  ) {
    throw new Error('invalid_host_gateway');
  }
  const path = `/hosts/${options.hostId}`;
  const call = async (method: string, input: unknown) => {
    const body = JSON.stringify(input);
    const maximum = method === 'directory' ? 1_048_576 : HOST_WIRE_LIMIT;
    if (Buffer.byteLength(body) > maximum) {
      throw new Error('request_too_large');
    }
    const response = await fetch(new URL(`${path}/${method}`, origin), {
      body,
      headers: {
        authorization: `Bearer ${options.token}`,
        'content-type': 'application/json',
      },
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error('host_unavailable');
    }
    if (
      response.status === 408 ||
      response.status === 429 ||
      response.status >= 500
    ) {
      throw new Error('host_request_retryable');
    }
    if (!response.ok) {
      throw new Error('host_request_rejected');
    }
    const wrapped = z
      .strictObject({ result: z.unknown() })
      .parse(await readHostJson(response, maximum));
    return wrapped.result;
  };
  const socketUrl = new URL(`${path}/connect`, origin);
  socketUrl.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
  return {
    async authorize(operationId: string) {
      z.strictObject({ authorized: z.literal(true) }).parse(
        await call('authorize', { operationId })
      );
    },
    async claimSubmission(
      operationId: string,
      claimant: string,
      probe: boolean
    ) {
      return hostedCorrespondenceClaimSchema.parse(
        await call('claim', { claimant, operationId, probe })
      );
    },
    async publishDirectory(snapshot: DirectorySnapshot) {
      if (snapshot.hostId !== options.hostId) {
        throw new Error('host_unavailable');
      }
      const receipt = z
        .strictObject({
          hostId: z.string(),
          incarnation: z.string(),
          sequence: z.number().int().positive(),
        })
        .parse(await call('directory', snapshot));
      if (
        receipt.hostId !== snapshot.hostId ||
        receipt.incarnation !== snapshot.incarnation ||
        receipt.sequence !== snapshot.sequence
      ) {
        throw new Error('directory_ack_mismatch');
      }
      return receipt;
    },
    async recordReceipt(operationId: string, receipt: HostedProviderReceipt) {
      return hostedCorrespondenceReceiptSchema.parse(
        await call('receipt', { operationId, receipt })
      );
    },
    async recordReply(operationId: string, reply: HostedCorrespondenceReply) {
      return hostedCorrespondenceReceiptSchema.parse(
        await call('reply', { operationId, reply })
      );
    },
    async recoverReservation(
      operationId: string,
      target: HostedCorrespondenceTarget
    ) {
      return hostedCorrespondenceReceiptSchema.parse(
        await call('recover', { operationId, target })
      );
    },
    async reject(
      operationId: string,
      reason: HostedCorrespondenceRejectionReason
    ) {
      return hostedCorrespondenceReceiptSchema.parse(
        await call('reject', { operationId, reason })
      );
    },
    async reserve(operationId: string, target: HostedCorrespondenceTarget) {
      return hostedCorrespondenceReceiptSchema.parse(
        await call('reserve', { operationId, target })
      );
    },
    socketUrl,
    token: options.token,
  };
};
