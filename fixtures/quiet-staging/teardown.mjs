import { digest, invocation, readPrivate } from './operator.mjs';
import { stagingAccount } from './staging-account.js';

try {
  const { plan, apply, confirm, receiptPath } = invocation('teardown');
  if (receiptPath === undefined) {
    console.log(
      'DRY RUN only. Verify ownership, dependencies and version. Delete one Worker without force and verify its namespace is gone.'
    );
  } else {
    const receipt = readPrivate(receiptPath);
    if (receipt.target !== digest(plan) || receipt.worker_name !== plan.name) {
      throw new Error('Receipt mismatch');
    }
    const token = confirm(receipt);
    if (apply) {
      await stagingAccount(plan, token, fetch).teardown(receipt);
      console.log('Verified absence of the Worker and its SQLite namespace.');
    }
  }
} catch {
  console.error(
    'Teardown unverified. Stop and reconcile the exact deployment, its dependencies and namespace.'
  );
  process.exitCode = 1;
}
