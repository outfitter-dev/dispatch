import { AuthError, NotFoundError, Result, topo, trail } from '@ontrails/core';
import type { BasePermit } from '@ontrails/core';
import { z } from 'zod';

import type { HostedPrincipal } from './auth.js';

export const HOSTED_INVENTORY_SCOPE = 'dispatch:inventory:read';
export const hostedInventoryIds = [
  'hosted.inventory.list',
  'hosted.inventory.get',
] as const;
const entrySchema = z.strictObject({
  id: z.string().min(1).max(256),
  label: z.string().max(128),
  state: z.enum(['available', 'offline', 'unknown']),
});
export type HostedInventoryEntry = z.infer<typeof entrySchema>;
export interface HostedInventoryRow extends HostedInventoryEntry {
  readonly tenantId: string;
  readonly grantId: string;
  readonly actorId: string;
}
export type HostedInventoryReader = (
  principal: Pick<HostedInventoryRow, 'tenantId' | 'grantId' | 'actorId'>
) => readonly HostedInventoryRow[];

export const hostedPrincipalPermit = (
  principal: HostedPrincipal
): BasePermit => ({
  actors: [{ id: principal.actorId, kind: 'unknown', verified: true }],
  expiresAt: principal.expiresAt,
  id: principal.grantId,
  issuer: principal.issuer,
  scopes: principal.scopes,
  tenantId: principal.tenantId,
});

const visible = (
  reader: HostedInventoryReader,
  permit: BasePermit | undefined
) => {
  const actor = permit?.actors[0];
  if (
    !permit?.tenantId ||
    !actor?.verified ||
    !permit.scopes.includes(HOSTED_INVENTORY_SCOPE)
  ) {
    return Result.err(new AuthError('An active inventory grant is required'));
  }
  const rows = reader({
    actorId: actor.id,
    grantId: permit.id,
    tenantId: permit.tenantId,
  }).filter(
    (row) =>
      row.tenantId === permit.tenantId &&
      row.grantId === permit.id &&
      row.actorId === actor.id
  );
  return Result.ok(
    rows
      .map(({ id, label, state }) => entrySchema.parse({ id, label, state }))
      .toSorted((a, b) => a.id.localeCompare(b.id))
  );
};

/** Authored remote operations are the source of schemas, safety annotations and manifest. */
export const createHostedInventory = (reader: HostedInventoryReader) =>
  topo('dispatch-hosted', {
    get: trail('hosted.inventory.get', {
      description:
        'Read one synthetic inventory entry visible to the authenticated grant',
      implementation(input, context) {
        const rows = visible(reader, context.permit);
        if (rows.isErr()) {
          return Result.err(rows.error);
        }
        const entry = rows.value.find((row) => row.id === input.id);
        return entry === undefined
          ? Result.err(new NotFoundError('Inventory entry is unavailable'))
          : Result.ok({ entry });
      },
      input: z.strictObject({ id: z.string().min(1).max(256) }),
      intent: 'read',
      output: z.strictObject({ entry: entrySchema }),
      permit: { scopes: [HOSTED_INVENTORY_SCOPE] },
    }),
    list: trail('hosted.inventory.list', {
      description:
        'List a bounded synthetic inventory page visible to the authenticated grant',
      implementation(input, context) {
        const rows = visible(reader, context.permit);
        if (rows.isErr()) {
          return Result.err(rows.error);
        }
        const start =
          input.after === undefined
            ? 0
            : rows.value.findIndex((row) => row.id === input.after) + 1;
        if (input.after !== undefined && start === 0) {
          return Result.err(
            new NotFoundError('Inventory cursor is unavailable')
          );
        }
        const entries = rows.value.slice(start, start + input.limit);
        return Result.ok({
          entries,
          nextCursor:
            start + entries.length < rows.value.length
              ? (entries.at(-1)?.id ?? null)
              : null,
        });
      },
      input: z.strictObject({
        after: z.string().min(1).max(256).optional(),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      intent: 'read',
      output: z.strictObject({
        entries: z.array(entrySchema).max(50),
        nextCursor: z.string().nullable(),
      }),
      permit: { scopes: [HOSTED_INVENTORY_SCOPE] },
    }),
  });
