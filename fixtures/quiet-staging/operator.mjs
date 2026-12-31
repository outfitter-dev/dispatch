import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from 'node:fs';

import { createPlan, parseInvocation } from './staging.js';

export const digest = (input) =>
  createHash('sha256').update(JSON.stringify(input)).digest('hex');

export const readPrivate = (path) => {
  const fd = openSync(
    path,
    constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK
  );
  try {
    const file = fstatSync(fd);
    if (
      !file.isFile() ||
      file.nlink !== 1 ||
      file.uid !== process.getuid?.() ||
      file.mode % 0o1000 !== 0o600 ||
      file.size > 65_536
    ) {
      throw new Error('Expected a private owner-only plan or receipt');
    }
    return JSON.parse(readFileSync(fd, 'utf-8'));
  } finally {
    closeSync(fd);
  }
};

export const invocation = (action) => {
  const args = parseInvocation(process.argv.slice(2));
  const plan = createPlan(
    args.file
      ? readPrivate(args.file)
      : {
          accountId: '0'.repeat(32),
          authOrigin: 'https://auth.example.test',
          name: 'dispatch-quiet-0000000000000000',
          operatorHash: '0'.repeat(64),
          subdomain: 'example',
        },
    action === 'teardown' ? 0 : Date.now()
  );
  return {
    apply: args.apply,
    confirm(evidence) {
      const key = `${action}:${digest([plan, evidence])}`;
      if (!args.apply) {
        console.log(
          'DRY RUN',
          plan.name,
          plan.bindings.CONNECTOR_ACCESS ?? 'inventory',
          key
        );
        return;
      }
      if (
        args.confirmation !== key ||
        plan.name === 'dispatch-quiet-0000000000000000' ||
        !process.env.CLOUDFLARE_API_TOKEN
      ) {
        throw new Error('Missing exact target confirmation or scoped token');
      }
      return process.env.CLOUDFLARE_API_TOKEN;
    },
    plan,
    receiptPath: args.file && `${args.file}.receipt`,
  };
};
