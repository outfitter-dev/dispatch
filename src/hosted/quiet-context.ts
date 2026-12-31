import { AuthError, Result } from '@ontrails/core';

import { MailboxRefusalError } from './correspondence-retention.js';
import type { HostedPrincipal } from './auth.js';

export const QUIET_LINK_SCOPE = 'dispatch:session:link';
export const QUIET_SEND_SCOPE = 'dispatch:message:send';
export const QUIET_READ_SCOPE = 'dispatch:message:read';
export const quietScopes = [
  QUIET_LINK_SCOPE,
  QUIET_SEND_SCOPE,
  QUIET_READ_SCOPE,
];
export const QUIET_CAPABILITY_META = 'dispatch/sessionCapability';
export const QUIET_CAPABILITY_HEADER = 'dispatch-session-capability';

export interface QuietCaller {
  readonly actorId: string;
  readonly grantId: string;
  readonly tenantId: string;
  readonly sessionMarker: string;
}

export interface QuietInvocation {
  readonly principal: HostedPrincipal;
  readonly caller: QuietCaller;
  readonly capability: string;
  readonly dedicatedConversationId: string | null;
  readonly validateGrant: () => Promise<boolean>;
  readonly checkBeforeRelease: (check: () => void) => void;
  readonly requireSession: () => void;
  readonly reserveCapability: () => void;
  readonly setCapability: (value: string) => void;
}

/** Provider metadata correlates a request. Only the verified grant or capability supplies authority. */
export const quietSessionMarker = (
  meta: Readonly<Record<string, unknown>> | undefined
): string | null => {
  const value = meta?.['com.anthropic/session'] ?? meta?.['dispatch/session'];
  return typeof value === 'string' && value.trim() && value.length <= 1024
    ? value
    : null;
};

/** Service failures must not echo native routes, credentials or storage details. */
export const quietResult = async <T>(operation: () => T | Promise<T>) => {
  try {
    return Result.ok(await operation());
  } catch (error) {
    return Result.err(
      new AuthError(
        error instanceof MailboxRefusalError
          ? error.code
          : 'Session operation is unavailable'
      )
    );
  }
};
