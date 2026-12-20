import { Result, trail } from '@ontrails/core';
import type { TrailsError } from '@ontrails/core';
import { z } from 'zod';

import { listInbox } from '../messaging/actions.js';
import { operatorPrincipal, withBoundActor } from '../messaging/context.js';
import {
  messageSchema,
  operatorActorInput,
  pageLimitInput,
} from '../messaging/schemas.js';
import { identityStoreResource } from '../services/identity.js';
import { inboxServicesFrom } from '../services/inbox.js';
import type { AddressedMessage } from '../store/inbox/index.js';
import { dispatchScopes } from '../permits.js';

const listFields = {
  after: z.string().min(1).optional().describe('Prior message ID cursor'),
  limit: pageLimitInput,
};
const output = z.object({
  messages: z.array(messageSchema),
  nextCursor: z.string().nullable(),
});

const renderPage = (page: {
  readonly items: readonly z.infer<typeof messageSchema>[];
  readonly nextCursor: string | null;
}) => ({ messages: page.items, nextCursor: page.nextCursor });

export const inboxList = trail('inbox.list', {
  description: 'List a bounded page from one actor inbox as a local operator',
  examples: [
    {
      error: 'NotFoundError',
      input: {
        actorId: 'rs_00000000000000000000000001',
        operatorReference: 'operator/example',
      },
      name: 'Missing local actor',
    },
  ],
  implementation: (
    input,
    context
  ): Result<
    { messages: readonly AddressedMessage[]; nextCursor: string | null },
    TrailsError
  > => {
    const resolved = inboxServicesFrom(context);
    if (resolved.isErr()) {
      return resolved;
    }
    const services = resolved.value;
    const actor = operatorPrincipal(services, context, input);
    if (actor.isErr()) {
      return actor;
    }
    const listed = listInbox(services, actor.value, input);
    return listed.isErr()
      ? Result.err(listed.error)
      : Result.ok(renderPage(listed.value));
  },
  input: z.object({ ...operatorActorInput, ...listFields }),
  intent: 'read',
  output,
  permit: { scopes: [dispatchScopes.read] },
  resources: [identityStoreResource],
});

export const createActorInboxList = () =>
  trail('inbox.list', {
    description: 'List a bounded page from the inbox bound to this MCP process',
    implementation: (
      input,
      context
    ): Result<
      { messages: readonly AddressedMessage[]; nextCursor: string | null },
      TrailsError
    > => {
      const resolved = inboxServicesFrom(context);
      if (resolved.isErr()) {
        return resolved;
      }
      const services = resolved.value;
      return withBoundActor(services, context, (actor) => {
        const listed = listInbox(services, actor, input);
        return listed.isErr()
          ? Result.err(listed.error)
          : Result.ok(renderPage(listed.value));
      });
    },
    input: z.object(listFields),
    intent: 'read',
    output,
    permit: { scopes: [dispatchScopes.read] },
    resources: [identityStoreResource],
  });
