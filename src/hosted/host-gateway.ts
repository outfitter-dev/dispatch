import { z } from 'zod';

import { hostedCorrespondenceClaimSchema } from './correspondence-types.js';
import type {
  HostedCorrespondenceRejectionReason,
  HostedCorrespondenceReply,
  HostedCorrespondenceTarget,
  HostedProviderReceipt,
} from './correspondence-types.js';
import type { DirectorySnapshot } from './directory.js';
import {
  HOST_LEASE_HEADER,
  HOST_WIRE_LIMIT,
  readHostJson,
} from './host-wire.js';

const unwrapResponse = (
  method: string,
  response: Response,
  payload: unknown
) => {
  if (!response.ok) {
    // Only an explicit relay refusal can deny a claim. A proxy error
    // or damaged reply leaves its status unresolved.
    const refused =
      response.status === 409 &&
      z
        .strictObject({ error: z.literal('host_request_rejected') })
        .safeParse(payload).success;
    throw new Error(
      refused ? 'host_request_rejected' : 'host_request_retryable'
    );
  }
  const wrapped = z.strictObject({ result: z.unknown() }).safeParse(payload);
  if (!wrapped.success) {
    throw new Error(
      method === 'directory'
        ? 'directory_ack_mismatch'
        : 'host_request_retryable'
    );
  }
  return wrapped.data.result;
};

interface BoundLease {
  readonly token: string;
  isLive(): boolean;
}
export const hostGatewayOrigin = (value: string, hostId: string) => {
  const origin = new URL(value);
  if (
    (origin.protocol !== 'https:' &&
      !(origin.protocol === 'http:' && origin.hostname === '127.0.0.1')) ||
    origin.pathname !== '/' ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    !/^[a-zA-Z0-9_-]{1,256}$/.test(hostId)
  ) {
    throw new Error('invalid_host_gateway');
  }
  return origin;
};

export const createHostGateway = (
  options: {
    hostId: string;
    origin: string;
    token: string;
  },
  request: (url: URL, init: RequestInit) => Promise<Response> = fetch
) => {
  const origin = hostGatewayOrigin(options.origin, options.hostId);
  if (!options.token.trim()) {
    throw new Error('invalid_host_gateway');
  }
  const path = `/hosts/${options.hostId}`;
  let lease: BoundLease | null = null;
  const call = async (method: string, input: unknown) => {
    const current = lease;
    if (!current?.isLive()) {
      throw new Error('host_unavailable');
    }
    const body = JSON.stringify(input);
    const maximum = method === 'directory' ? 1_048_576 : HOST_WIRE_LIMIT;
    if (Buffer.byteLength(body) > maximum) {
      throw new Error('request_too_large');
    }
    const response = await request(new URL(`${path}/${method}`, origin), {
      body,
      headers: {
        authorization: `Bearer ${options.token}`,
        'content-type': 'application/json',
        [HOST_LEASE_HEADER]: current.token,
      },
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (current !== lease || !current.isLive()) {
      await response.body?.cancel();
      throw new Error('host_unavailable');
    }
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
    if (!response.ok && method !== 'claim') {
      throw new Error('host_request_rejected');
    }
    const payload = await readHostJson(response, maximum);
    if (current !== lease || !current.isLive()) {
      throw new Error('host_unavailable');
    }
    return unwrapResponse(method, response, payload);
  };
  const acknowledge = async (
    method: string,
    operationId: string,
    input: object
  ) =>
    z
      .strictObject({ id: z.literal(operationId) })
      .parse(await call(method, { operationId, ...input }));
  const socketUrl = new URL(`${path}/connect`, origin);
  socketUrl.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
  return {
    async authorize(operationId: string) {
      z.strictObject({ authorized: z.literal(true) }).parse(
        await call('authorize', { operationId })
      );
    },
    bindLease(value: BoundLease | null) {
      lease = value;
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
        .safeParse(await call('directory', snapshot));
      if (
        !receipt.success ||
        receipt.data.hostId !== snapshot.hostId ||
        receipt.data.incarnation !== snapshot.incarnation ||
        receipt.data.sequence !== snapshot.sequence
      ) {
        throw new Error('directory_ack_mismatch');
      }
      return receipt.data;
    },
    async recordReceipt(operationId: string, receipt: HostedProviderReceipt) {
      return await acknowledge('receipt', operationId, { receipt });
    },
    async recordReply(operationId: string, reply: HostedCorrespondenceReply) {
      return await acknowledge('reply', operationId, { reply });
    },
    async recoverReservation(
      operationId: string,
      target: HostedCorrespondenceTarget
    ) {
      return await acknowledge('recover', operationId, { target });
    },
    async reject(
      operationId: string,
      reason: HostedCorrespondenceRejectionReason
    ) {
      return await acknowledge('reject', operationId, { reason });
    },
    async reserve(operationId: string, target: HostedCorrespondenceTarget) {
      return await acknowledge('reserve', operationId, { target });
    },
    socketUrl,
    token: options.token,
  };
};
