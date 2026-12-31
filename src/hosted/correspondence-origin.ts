import { createHash } from 'node:crypto';
import { z } from 'zod';

import type { HostedSqlDatabase } from './sql.js';

// Keep origin evidence private to the gateway. Liveness, transport IDs and
// rotating credentials must not change ownership of an admitted operation.
const identifier = z.string().min(1).max(256);
const originSchema = z.object({
  bindingGeneration: z.number().int().positive(),
  conversationId: identifier,
  hostId: identifier.optional(),
  hostIncarnation: identifier.optional(),
  routeFingerprint: identifier,
});
export type CorrespondenceOrigin = Readonly<z.infer<typeof originSchema>>;

export const originFingerprint = (origin: CorrespondenceOrigin) =>
  createHash('sha256')
    .update(JSON.stringify(originSchema.parse(origin)))
    .digest('hex');

export const createOriginBindings = (database: HostedSqlDatabase) => {
  database.run(`CREATE TABLE IF NOT EXISTS hosted_correspondence_origins (
    operation_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL
  ) STRICT`);
  const insert = database.query(
    'INSERT INTO hosted_correspondence_origins VALUES (?, ?)'
  );
  const stored = database.query<{ fingerprint: string }, [string]>(
    'SELECT fingerprint FROM hosted_correspondence_origins WHERE operation_id = ?'
  );
  return {
    freeze(id: string, origin: CorrespondenceOrigin) {
      insert.run(id, originFingerprint(origin));
    },
    matches(id: string, origin: CorrespondenceOrigin) {
      // Do not backfill old receipts from the coordinator of the day.
      return stored.get(id)?.fingerprint === originFingerprint(origin);
    },
  };
};
