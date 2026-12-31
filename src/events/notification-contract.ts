import { z } from 'zod';

const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/u);
const runId = z.string().trim().min(1).max(256);
const conversation = z.string().regex(/^rs_[0-7][0-9a-hjkmnp-tv-z]{25}$/u);
const signal = z.enum([
  'session.completed',
  'session.blocked',
  'session.exited',
  'session.turn_stopped',
]);

// Only accept plain summaries. Links travel separately, never with credentials,
// query strings, fragments, or arbitrary redirects.
const privateText =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|:\/\/|www\.|[?&#][^\s]*=|-----BEGIN |\b(?:bearer\s+|(?:api[_-]?key|token|secret|password|authorization)\s*[:=]|sk-[\w-]{8,}|gh[pousr]_\w{8,}|github_pat_|xox[baprs]-|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.)|[_-](?:token|secret|key|password)\s*[:=]/iu;
const asksForReceipt =
  /\b(?:please\s+(?:ack(?:nowledge)?|reply|confirm)|confirm\s+(?:receipt|you received)|(?:send|return|request)\s+(?:an?\s+)?ack(?:nowledg(?:e)?ment)?)\b/iu;
const plainText = (limit: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .refine(
      (value) => !privateText.test(value) && !asksForReceipt.test(value),
      'Use one short paragraph without credentials, URLs or receipt requests'
    );
const link = z
  .string()
  .max(300)
  .regex(
    /^https:\/\/(?:github\.com\/[A-Za-z0-9-]+\/(?!\.{1,2}\/)[\w.-]+\/(?:issues|pull)\/[1-9]\d*|linear\.app\/[\w-]+\/issue\/[A-Z][A-Z0-9]*-\d+(?:\/[a-z0-9-]+)?)$/u
  );
const links = z.array(link).max(4);

const fields = {
  action: z.enum(['subscribe', 'show', 'cancel', 'complete']),
  confirm: z.boolean(),
  links,
  name: plainText(80).describe('Short public session name'),
  operationKey: key.describe(
    'Stable completion key. Reuse only when replaying the same result.'
  ),
  repeat: z.boolean(),
  result: plainText(600),
  runId: runId.describe(
    'Restrict to an exact run correlation or managed launch key. Unattributed events do not match.'
  ),
  signals: z.array(signal).min(1).max(4),
  sourceId: conversation.describe('Canonical Dispatch session ID'),
  subscriptionId: key.describe(
    'A stable local name for this subscription. Reuse it only for the same request.'
  ),
  targetId: conversation.describe(
    'Canonical ID of the enrolled Claude Project thread'
  ),
};

// Trails projects named CLI flags from the object. Check the exact permitted
// combinations again before any write so irrelevant fields cannot change scope.
export const notifyInput = z
  .strictObject(fields)
  .partial()
  .extend({ action: fields.action, subscriptionId: fields.subscriptionId });
const selector = notifyInput.pick({ subscriptionId: true });
const subscribe = selector.extend({
  action: z.literal('subscribe'),
  confirm: z.literal(true),
  links: links.default([]),
  name: fields.name,
  repeat: fields.repeat.default(false),
  runId: runId.optional(),
  signals: fields.signals.default([
    'session.completed',
    'session.blocked',
    'session.exited',
  ]),
  sourceId: fields.sourceId,
  targetId: fields.targetId,
});
export const notifyRequest = z.discriminatedUnion('action', [
  subscribe,
  selector.extend({
    action: z.literal('complete'),
    links: links.optional(),
    operationKey: key,
    result: fields.result,
    runId: runId.optional(),
    sourceId: fields.sourceId,
  }),
  selector.extend({ action: z.literal('show') }),
  selector.extend({ action: z.literal('cancel') }),
]);
export type Subscribe = z.infer<typeof subscribe>;
export type NotifyRequest = z.infer<typeof notifyRequest>;

export const firingSchema = z.object({
  correlationId: z.string(),
  links,
  occurredAt: z.string(),
  result: fields.result,
  signal,
});
export type Firing = z.infer<typeof firingSchema>;

const delivery = z.object({
  attemptId: z.string().nullable(),
  messageId: z.string().nullable(),
  status: z.enum([
    'pending',
    'held',
    'reserved',
    'submitting',
    'accepted_pending',
    'unknown',
    'rejected',
  ]),
});

export const subscriptionSchema = subscribe
  .omit({ action: true, confirm: true })
  .extend({
    // Stored public fields must remain inspectable and cancellable after input
    // restrictions change. Submission always revalidates the strict request.
    fireCount: z.number().int().nonnegative(),
    latest: firingSchema
      .extend({
        delivery: delivery.nullable(),
        links: z.array(z.string().max(300)).max(4),
        result: z.string().min(1).max(600),
      })
      .nullable(),
    links: z.array(z.string().max(300)).max(4),
    name: z.string().min(1).max(80).describe('Short public session name'),
    state: z.enum(['active', 'cancelled', 'fired']),
  });
export type Subscription = z.infer<typeof subscriptionSchema>;
