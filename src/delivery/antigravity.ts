import { fileURLToPath } from 'node:url';

import * as Trails from '@ontrails/core';

import { withLocalAcpSession } from '../providers/acp-client.js';
import {
  antigravitySessionOptions,
  claimAntigravityDelivery,
  releaseAntigravityDelivery,
} from '../runtime/antigravity.js';
import type { InboxStore } from '../store/inbox/store.js';
import type {
  AddressedMessage,
  DeliveryAttempt,
} from '../store/inbox/types.js';
import type { IdentityStore } from '../store/identity/store.js';

const scope = 'antigravity-acp';

type DeliveryInput = Readonly<{
  idempotencyKey: string;
  identity: IdentityStore;
  inbox: InboxStore;
  localStationId: string;
  message: AddressedMessage;
  connect?: typeof withLocalAcpSession;
}>;

const acknowledgementServer = (
  database: string,
  messageId: string,
  attempt: DeliveryAttempt
) => ({
  args: [
    '--no-env-file',
    '--cwd',
    fileURLToPath(new URL('../..', import.meta.url)),
    fileURLToPath(new URL('../../bin/mcp-actor.ts', import.meta.url)),
  ],
  command: process.execPath,
  env: Object.entries({
    DISPATCH_NEXT_ACTOR_ACK_MESSAGE: messageId,
    DISPATCH_NEXT_ACTOR_GENERATION: String(attempt.bindingGeneration),
    DISPATCH_NEXT_ACTOR_ID: attempt.targetActorId,
    DISPATCH_NEXT_ACTOR_NATIVE_ID: attempt.targetNativeConversationId,
    DISPATCH_NEXT_ACTOR_PROFILE: attempt.profileKey,
    DISPATCH_NEXT_ACTOR_PROVIDER: 'antigravity',
    DISPATCH_NEXT_DB: database,
  }).map(([name, value]) => ({ name, value })),
  name: 'dispatch',
});

export const deliverAntigravityMessage = async (input: DeliveryInput) => {
  const { identity, inbox, message } = input;
  if (
    message.stationId !== input.localStationId ||
    message.recipientProvider !== 'antigravity'
  ) {
    return Trails.Result.err(
      new Trails.ValidationError(
        'Antigravity delivery requires an enrolled local recipient'
      )
    );
  }
  const reserved = inbox.reserveAttempt({
    idempotencyKey: input.idempotencyKey,
    messageId: message.id,
    scope,
  });
  if (reserved.isErr() || reserved.value.status !== 'reserved') {
    return reserved;
  }
  const attempt = reserved.value;
  const enrollment = claimAntigravityDelivery(identity, {
    actorId: attempt.targetActorId,
    nativeSessionId: attempt.targetNativeConversationId,
    profile: attempt.profileKey,
    stationId: message.stationId,
  });
  if (enrollment === null) {
    return Trails.Result.err(
      new Trails.ConflictError(
        'Antigravity session is busy, held for inspection, or no longer enrolled'
      )
    );
  }
  try {
    const connect = input.connect ?? withLocalAcpSession;
    let ackApproved = false;
    let submissionStarted = false;
    try {
      const result = await connect(
        {
          ...antigravitySessionOptions(enrollment),
          allowToolOnce: ({ name, rawInput }) => {
            if (
              ackApproved ||
              name !== 'mcp_dispatch_dispatch_next_message_ack' ||
              typeof rawInput !== 'object' ||
              rawInput === null ||
              !('messageId' in rawInput) ||
              rawInput.messageId !== message.id
            ) {
              return false;
            }
            ackApproved = true;
            return true;
          },
          mcpServers: [
            acknowledgementServer(
              identity.databaseConnection().filename,
              message.id,
              attempt
            ),
          ],
          sessionId: attempt.targetNativeConversationId,
        },
        async (session) => {
          const begun = inbox.beginSubmission(attempt.id);
          if (begun.isErr()) {
            return begun;
          }
          submissionStarted = true;
          const response = await session.prompt(
            [
              `Dispatch addressed message ${message.id}`,
              '',
              message.body,
              '',
              `Use the Dispatch MCP message_ack tool with messageId ${message.id} to explicitly acknowledge receipt.`,
            ].join('\n')
          );
          return Trails.Result.ok(response);
        }
      );
      if (result.isErr()) {
        return result;
      }
      return result.value.stopReason === 'end_turn'
        ? inbox.recordAcceptedPending({
            attemptId: attempt.id,
            receiptId: `agy-acp:${attempt.id}`,
          })
        : inbox.recordUnknown({
            attemptId: attempt.id,
            reason: 'provider_result_unavailable',
          });
    } catch {
      if (!submissionStarted) {
        return Trails.Result.err(
          new Trails.ConflictError(
            'Could not load the Antigravity session. Restore the session and retry with the same delivery key.'
          )
        );
      }
      return inbox.recordUnknown({
        attemptId: attempt.id,
        reason: 'provider_result_unavailable',
      });
    }
  } finally {
    releaseAntigravityDelivery(identity, enrollment.id);
  }
};
