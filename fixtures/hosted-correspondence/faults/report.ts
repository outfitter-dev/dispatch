import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  hostClientFrameSchema,
  hostServerFrameSchema,
} from '../../../src/hosted/host-wire.js';

const code = z.string().regex(/^[a-z_-]{1,48}$/);
const evidence = z.strictObject({
  diagnostic: code,
  fault: code,
  lastProven: code,
  operationId: z.uuid().nullable(),
  receipt: code,
});
type Evidence = z.infer<typeof evidence>;
export type RecordFault = (entry: Evidence) => void;

// Both entry points are self-contained synthetic programs. There is no
// target selector, provider process, ambient configuration or apply mode.
export const rehearse = async (
  role: 'mini' | 'studio',
  run: (record: RecordFault) => Promise<void>
) => {
  if (
    process.argv.length !== 2 ||
    Object.keys(process.env).some((key) => key.startsWith('DISPATCH_HOSTED_'))
  ) {
    console.error('Synthetic rehearsal refuses external inputs.');
    process.exitCode = 1;
    return;
  }
  const cases: Evidence[] = [];
  try {
    const { version } = await Bun.file(
      new URL('../../../package.json', import.meta.url)
    ).json();
    const wireSchemaSha256 = createHash('sha256')
      .update(
        JSON.stringify([
          z.toJSONSchema(hostClientFrameSchema),
          z.toJSONSchema(hostServerFrameSchema),
        ])
      )
      .digest('hex');
    await run((row) => cases.push(evidence.parse(row)));
    console.log(
      JSON.stringify({
        bun: Bun.version,
        cases,
        dispatch: version,
        issue: 'DIS-181',
        mode: 'synthetic',
        role,
        wire: 2,
        wireSchemaSha256,
      })
    );
  } catch {
    // Assertion errors may contain a full frame. Preserve only proven states.
    console.error(JSON.stringify({ cases, role, status: 'failed' }));
    process.exitCode = 1;
  }
};
