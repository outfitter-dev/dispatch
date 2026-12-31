import type { HostedPrincipal } from './auth.js';
import { originFingerprint } from './correspondence-origin.js';
import type { CorrespondenceOrigin } from './correspondence-origin.js';

export type DedicatedSessionResolver = (
  principal: HostedPrincipal
) => Promise<CorrespondenceOrigin | null>;

/** A wait cannot release private output after its grant or exclusive mailbox changes. */
export const quietResponseAuthorized = async (
  authenticate: (
    authorization: string | null
  ) => Promise<HostedPrincipal | null>,
  authorization: string | null,
  initial: HostedPrincipal,
  dedicated: DedicatedSessionResolver | undefined,
  initialOrigin: CorrespondenceOrigin | undefined,
  sessionChecks: readonly (() => unknown)[]
): Promise<boolean> => {
  const current = await authenticate(authorization);
  if (
    !current ||
    current.tenantId !== initial.tenantId ||
    current.grantId !== initial.grantId ||
    current.actorId !== initial.actorId ||
    initial.scopes.some((scope) => !current.scopes.includes(scope))
  ) {
    return false;
  }
  try {
    for (const check of sessionChecks) {
      check();
    }
  } catch {
    return false;
  }
  if (dedicated && initialOrigin) {
    try {
      const resolved = await dedicated(current);
      return (
        !!resolved &&
        originFingerprint(resolved) === originFingerprint(initialOrigin)
      );
    } catch {
      return false;
    }
  }
  return true;
};

/** Keep GET streams alive until consumed or cancelled, then close their SDK handler. */
export const quietStreamResponse = async (
  response: Response,
  headers: Headers,
  finish: () => Promise<void>
): Promise<Response> => {
  const options = {
    headers,
    status: response.status,
    statusText: response.statusText,
  };
  if (!response.body) {
    await finish();
    return new Response(null, options);
  }
  const reader = response.body.getReader();
  return new Response(
    new ReadableStream({
      async cancel(reason) {
        await reader.cancel(reason);
        await finish();
      },
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) {
            controller.close();
            await finish();
          } else {
            controller.enqueue(next.value);
          }
        } catch (error) {
          controller.error(error);
          await finish();
        }
      },
    }),
    options
  );
};
