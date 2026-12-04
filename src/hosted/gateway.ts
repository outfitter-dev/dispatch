import { z } from 'zod';

export const invocationId = z.uuid();

const stationPath = '/stations/probe';
const pullResult = z.strictObject({
  invocation: z
    .strictObject({
      id: invocationId,
      kind: z.literal('transport_probe'),
      station: z.literal('probe'),
    })
    .nullable(),
});
const ackResult = z.strictObject({ acknowledged: invocationId });

export const createHostedGateway = (origin: string, token: string) => {
  const gateway = new URL(origin);
  const loopback =
    gateway.protocol === 'http:' && gateway.hostname === '127.0.0.1';
  if (
    (!loopback && gateway.protocol !== 'https:') ||
    gateway.pathname !== '/' ||
    gateway.username ||
    gateway.password ||
    gateway.search ||
    gateway.hash ||
    !token.trim()
  ) {
    throw new Error('Set a gateway HTTPS origin and a station token');
  }
  const request = async (
    path: string,
    method: string,
    signal: AbortSignal
  ): Promise<unknown> => {
    const response = await fetch(new URL(path, gateway), {
      headers: { authorization: `Bearer ${token}` },
      method,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    });
    if (!response.ok) {
      throw new Error('Hosted gateway rejected the request');
    }
    return response.json();
  };

  return {
    async acknowledge(id: string, signal: AbortSignal) {
      const reply = ackResult.parse(
        await request(`${stationPath}/ack/${id}`, 'POST', signal)
      );
      if (reply.acknowledged !== id) {
        throw new Error('Hosted gateway ACK did not match the invocation');
      }
    },
    origin: gateway.origin,
    async pull(signal: AbortSignal) {
      return pullResult.parse(await request(stationPath, 'GET', signal))
        .invocation;
    },
  };
};
