import { topo } from '@ontrails/core';

import * as inboxListModule from './inbox-list.js';
import * as messageAttemptsModule from './message-attempts.js';
import * as messageReceiveModule from './message-receive.js';
import * as messageSendModule from './message-send.js';
import * as messageShowModule from './message-show.js';
import * as identityResources from '../services/identity.js';

export { inboxList } from './inbox-list.js';
export {
  attemptReconcile,
  attemptRetryAllow,
  attemptShow,
  messageAttempts,
} from './message-attempts.js';
export { messageAck, messageRead, messageReply } from './message-receive.js';
export { messageSend } from './message-send.js';
export { messageShow } from './message-show.js';

export const operatorMessagingTrails = {
  attemptReconcile: messageAttemptsModule.attemptReconcile,
  attemptRetryAllow: messageAttemptsModule.attemptRetryAllow,
  attemptShow: messageAttemptsModule.attemptShow,
  inboxList: inboxListModule.inboxList,
  messageAck: messageReceiveModule.messageAck,
  messageAttempts: messageAttemptsModule.messageAttempts,
  messageRead: messageReceiveModule.messageRead,
  messageReply: messageReceiveModule.messageReply,
  messageSend: messageSendModule.messageSend,
  messageShow: messageShowModule.messageShow,
};

/** Focused graph for surface tests; the root app collects these modules later. */
export const operatorMessagingApp = topo(
  'dispatch-next',
  operatorMessagingTrails,
  identityResources
);
