import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  writeFileSync,
} from 'node:fs';
import { z } from 'zod';

import type { pinDeployment } from './staging.js';

/** Reserve before upload. A timeout or failed readback must leave the name held. */
export const recordUpload = async (
  path: string,
  name: string,
  target: string,
  deploy: () => unknown,
  identify: (output: unknown) => Promise<ReturnType<typeof pinDeployment>>
) => {
  if (existsSync(path)) {
    throw new Error('Receipt already exists');
  }
  const file = openSync(`${path}.attempt`, 'wx', 0o600);
  try {
    writeFileSync(file, `${JSON.stringify({ name, target })}\n`);
    fsyncSync(file);
    const output = deploy();
    const version = z
      .object({
        version_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        worker_name: z.literal(name),
      })
      .parse(output);
    writeFileSync(file, `${JSON.stringify(version)}\n`);
    fsyncSync(file);
    const receipt = await identify(output);
    writeFileSync(path, JSON.stringify({ ...receipt, target }), {
      flag: 'wx',
      mode: 0o600,
    });
  } finally {
    closeSync(file);
  }
};
