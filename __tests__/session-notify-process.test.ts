import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const nativeSessionId = 'session_0000000000000000000001';
const resultText = 'The synthetic release review passed every check.';
const resultLink = 'https://github.com/example/project/pull/25';
const notification = z.object({
  fireCount: z.number(),
  latest: z
    .object({
      correlationId: z.string(),
      delivery: z
        .object({
          attemptId: z.string().nullable(),
          messageId: z.string().nullable(),
          status: z.string(),
        })
        .nullish(),
      result: z.string(),
      signal: z.string(),
    })
    .nullable(),
  state: z.string(),
});

test('the CLI completion reaches an enrolled synthetic provider once across worker restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-notify-process-'));
  const databasePath = join(directory, 'dispatch.sqlite');
  const callsPath = join(directory, 'provider-calls');
  const bodyPath = join(directory, 'provider-body');
  const argumentsPath = join(directory, 'provider-arguments');
  const executable = join(directory, 'synthetic-claude');
  writeFileSync(
    executable,
    [
      '#!/bin/sh',
      `printf 'called\\n' >> '${callsPath}'`,
      `printf '%s\\n' "$@" > '${argumentsPath}'`,
      `/bin/cat > '${bodyPath}'`,
      `printf '%s' '{"ok":true,"session_id":"${nativeSessionId}"}'`,
    ].join('\n'),
    { mode: 0o700 }
  );
  const env: Record<string, string> = {
    DISPATCH_CLAUDE_PATH: executable,
    DISPATCH_HOOK_STATE_DIR: join(directory, 'empty-hooks'),
    DISPATCH_HOST_NAME: 'local',
    DISPATCH_NEXT_DB: databasePath,
    DISPATCH_NO_UPDATE_CHECK: '1',
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
  };
  const runCli = (args: readonly string[]): unknown => {
    const ran = Bun.spawnSync(
      [process.execPath, 'bin/cli.ts', ...args, '--json'],
      {
        cwd: appRoot,
        env,
        stderr: 'pipe',
        stdout: 'pipe',
      }
    );
    expect(ran.stderr.toString()).toBe('');
    expect(ran.exitCode).toBe(0);
    return JSON.parse(ran.stdout.toString()) as unknown;
  };
  const show = () =>
    notification.parse(
      runCli(['session', 'notify', 'process-review', '--action', 'show'])
    );
  const waitForReceipt = async () => {
    const deadline = Date.now() + 4000;
    let current = show();
    while (current.latest?.delivery?.status !== 'accepted_pending') {
      if (Date.now() >= deadline) {
        throw new Error(
          `Synthetic provider acceptance was not recorded: ${JSON.stringify(current)}`
        );
      }
      // oxlint-disable-next-line no-await-in-loop -- observes one owned worker in order
      await setTimeout(20);
      current = show();
    }
    return current;
  };
  const startWorker = () => {
    const child = Bun.spawn([process.execPath, 'bin/server.ts', 'worker'], {
      cwd: appRoot,
      env,
      stderr: 'pipe',
      stdin: 'ignore',
      stdout: 'pipe',
    });
    const stderr = new Response(child.stderr).text();
    const stdout = new Response(child.stdout).text();
    return {
      stop: async () => {
        child.kill('SIGTERM');
        const exitCode = await child.exited;
        expect(await stderr).toBe('');
        expect(await stdout).toBe('');
        expect(exitCode).toBe(0);
      },
    };
  };
  let worker: ReturnType<typeof startWorker> | undefined;
  try {
    const host = z
      .object({ id: z.string() })
      .parse(runCli(['host', 'ensure', '--name', 'local']));
    const source = z
      .object({ canonicalConversationId: z.string() })
      .parse(
        runCli([
          'agent',
          'register',
          '--host-id',
          host.id,
          '--native-session-id',
          '018f1f04-95d1-7b31-b90f-fdfb913ad911',
          '--profile-key',
          'default',
          '--provider',
          'codex',
        ])
      );
    const target = z
      .object({ conversationId: z.string() })
      .parse(
        runCli([
          'runtime',
          'claude-project',
          'enroll',
          '--host-id',
          host.id,
          '--native-session-id',
          nativeSessionId,
          '--project-id',
          'chan_synthetic',
          '--thread-id',
          'cmsg_synthetic',
          '--role',
          'thread',
          '--operator-reference',
          'synthetic/process-proof',
          '--expected-generation',
          '0',
          '--confirm',
        ])
      );
    env.DISPATCH_AUTO_DELIVERY_SENDERS = source.canonicalConversationId;
    env.DISPATCH_NOTIFY_THREADS = target.conversationId;
    runCli([
      'session',
      'notify',
      'process-review',
      '--action',
      'subscribe',
      '--source-id',
      source.canonicalConversationId,
      '--target-id',
      target.conversationId,
      '--name',
      'Synthetic release review',
      '--confirm',
    ]);
    const completion = [
      'session',
      'notify',
      'process-review',
      '--action',
      'complete',
      '--source-id',
      source.canonicalConversationId,
      '--operation-key',
      'process-pass',
      '--result',
      resultText,
      '--links',
      resultLink,
    ];
    runCli(completion);
    expect(existsSync(callsPath)).toBe(false);
    worker = startWorker();
    const delivered = await waitForReceipt();
    expect(delivered).toMatchObject({
      fireCount: 1,
      latest: {
        delivery: { status: 'accepted_pending' },
        result: resultText,
        signal: 'session.completed',
      },
      state: 'fired',
    });
    expect(delivered.latest?.delivery?.attemptId).toBeTruthy();
    expect(delivered.latest?.delivery?.messageId).toBeTruthy();
    const body = readFileSync(bodyPath, 'utf-8');
    expect(body).toContain('Synthetic release review');
    expect(body).toMatch(/completed/iu);
    expect(body).toContain(resultText);
    expect(body).toContain(resultLink);
    expect(body).toContain(
      delivered.latest?.correlationId ?? 'missing-correlation'
    );
    expect(body).not.toMatch(/acknowledg|please reply|confirm receipt/iu);
    expect(readFileSync(argumentsPath, 'utf-8').trim().split('\n')).toEqual([
      '-p',
      '--cloud',
      nativeSessionId,
      '--output-format',
      'json',
    ]);
    await worker.stop();
    worker = undefined;
    expect(notification.parse(runCli(completion))).toEqual(delivered);
    worker = startWorker();
    expect(await waitForReceipt()).toEqual(delivered);
    await setTimeout(650);
    await worker.stop();
    worker = undefined;
    expect(show()).toEqual(delivered);
    expect(readFileSync(callsPath, 'utf-8')).toBe('called\n');
    const database = new Database(databasePath, { readonly: true });
    try {
      const facts = database
        .query<{ total: number }, []>(
          'SELECT count(*) AS total FROM inbox_message_facts'
        )
        .get();
      expect(facts?.total).toBe(0);
    } finally {
      database.close();
    }
  } finally {
    try {
      await worker?.stop();
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  }
}, 15_000);
