import { z } from 'zod';

import { boundedCursorSchema } from '../inspection/cursor.js';

const provider = z.enum(['claude', 'codex']);
const count = z.number().int().nonnegative();
const id = z.number().int().positive();
const kind = z.enum([
  'user',
  'assistant',
  'tool_call',
  'tool_result',
  'system',
]);
const date = z.iso.datetime({ offset: true });

export const indexInput = z.object({
  clear: z
    .boolean()
    .optional()
    .describe('Remove only this source’s rebuildable index entries'),
  confirm: z.boolean().optional().describe('Confirm clear for one source ID'),
  path: z
    .string()
    .min(1)
    .max(4096)
    .optional()
    .describe('Absolute JSONL file in the selected provider profile'),
  provider: provider.optional(),
  sourceId: id
    .optional()
    .describe('Continue a previously indexed file by local source ID'),
});
export type IndexInput = z.infer<typeof indexInput>;

export const indexOutput = z.object({
  bytesRead: count,
  partial: z.boolean(),
  removed: count,
  saturated: z.boolean(),
  sourceIds: z.array(id),
  unavailable: count,
});
export type IndexOutput = z.infer<typeof indexOutput>;

export const historyInput = z.object({
  agentId: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe('Exact Dispatch conversation ID or native session ID'),
  cursor: boundedCursorSchema.optional(),
  filePath: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe('Literal path fragment'),
  from: date.optional().describe('Inclusive ISO timestamp'),
  itemType: kind.optional(),
  limit: z.number().int().min(1).max(50).default(20),
  mode: z.enum(['list', 'read', 'search']).default('list'),
  provider: provider.optional(),
  sourceId: id.optional(),
  text: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe('Literal text fragment, case-insensitive for ASCII'),
  to: date.optional().describe('Exclusive ISO timestamp'),
  tool: z.string().min(1).max(128).optional(),
});
export type HistoryInput = z.infer<typeof historyInput>;

const source = z.object({
  agentId: z.string().nullable(),
  device: z.string(),
  gaps: count,
  id,
  indexedAt: z.string(),
  inode: z.string(),
  itemCount: count,
  modifiedAt: z.string(),
  nativeId: z.string().nullable(),
  offset: count,
  provider,
  size: count,
  status: z.enum(['complete', 'partial', 'stale']),
  tailStart: count,
});

export const historyOutput = z.object({
  items: z.array(
    z.object({
      filePath: z.string().nullable(),
      kind,
      offset: count,
      ordinal: count,
      sourceId: id,
      text: z.string(),
      timestamp: z.string().nullable(),
      tool: z.string().nullable(),
      truncated: z.boolean(),
    })
  ),
  nextCursor: boundedCursorSchema.nullable(),
  partial: z.boolean(),
  sources: z.array(source),
  stale: z.boolean(),
});
export type HistoryOutput = z.infer<typeof historyOutput>;
