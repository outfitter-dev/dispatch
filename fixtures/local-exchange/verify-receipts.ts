#!/usr/bin/env bun

import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const fail = (message: string): never => {
  throw new Error(message);
};

const assert: (condition: unknown, message: string) => asserts condition = (
  condition,
  message
) => {
  if (!condition) {
    fail(message);
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const record = (value: unknown, name: string): Record<string, unknown> => {
  assert(isRecord(value), `${name} must be an object`);
  return value;
};

const array = (value: unknown, name: string): unknown[] => {
  assert(Array.isArray(value), `${name} must be an array`);
  return value;
};

const readJson = async (path: string): Promise<Record<string, unknown>> =>
  record(await Bun.file(path).json(), path);

const [requested] = process.argv.slice(2);
assert(
  requested !== undefined,
  'usage: bun verify-receipts.ts /absolute/run-root'
);
assert(requested.startsWith('/'), 'run root must be absolute');
const root = realpathSync(requested);

const load = (path: string): Promise<Record<string, unknown>> =>
  readJson(join(root, path));

const manifest = await load('FINAL-MANIFEST.json');
assert(manifest.status === 'complete', 'manifest is not complete');
const manifestProduct = record(manifest.product, 'manifest.product');
assert(manifestProduct.clean === true, 'product was not clean');
assert(
  manifestProduct.head === '359202eee2fa7fcaf27360864c876d084a2b697c',
  'unexpected final source commit'
);

const manifestRoundTrip = record(
  manifest.finalRoundTrip,
  'manifest.finalRoundTrip'
);
const roundTrip = await load('phase3-final-359202e/final-roundtrip-proof.json');
assert(
  roundTrip.commit === manifestProduct.head,
  'round-trip source commit mismatch'
);
const delivery = record(roundTrip.delivery, 'roundTrip.delivery');
assert(delivery.id === manifestRoundTrip.attemptId, 'attempt ID mismatch');
assert(
  delivery.messageId === manifestRoundTrip.messageId,
  'message ID mismatch'
);
assert(
  delivery.acceptedReceiptId === manifestRoundTrip.receiptId,
  'receipt ID mismatch'
);

const claims = array(
  roundTrip.notificationClaim,
  'roundTrip.notificationClaim'
);
assert(claims.length === 1, 'expected exactly one delivery claim');
assert(
  record(claims[0], 'claim').kind === 'actual_dispatch',
  'claim is not actual_dispatch'
);
const facts = array(roundTrip.nativeFacts, 'roundTrip.nativeFacts').map(
  (value, index) => record(value, `fact[${index}]`)
);
for (const factType of ['read', 'ack', 'reply']) {
  assert(
    facts.filter((fact) => fact.fact_type === factType).length === 1,
    `expected one ${factType} fact`
  );
}
const replies = array(roundTrip.nativeReply, 'roundTrip.nativeReply');
assert(replies.length === 1, 'expected one native reply');
assert(
  record(replies[0], 'nativeReply').id === manifestRoundTrip.replyMessageId,
  'reply ID mismatch'
);

const duplicate = await load('duplicate-proof.json');
const admission = record(
  duplicate.messageAdmission,
  'duplicate.messageAdmission'
);
const providerDelivery = record(
  duplicate.providerDelivery,
  'duplicate.providerDelivery'
);
assert(
  admission.sameMessageId === true && admission.messageRowsForKey === 1,
  'message admission was not idempotent'
);
assert(
  providerDelivery.sameAttemptId === true &&
    providerDelivery.sameReceiptId === true,
  'provider delivery IDs diverged'
);
assert(
  providerDelivery.attemptRowsForMessage === 1 &&
    providerDelivery.providerInvocationUpperBound === 1,
  'duplicate provider delivery was not bounded'
);

const unknown = await load('faults/unknown-proof.json');
assert(
  unknown.sameAttempt === true &&
    unknown.sameState === true &&
    unknown.providerInvocations === 1,
  'synthetic lost-result hold failed'
);
const unknownReopened = record(unknown.reopened, 'unknown.reopened');
assert(
  record(unknownReopened.attempt, 'unknown.attempt').status === 'unknown',
  'lost result did not remain unknown'
);
const unknownEvidence = record(unknownReopened.evidence, 'unknown.evidence');
assert(
  array(unknownEvidence.reconciliations, 'unknown.reconciliations').some(
    (value) => record(value, 'unknown.reconciliation').result === 'unknown'
  ),
  'unknown reconciliation missing'
);

const interrupted = await load('faults/interrupted2-proof.json');
assert(
  interrupted.status === 'submitting' &&
    interrupted.providerReinvoked === false,
  'synthetic interrupted submission was resent or changed state'
);
const interruptedReopened = record(
  interrupted.reopened,
  'interrupted.reopened'
);
const interruptedEvidence = record(
  interruptedReopened.evidence,
  'interrupted.evidence'
);
assert(
  array(
    interruptedEvidence.reconciliations,
    'interrupted.reconciliations'
  ).some(
    (value) => record(value, 'interrupted.reconciliation').result === 'unknown'
  ),
  'interrupted reconciliation missing'
);

const gap = await load('faults/observation-gap-recovery-proof.json');
assert(
  record(gap.gapImport, 'gap.gapImport').gaps === 1,
  'metadata gap was not recorded'
);
assert(
  record(gap.degradedAfterReopen, 'gap.degradedAfterReopen').health ===
    'degraded',
  'gap was not durable across reopen'
);
assert(
  record(gap.recoveredAfterReopen, 'gap.recoveredAfterReopen').health ===
    'healthy',
  'gap did not recover'
);
assert(
  record(gap.recoveredAfterReopen, 'gap.recoveredAfterReopen')
    .lastGapSequence === null,
  'recovered projection retained a gap'
);

const busy = await load('faults/busy-proof.json');
const busyFacts = array(busy.nativeFacts, 'busy.nativeFacts').map(
  (value, index) => record(value, `busy.fact[${index}]`)
);
assert(
  busyFacts.some((fact) => fact.fact_type === 'read'),
  'actual busy recipient read missing'
);
assert(
  busyFacts.some((fact) => fact.fact_type === 'ack'),
  'actual busy recipient ACK missing'
);
assert(
  busyFacts.some((fact) => fact.fact_type === 'reply'),
  'actual busy recipient reply missing'
);

const rawReplay = record(manifest.rawReplay, 'rawReplay');
assert(rawReplay.httpStatus === 409, 'raw replay did not return HTTP 409');
assert(
  record(rawReplay.response, 'rawReplay.response').outcome === 'rejected',
  'raw replay was not rejected'
);
assert(
  rawReplay.claimCountAfter === 1 && rawReplay.additionalNotifications === 0,
  'raw replay changed claim/notification count'
);
const consumed = record(manifest.consumedRedelivery, 'consumed');
assert(
  consumed.exitCode === 3 &&
    consumed.newAttemptCount === 0 &&
    consumed.additionalNotifications === 0,
  'consumed redelivery hold failed'
);
const stale = record(manifest.staleGeneration, 'stale');
assert(
  stale.exitCode === 3 &&
    stale.newAttemptCount === 0 &&
    stale.additionalNotifications === 0,
  'stale generation hold failed'
);
assert(
  record(manifest.globalSettingsIntegrity, 'settings').allMatched === true,
  'global settings changed'
);

const inventory = record(manifest.finalRexInventory, 'inventory');
const blocks = array(inventory.blocks, 'inventory.blocks').map((value, index) =>
  record(value, `block[${index}]`)
);
assert(
  blocks.length === 1 && blocks[0]?.label === 'shell',
  'owned Rex blocks were not fully cleaned up'
);

let directories = 0;
let regularFiles = 0;
let sockets = 0;
const expectedChecksumPaths = new Set<string>();
const walk = (directory: string): void => {
  const directoryStats = lstatSync(directory);
  assert(!directoryStats.isSymbolicLink(), `symlink directory: ${directory}`);
  assert(
    // oxlint-disable-next-line no-bitwise -- Permission bits are a bit mask.
    (directoryStats.mode & 0o777) === 0o700,
    `directory mode is not 0700: ${directory}`
  );
  directories += 1;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const stats = lstatSync(path);
    assert(!stats.isSymbolicLink(), `symlink found: ${path}`);
    if (stats.isDirectory()) {
      walk(path);
    } else if (stats.isFile()) {
      assert(
        // oxlint-disable-next-line no-bitwise -- Permission bits are a bit mask.
        (stats.mode & 0o777) === 0o600,
        `regular file mode is not 0600: ${path}`
      );
      regularFiles += 1;
      const relativePath = relative(root, path);
      if (relativePath !== 'SHA256SUMS') {
        expectedChecksumPaths.add(relativePath);
      }
    } else if (stats.isSocket()) {
      sockets += 1;
    }
  }
};
walk(root);
assert(sockets === 0, 'run root still contains sockets');

const checksumLines = readFileSync(join(root, 'SHA256SUMS'), 'utf-8')
  .trim()
  .split('\n');
let transientDatabaseChecksums = 0;
const checkedPaths = new Set<string>();
for (const line of checksumLines) {
  const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
  assert(match !== null, `invalid checksum line: ${line}`);
  const [, expected, relativePath] = match;
  assert(
    expected !== undefined && relativePath !== undefined,
    'malformed checksum entry'
  );
  const path = resolve(root, relativePath);
  assert(
    path.startsWith(`${root}${sep}`),
    `checksum path escaped run root: ${relativePath}`
  );
  assert(
    dirname(path).startsWith(root),
    `checksum parent escaped run root: ${relativePath}`
  );
  const normalizedPath = relative(root, path);
  assert(
    expectedChecksumPaths.has(normalizedPath),
    `checksum path is not a retained regular file: ${relativePath}`
  );
  assert(
    !checkedPaths.has(normalizedPath),
    `duplicate checksum path: ${relativePath}`
  );
  checkedPaths.add(normalizedPath);
  if (
    relativePath === 'dispatch.db-shm' ||
    relativePath === 'dispatch.db-wal'
  ) {
    // SQLite may rewrite shared-memory and WAL bookkeeping when an independent
    // read-only audit opens the retained database. The completed run's
    // checksum-verify receipt covers their closeout bytes; current offline
    // verification treats them as transient rather than stable artifacts.
    transientDatabaseChecksums += 1;
    continue;
  }
  const actual = new Bun.CryptoHasher('sha256')
    .update(readFileSync(path))
    .digest('hex');
  assert(actual === expected, `checksum mismatch: ${relativePath}`);
}
assert(
  checkedPaths.size === expectedChecksumPaths.size &&
    [...expectedChecksumPaths].every((path) => checkedPaths.has(path)),
  'checksum entries do not cover every retained regular file exactly once'
);

console.log(
  JSON.stringify(
    {
      checksums: checksumLines.length,
      directories,
      ids: {
        attemptId: manifestRoundTrip.attemptId,
        messageId: manifestRoundTrip.messageId,
        replyMessageId: manifestRoundTrip.replyMessageId,
      },
      oneActualDispatchClaim: true,
      regularFiles,
      root: relative(process.cwd(), root) || '.',
      sockets,
      stableChecksums: checksumLines.length - transientDatabaseChecksums,
      status: 'pass',
      transientDatabaseChecksums,
    },
    null,
    2
  )
);
