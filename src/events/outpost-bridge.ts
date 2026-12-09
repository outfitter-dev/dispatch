import { z } from 'zod';

import { verifyStandardWebhookSignature } from './webhooks.js';
import type { WebhookEnvelope } from './webhooks.js';

const webhookEnvelopeSchema = z.object({
  blockId: z.string().nullable(),
  completionSeq: z.number().int().nonnegative().nullable(),
  conversationId: z.string().nullable(),
  correlationId: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()),
  eventId: z.string().min(1),
  kind: z.enum([
    'session.started',
    'session.working',
    'session.turn_stopped',
    'session.blocked',
    'session.replied',
    'session.exited',
  ]),
  occurredAt: z.string().min(1),
  provider: z.string().nullable(),
  schemaVersion: z.literal(1),
  stationId: z.string().min(1),
});

export type OutpostWakeDeliverable = Readonly<{
  correlationId: string | null;
  eventId: string;
  kind: WebhookEnvelope['kind'];
  occurredAt: string;
  sep3415EventType: string;
  source: 'dispatch-next';
  stationId: string;
  summary: string;
  target: Readonly<{
    blockId: string | null;
    completionSeq: number | null;
    conversationId: string | null;
    provider: string | null;
  }>;
  webhookId: string;
}>;

const summarizeWake = (envelope: WebhookEnvelope): string => {
  const actor = envelope.conversationId ?? envelope.blockId ?? 'worker';
  if (envelope.kind === 'session.turn_stopped') {
    return `Dispatch worker ${actor} finished turn (completion_seq=${String(envelope.completionSeq ?? 0)})`;
  }
  if (envelope.kind === 'session.blocked') {
    return `Dispatch worker ${actor} is blocked and waiting for attention`;
  }
  if (envelope.kind === 'session.replied') {
    return `Dispatch worker ${actor} posted a reply`;
  }
  if (envelope.kind === 'session.exited') {
    return `Dispatch worker ${actor} exited`;
  }
  if (envelope.kind === 'session.started') {
    return `Dispatch worker ${actor} started`;
  }
  return `Dispatch worker ${actor} is working`;
};

/**
 * Formats a verified Dispatch lifecycle webhook into an Outpost wake payload
 * suitable for `POST-54` SEP-3415 MCP Events delivery.
 */
export const formatOutpostWakeDeliverable = (
  webhookId: string,
  envelope: WebhookEnvelope
): OutpostWakeDeliverable => ({
  correlationId: envelope.correlationId,
  eventId: envelope.eventId,
  kind: envelope.kind,
  occurredAt: envelope.occurredAt,
  sep3415EventType: `dispatch.${envelope.kind}`,
  source: 'dispatch-next',
  stationId: envelope.stationId,
  summary: summarizeWake(envelope),
  target: {
    blockId: envelope.blockId,
    completionSeq: envelope.completionSeq,
    conversationId: envelope.conversationId,
    provider: envelope.provider,
  },
  webhookId,
});

export type OutpostWakeBridgeOptions = Readonly<{
  nowSec?: () => number;
  onWake: (wake: OutpostWakeDeliverable) => void | Promise<void>;
  secret: string;
  toleranceSec?: number;
}>;

/**
 * HTTP request handler implementing the Outpost wake bridge receiver:
 * verifies Standard Webhooks signatures (`webhook-id`, `webhook-timestamp`,
 * `webhook-signature`), parses the normalized Dispatch lifecycle envelope,
 * deduplicates by `webhook-id`, and dispatches an Outpost SEP-3415 wake.
 */
export const createOutpostWakeBridgeHandler = (
  options: OutpostWakeBridgeOptions
): ((request: Request) => Promise<Response>) => {
  const seenWebhookIds = new Set<string>();

  return async (request: Request): Promise<Response> => {
    if (request.method !== 'POST') {
      return Response.json({ error: 'method_not_allowed' }, { status: 405 });
    }
    const rawBody = await request.text();
    const webhookId = request.headers.get('webhook-id');
    const verified = verifyStandardWebhookSignature({
      nowSec: options.nowSec?.(),
      payload: rawBody,
      secret: options.secret,
      signatureHeader: request.headers.get('webhook-signature'),
      timestampHeader: request.headers.get('webhook-timestamp'),
      toleranceSec: options.toleranceSec,
      webhookIdHeader: webhookId,
    });
    if (!verified || webhookId === null) {
      return Response.json({ error: 'invalid_signature' }, { status: 401 });
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return Response.json({ error: 'invalid_json' }, { status: 400 });
    }
    const envelope = webhookEnvelopeSchema.safeParse(parsedJson);
    if (!envelope.success) {
      return Response.json({ error: 'invalid_envelope' }, { status: 400 });
    }
    if (seenWebhookIds.has(webhookId)) {
      return Response.json({ deduplicated: true, ok: true, webhookId });
    }
    const wake = formatOutpostWakeDeliverable(webhookId, envelope.data);
    await options.onWake(wake);
    seenWebhookIds.add(webhookId);
    return Response.json({
      correlationId: wake.correlationId,
      deduplicated: false,
      ok: true,
      sep3415EventType: wake.sep3415EventType,
      webhookId,
    });
  };
};
