import type { BasePermit } from '@ontrails/core';

/**
 * Permit scopes for the local Dispatch topo. Hosted trails use their own
 * `dispatch:<area>:<verb>` scopes; these stay under `dispatch:local:` so a
 * local permit never satisfies a hosted trail.
 */
export const dispatchScopes = {
  /** Register or authorize agents and enroll hosts and projects. */
  admin: 'dispatch:local:admin',
  /** Send, reply to, acknowledge, deliver, and reconcile messages. */
  message: 'dispatch:local:message',
  /** Read agents, messages, events, attempts, and runtime state. */
  read: 'dispatch:local:read',
  /** Start, launch, attach, stop, and archive runtime agents and workspaces. */
  runtime: 'dispatch:local:runtime',
} as const;

export type DispatchScope =
  (typeof dispatchScopes)[keyof typeof dispatchScopes];

/** Every local scope, in a stable order. */
export const allDispatchScopes: readonly DispatchScope[] = [
  dispatchScopes.read,
  dispatchScopes.message,
  dispatchScopes.runtime,
  dispatchScopes.admin,
];

/**
 * The permit a local operator surface grants: the CLI, the stdio MCP server,
 * and in-process trail calls. It holds every local scope, which keeps today's
 * access while each trail declares the scope it needs.
 */
export const localOperatorPermit = (id: string): BasePermit => ({
  actors: [],
  id,
  scopes: [...allDispatchScopes],
});

/** Scopes an actor MCP boundary grants: its inbox reads and message writes. */
export const actorScopes: readonly DispatchScope[] = [
  dispatchScopes.read,
  dispatchScopes.message,
];

/** Builds the permit for an actor MCP boundary, which only serves messaging trails. */
export const actorPermit = (id: string): BasePermit => ({
  actors: [],
  id,
  scopes: [...actorScopes],
});
