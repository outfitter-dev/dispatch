import { expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cases = {
  mini: {
    'fresh-delivery': 'delivery',
    'lease-expiry': 'expired',
    'lost-cursor': 'cursor_expired',
    'named-host-asleep': 'absent',
    quota: 'mailbox_full',
    'revoked-credential': 'denied',
    'ttl-expiry': 'reconcile',
    'wrong-host': 'operation_unavailable',
  },
  studio: {
    'backup-restore': 'continuity_unavailable',
    disable: 'ingress_disabled',
    'fresh-operation': 'accepted',
    'generation-change': 'target_changed',
    'independent-inbox': 'stored',
    'recipient-hold': 'held',
    'stale-snapshot': 'unavailable',
    'submission-disconnect': 'unknown',
  },
};

for (const [role, expected] of Object.entries(cases)) {
  test(`synthetic ${role} faults report only bounded evidence and reject host inputs`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'dispatch-faults-'));
    const run = (args: string[] = [], env: Record<string, string> = {}) =>
      Bun.spawnSync({
        cmd: [
          process.execPath,
          '--no-env-file',
          `fixtures/hosted-correspondence/faults/${role}.ts`,
          ...args,
        ],
        env: {
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
          DISPATCH_NO_UPDATE_CHECK: '1',
          HOME: dir,
          TMPDIR: dir,
          ...env,
        },
        timeout: 10_000,
      });
    try {
      const result = run();
      expect(result.exitCode).toBe(0);
      expect(result.stderr.toString()).toBe('');
      const raw = result.stdout.toString();
      expect(raw).not.toMatch(
        /Bearer|private-|payload-|local-only|token|\.sqlite|https?:|native-|\/Users\//i
      );
      const report = JSON.parse(raw);
      expect(report).toMatchObject({
        bun: Bun.version,
        issue: 'DIS-181',
        mode: 'synthetic',
        role,
        wire: 2,
      });
      expect(report.dispatch).toMatch(/^\d+\.\d+\.\d+/);
      expect(report.wireSchemaSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(report.cases).toHaveLength(Object.keys(expected).length);
      for (const [fault, diagnostic] of Object.entries(expected)) {
        const row = report.cases.find(
          (item: { fault: string }) => item.fault === fault
        );
        expect(row.diagnostic).toBe(diagnostic);
        expect(row.lastProven).toMatch(/^[a-z_-]+$/);
        expect(row.receipt).toMatch(/^[a-z_-]+$/);
        expect(
          row.operationId === null || /^[a-f0-9-]{36}$/.test(row.operationId)
        ).toBe(true);
        expect(Object.keys(row).toSorted()).toEqual([
          'diagnostic',
          'fault',
          'lastProven',
          'operationId',
          'receipt',
        ]);
      }
      expect(
        report.cases.filter(
          (row: { operationId: string | null }) => row.operationId !== null
        ).length
      ).toBeGreaterThanOrEqual(4);
      for (const refused of [
        run(['--host', 'other.example.test']),
        run([], { DISPATCH_HOSTED_CONFIG: join(dir, 'private.json') }),
        run([], { DISPATCH_HOSTED_HOST_TOKEN: 'secret-fixture' }),
      ]) {
        expect(refused.exitCode).not.toBe(0);
        expect(refused.stdout.toString()).toBe('');
        expect(refused.stderr.toString()).toBe(
          'Synthetic rehearsal refuses external inputs.\n'
        );
      }
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  }, 15_000);
}
