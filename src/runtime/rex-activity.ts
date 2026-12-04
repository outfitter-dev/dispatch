import { z } from 'zod';

export const rexBlockId = z.string().regex(/^block:[a-z0-9-]+$/);
const rexWindowId = z.string().regex(/^window:[a-z0-9-]+$/);
export const rexProcessId = z.number().int().positive().max(2_147_483_647);
export const rexProcessGeneration = z.string().min(1).max(64);
const attention = z.enum(['auth', 'permission', 'question']);

export const rexFocusReceipt = z.object({
  blockId: rexBlockId,
  windowId: rexWindowId,
});

export const rexActivityRow = rexFocusReceipt.extend({
  attention: attention.nullable(),
  processGeneration: rexProcessGeneration.nullable(),
  processPid: rexProcessId.nullable(),
  reportedAt: z.string().nullable(),
  state: z.enum([
    'working',
    'waiting_for_input',
    'ready',
    'error',
    'exited',
    'unknown',
  ]),
});

const processIdentity = z.object({
  name: z.string(),
  pid: rexProcessId,
});

const recordSchema = z.object({
  app: z.string().optional(),
  id: z.string().nullish(),
  kind: z.string().nullish(),
  owner: z.object({ pid: rexProcessId }).nullish(),
  state: z.string(),
  updated_at: z.string(),
});

export const rexActivityPane = z.object({
  block_id: rexBlockId,
  process: z.object({
    foreground: processIdentity.nullish(),
    last_exit: z.object({ exit_code: z.number().int() }).nullish(),
  }),
  process_generation: rexProcessGeneration.nullish(),
  records: z.array(recordSchema).or(z.strictObject({}).transform(() => [])),
  window_id: rexWindowId,
});

const stateByReport = new Map<string, z.infer<typeof rexActivityRow>['state']>([
  ['blocked', 'waiting_for_input'],
  ['done', 'ready'],
  ['error', 'error'],
  ['idle', 'ready'],
  ['working', 'working'],
]);

// agy can swap its executable while updating and leave the current process
// running under the original binary with a timestamped .old suffix.
const isAntigravity = (name: string) =>
  /^agy(?:\.exe|\.[0-9]+\.old)?$/.test(name);

export const projectRexActivity = (
  pane: z.infer<typeof rexActivityPane>
): z.infer<typeof rexActivityRow> | null => {
  const location = { blockId: pane.block_id, windowId: pane.window_id };
  if (pane.process.last_exit) {
    return pane.records.some((record) => record.app === 'antigravity')
      ? {
          ...location,
          attention: null,
          processGeneration: null,
          processPid: null,
          reportedAt: null,
          state: 'exited',
        }
      : null;
  }

  const { foreground } = pane.process;
  if (!foreground || !isAntigravity(foreground.name)) {
    return null;
  }
  const record = pane.records.find(
    (item) =>
      item.app === 'antigravity' &&
      !item.id &&
      item.owner?.pid === foreground.pid
  );
  return {
    ...location,
    attention:
      record?.state === 'blocked'
        ? (attention.safeParse(record.kind).data ?? null)
        : null,
    processGeneration: pane.process_generation ?? null,
    processPid: foreground.pid,
    reportedAt: record?.updated_at ?? null,
    state: stateByReport.get(record?.state ?? '') ?? 'unknown',
  };
};
