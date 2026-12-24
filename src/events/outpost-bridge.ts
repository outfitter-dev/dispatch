import { z } from 'zod';

import {
  DEFAULT_SIGNATURE_TOLERANCE_SEC,
  validateWebhookSecret,
  verifyStandardWebhookSignature,
} from './webhooks.js';
import type { WebhookEnvelope } from './webhooks.js';

export const DEFAULT_MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

const webhookEnvelopeSchema = z
  .object({
    blockId: z.string().nullable(),
    completionSeq: z.number().int().nonnegative().nullable(),
    conversationId: z.string().nullable(),
    correlationId: z.string().nullable(),
    detail: z.record(z.string(), z.unknown()),
    eventId: z.string().min(1),
    hostId: z.string().min(1).optional(),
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
    stationId: z.string().min(1).optional(),
  })
  .refine(
    (value) => value.hostId !== undefined || value.stationId !== undefined,
    { message: 'Expected hostId (or legacy stationId) in webhook envelope' }
  )
  .transform(({ stationId, hostId, ...rest }) => ({
    ...rest,
    hostId: hostId ?? (stationId as string),
  }));

export type OutpostWakeDeliverable = Readonly<{
  correlationId: string | null;
  eventId: string;
  kind: WebhookEnvelope['kind'];
  occurredAt: string;
  sep3415EventType: string;
  source: 'dispatch-next';
  hostId: string;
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
  hostId: envelope.hostId,
  kind: envelope.kind,
  occurredAt: envelope.occurredAt,
  sep3415EventType: `dispatch.${envelope.kind}`,
  source: 'dispatch-next',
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
  maxBodyBytes?: number;
  nowSec?: () => number;
  onWake: (wake: OutpostWakeDeliverable) => void | Promise<void>;
  secret: string;
  toleranceSec?: number;
}>;

const readBoundedBody = async (
  request: Request,
  maxBodyBytes: number
): Promise<Readonly<{ ok: true; text: string }> | Readonly<{ ok: false }>> => {
  if (request.body === null) {
    return { ok: true, text: '' };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBodyBytes) {
        await reader.cancel();
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder('utf-8').decode(merged) };
};

/**
 * HTTP request handler implementing the Outpost wake bridge receiver:
 * validates Standard Webhooks headers and body size BEFORE buffering,
 * verifies Standard Webhooks signatures (`webhook-id`, `webhook-timestamp`,
 * `webhook-signature`), parses the normalized Dispatch lifecycle envelope,
 * deduplicates by `webhook-id`, and dispatches an Outpost SEP-3415 wake.
 */
export const createOutpostWakeBridgeHandler = (
  options: OutpostWakeBridgeOptions
): ((request: Request) => Promise<Response>) => {
  const seenWebhookIds = new Set<string>();
  const wakesInFlight = new Map<string, Promise<void>>();
  const maxBodyBytes = Math.max(
    1024,
    options.maxBodyBytes ?? DEFAULT_MAX_WEBHOOK_BODY_BYTES
  );
  const toleranceSec = options.toleranceSec ?? DEFAULT_SIGNATURE_TOLERANCE_SEC;
  const secretValid = validateWebhookSecret(options.secret).isOk();

  return async (request: Request): Promise<Response> => {
    if (request.method !== 'POST') {
      return Response.json({ error: 'method_not_allowed' }, { status: 405 });
    }
    // Fail fast on missing/stale signature headers or invalid secret BEFORE buffering the body.
    const webhookId = request.headers.get('webhook-id');
    const timestampHeader = request.headers.get('webhook-timestamp');
    const signatureHeader = request.headers.get('webhook-signature');
    if (!secretValid || !webhookId || !timestampHeader || !signatureHeader) {
      return Response.json({ error: 'invalid_signature' }, { status: 401 });
    }
    const timestampSec = Number.parseInt(timestampHeader, 10);
    const nowSec = options.nowSec?.() ?? Math.floor(Date.now() / 1000);
    if (
      !Number.isSafeInteger(timestampSec) ||
      timestampSec <= 0 ||
      Math.abs(nowSec - timestampSec) > toleranceSec
    ) {
      return Response.json({ error: 'invalid_signature' }, { status: 401 });
    }

    const contentLengthRaw = request.headers.get('content-length');
    if (contentLengthRaw !== null) {
      const declaredBytes = Number.parseInt(contentLengthRaw, 10);
      if (Number.isFinite(declaredBytes) && declaredBytes > maxBodyBytes) {
        return Response.json({ error: 'payload_too_large' }, { status: 413 });
      }
    }

    const bodyResult = await readBoundedBody(request, maxBodyBytes);
    if (!bodyResult.ok) {
      return Response.json({ error: 'payload_too_large' }, { status: 413 });
    }
    const rawBody = bodyResult.text;

    const verified = verifyStandardWebhookSignature({
      nowSec,
      payload: rawBody,
      secret: options.secret,
      signatureHeader,
      timestampHeader,
      toleranceSec,
      webhookIdHeader: webhookId,
    });
    if (!verified) {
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
    // A redelivery that overlaps the first wake shares its outcome.
    const inFlight = wakesInFlight.get(webhookId);
    if (inFlight !== undefined) {
      await inFlight;
      return Response.json({ deduplicated: true, ok: true, webhookId });
    }
    const wake = formatOutpostWakeDeliverable(webhookId, envelope.data);
    const delivery = (async () => {
      await options.onWake(wake);
    })();
    wakesInFlight.set(webhookId, delivery);
    try {
      await delivery;
      seenWebhookIds.add(webhookId);
    } finally {
      wakesInFlight.delete(webhookId);
    }
    return Response.json({
      correlationId: wake.correlationId,
      deduplicated: false,
      ok: true,
      sep3415EventType: wake.sep3415EventType,
      webhookId,
    });
  };
};
