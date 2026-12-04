import { Result, trail } from '@ontrails/core';
import type { TrailContext, TrailsError } from '@ontrails/core';
import { z } from 'zod';

import { deliverAntigravityMessage } from '../delivery/antigravity.js';
import { deliverClaudeMessage } from '../delivery/claude.js';
import { deliverCodexMessage } from '../delivery/codex.js';
import { showMessage } from '../messaging/actions.js';
import { operatorPrincipal } from '../messaging/context.js';
import {
  attemptSchema,
  idempotencyInput,
  messageIdInput,
  operatorActorInput,
} from '../messaging/schemas.js';
import { identityStoreResource } from '../services/identity.js';
import { inboxServicesFrom } from '../services/inbox.js';
import type { DeliveryAttempt } from '../store/inbox/index.js';

const stationIdInput = z
  .string()
  .regex(/^st_[0-7][0-9a-hjkmnp-tv-z]{25}$/)
  .describe('Exact canonical ID of the local station performing delivery');

const deliver = async (
  input: Readonly<{
    actorId: string;
    idempotencyKey: string;
    localStationId: string;
    messageId: string;
    operatorReference: string;
  }>,
  context: TrailContext
): Promise<Result<DeliveryAttempt, TrailsError>> => {
  const resolved = inboxServicesFrom(context);
  if (resolved.isErr()) {
    return resolved;
  }
  const services = resolved.value;
  const actor = operatorPrincipal(services, context, input);
  if (actor.isErr()) {
    return actor;
  }
  const owned = showMessage(services, actor.value, {
    factLimit: 1,
    messageId: input.messageId,
  });
  if (owned.isErr()) {
    return owned;
  }
  if (owned.value.message.recipientProvider === 'antigravity') {
    return deliverAntigravityMessage({
      idempotencyKey: input.idempotencyKey,
      identity: services.identityStore,
      inbox: services.inboxStore,
      localStationId: input.localStationId,
      message: owned.value.message,
    });
  }
  const delivered =
    owned.value.message.recipientProvider === 'claude'
      ? await deliverClaudeMessage({
          idempotencyKey: input.idempotencyKey,
          inbox: services.inboxStore,
          localStationId: input.localStationId,
          messageId: input.messageId,
          socketPath: context.env?.DISPATCH_CLAUDE_CHANNEL_SOCKET ?? '',
        })
      : await deliverCodexMessage({
          codexPath: context.env?.DISPATCH_CODEX_PATH,
          idempotencyKey: input.idempotencyKey,
          inbox: services.inboxStore,
          localStationId: input.localStationId,
          messageId: input.messageId,
        });
  return delivered.isErr()
    ? Result.err(delivered.error)
    : Result.ok(delivered.value);
};

export const messageDeliver = trail('message.deliver', {
  description:
    'Submit one actor-owned message through its frozen local provider target',
  examples: [
    {
      error: 'NotFoundError',
      input: {
        actorId: 'rs_00000000000000000000000001',
        idempotencyKey: 'example-delivery',
        localStationId: 'st_00000000000000000000000001',
        messageId: 'missing',
        operatorReference: 'operator/example',
      },
      name: 'Missing local actor',
    },
  ],
  implementation: deliver,
  input: z.object({
    ...operatorActorInput,
    idempotencyKey: idempotencyInput,
    localStationId: stationIdInput,
    messageId: messageIdInput,
  }),
  intent: 'write',
  meta: { intendedSurface: 'cli-only' },
  output: attemptSchema,
  permit: 'public',
  resources: [identityStoreResource],
});
