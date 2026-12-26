import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { executeTrail, NotFoundError, ValidationError } from '@ontrails/core';

import { buildCodexStartTrailInput, parseNewArgs } from '../src/cli/new.js';
import { localOperatorPermit } from '../src/permits.js';
import {
  applyRoleTemplate,
  MAX_OPENING_PROMPT_LENGTH,
  readRoleTemplate,
} from '../src/runtime/role-templates.js';
import { identityStoreResource } from '../src/services/identity.js';
import { openIdentityStore } from '../src/store/identity/store.js';
import { runtimeAgentStart } from '../src/trails/codex-start.js';

const HOST_ID = 'ho_0123456789abcdefghjkmnpqrs';

const REVIEWER = `---
description: Reads a branch and reports findings
args: [--model, gpt-5, --sandbox, read-only]
mode: oneshot
placement: window
readinessTimeoutMs: 9000
---

You review code. Change nothing.
`;

let root = '';
let env: Record<string, string | undefined> = {};

const write = (file: string, text: string): void => {
  writeFileSync(join(root, 'dispatch', 'templates', file), text);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dispatch-role-'));
  mkdirSync(join(root, 'dispatch', 'templates'), { recursive: true });
  env = {
    ...process.env,
    DISPATCH_NO_UPDATE_CHECK: '1',
    XDG_CONFIG_HOME: root,
    XDG_DATA_HOME: join(root, 'data'),
    XDG_STATE_HOME: join(root, 'state'),
  };
  write('reviewer.md', REVIEWER);
});

afterEach(() => {
  rmSync(root, { force: true, recursive: true });
});

const refusal = (role: string): Error => {
  const read = readRoleTemplate(role, env);
  if (read.isOk()) {
    throw new Error(`${role} was accepted`);
  }
  return read.error;
};

describe('reading a role template', () => {
  test('separates the settings from the instructions', () => {
    expect(readRoleTemplate('reviewer', env).unwrap()).toEqual({
      instructions: 'You review code. Change nothing.',
      settings: {
        args: ['--model', 'gpt-5', '--sandbox', 'read-only'],
        description: 'Reads a branch and reports findings',
        mode: 'oneshot',
        placement: 'window',
        readinessTimeoutMs: 9000,
      },
    });
  });

  test('takes a file without settings as instructions only', () => {
    write('plain.md', 'Say hello.\n\n---\n\nThen stop.\n');
    write('empty-settings.md', '---\r\n---\r\nSay hello.\r\n');
    expect(readRoleTemplate('plain', env).unwrap()).toEqual({
      instructions: 'Say hello.\n\n---\n\nThen stop.',
      settings: {},
    });
    expect(readRoleTemplate('empty-settings', env).unwrap()).toEqual({
      instructions: 'Say hello.',
      settings: {},
    });
  });

  test.each([
    ['an unknown setting', '---\nsubmit: enter\n---\nHi', 'submit'],
    ['settings that do not end', '---\nmode: oneshot\nHi', 'no closing ---'],
    ['settings that are not YAML', '---\nargs: [\n---\nHi', 'is invalid'],
    ['a prompt first', '---\nargs: [do this]\n---\nHi', 'options and their'],
    ['a prompt last', '---\nargs: [-m, x, hi]\n---\nHi', 'options and their'],
    ['a prompt after a switch', '---\nargs: [--search, hi]\n---\nHi', '"hi"'],
    ['a prompt after a value', '---\nargs: [--model=x, hi]\n---\nHi', '"hi"'],
    ['an option without its value', '---\nargs: [-m]\n---\nHi', 'a value'],
    ['another directory', '---\nargs: [-C, /other]\n---\nHi', 'not hold -C'],
    ['a joined directory', '---\nargs: [-C/other]\n---\nHi', 'not hold -C'],
    ['the cloud', '---\nargs: [--cloud]\n---\nHi', 'not hold --cloud'],
    [
      'an option Dispatch sets',
      '---\nargs: [--no-alt-screen]\n---\nHi',
      'which Dispatch sets',
    ],
    ['a worktree', '---\nargs: [--worktree]\n---\nHi', 'not hold --worktree'],
    [
      'an end of options',
      '---\nargs: [-m, x, --]\n---\nHi',
      'options and their',
    ],
    [
      'options that are too long',
      `---\nargs: [-c, ${'x'.repeat(4096)}]\n---\nHi`,
      'at most 4096',
    ],
    [
      "changes to Dispatch's own server",
      '---\nargs: [-c, mcp_servers.dispatch_next.enabled=false]\n---\nHi',
      'must not change',
    ],
    [
      'changes to every server',
      `---\nargs: ['--config=mcp_servers={}']\n---\nHi`,
      'must not change',
    ],
    ['a long file', 'x'.repeat(MAX_OPENING_PROMPT_LENGTH + 1), 'at most'],
  ])('refuses %s', (_, text, reason) => {
    write('bad.md', text);
    const error = refusal('bad');
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.message).toContain('bad');
    expect(error.message).toContain(reason);
  });

  test('takes options in every form Codex reads', () => {
    const args = [
      '--image',
      'a.png',
      'b.png',
      '--search',
      '-mgpt-5',
      '-s=read-only',
      '--model=gpt-5',
      '-c',
      'mcp_servers.dispatch_next_tools.command="tool"',
      '-c',
      'notes="dispatch_next"',
      '--new-option=1',
    ];
    write('many.md', `---\nargs: ${JSON.stringify(args)}\n---\nHi`);
    expect(readRoleTemplate('many', env).unwrap().settings.args).toEqual(args);
  });

  test('names the roles the host has when one is missing', () => {
    write('builder.md', 'Build it.');
    write('Not A Role.md', 'Ignored.');
    const error = refusal('tester');
    expect(error).toBeInstanceOf(NotFoundError);
    expect(error.message).toContain('It has builder, reviewer');

    rmSync(join(root, 'dispatch', 'templates'), { recursive: true });
    expect(refusal('tester').message).toContain('holds none');
  });

  test('never reads outside the templates directory', () => {
    writeFileSync(join(root, 'dispatch', 'secret.md'), 'secret');
    for (const role of ['../secret', '/etc/passwd', 'Reviewer', '', '.']) {
      expect(refusal(role)).toBeInstanceOf(ValidationError);
    }
  });
});

describe('starting in a role', () => {
  test('puts the instructions before the task and fills in what is open', () => {
    const start = applyRoleTemplate(
      { initialPrompt: 'Review main.' },
      'reviewer',
      env
    ).unwrap();
    expect(start).toEqual({
      codexArgs: ['--model', 'gpt-5', '--sandbox', 'read-only'],
      initialPrompt: 'You review code. Change nothing.\n\nReview main.',
      mode: 'oneshot',
      placement: 'window',
      readinessTimeoutMs: 9000,
    });
  });

  test('keeps what the caller set', () => {
    const asked = {
      mode: 'interactive',
      placement: 'detached',
      readinessTimeoutMs: 500,
    } as const;
    expect(applyRoleTemplate(asked, 'reviewer', env).unwrap()).toMatchObject(
      asked
    );
  });

  test('changes nothing without a role', () => {
    const asked = { initialPrompt: 'Review main.' };
    expect(applyRoleTemplate(asked, undefined, env).unwrap()).toEqual(asked);
  });

  test('refuses an opening prompt that is too long together', () => {
    const start = applyRoleTemplate(
      { initialPrompt: 'x'.repeat(MAX_OPENING_PROMPT_LENGTH) },
      'reviewer',
      env
    );
    expect(start.isErr() && start.error.message).toContain('are longer than');
  });

  test('the start trail reads the role before it looks for a workspace', async () => {
    const identity = openIdentityStore(':memory:').unwrap();
    const start = async (template: string) => {
      const result = await executeTrail(
        runtimeAgentStart,
        {
          confirm: true,
          cwd: '/tmp',
          hostId: identity.ensureHost({ name: 'local' }).unwrap().id,
          idempotencyKey: 'role-1',
          operatorReference: 'test:role',
          template,
        },
        {
          ctx: { env, permit: localOperatorPermit('dispatch-new') },
          resources: { [identityStoreResource.id]: identity },
        }
      );
      return result.isErr() ? result.error.message : 'started';
    };
    try {
      expect(await start('tester')).toContain('It has reviewer');
      expect(await start('reviewer')).not.toContain('role template');
    } finally {
      identity.close();
    }
  });

  test('the start trail refuses a name that is a path', () => {
    const input = {
      confirm: true,
      cwd: '/tmp',
      hostId: HOST_ID,
      idempotencyKey: 'role-1',
      operatorReference: 'test:role',
    };
    const accepts = (template: string) =>
      runtimeAgentStart.input.safeParse({ ...input, template }).success;
    expect(accepts('reviewer')).toBe(true);
    expect(accepts('../reviewer')).toBe(false);
  });
});

describe('dispatch new codex --template', () => {
  const inputFor = (...args: string[]) => {
    const parsed = parseNewArgs(['codex', ...args], '/tmp', {
      quick: { mode: 'oneshot' },
    });
    if (!('provider' in parsed)) {
      throw new Error(JSON.stringify(parsed));
    }
    return buildCodexStartTrailInput(parsed, HOST_ID);
  };

  const preview = (...args: string[]) => {
    const run = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, '../bin/cli.ts'),
        'new',
        'codex',
        '--dry-run',
        ...args,
      ],
      { env }
    );
    return {
      exitCode: run.exitCode,
      stderr: run.stderr.toString(),
      stdout: run.stdout.toString(),
    };
  };

  test('leaves the mode and placement to the role unless they were chosen', () => {
    const open = inputFor('--template', 'reviewer');
    expect(open).toMatchObject({ template: 'reviewer' });
    expect(open).not.toHaveProperty('mode');
    expect(open).not.toHaveProperty('placement');

    expect(
      inputFor('--template', 'reviewer', '--detached', '--preset', 'quick')
    ).toMatchObject({ mode: 'oneshot', placement: 'detached' });
    expect(inputFor()).toMatchObject({
      mode: 'interactive',
      placement: 'detached',
    });
  });

  test('a preview shows the start in its role', () => {
    const shown = preview('--template', 'reviewer', '--text', 'Review main.');
    expect(shown.exitCode).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({
      codexArgs: ['--model', 'gpt-5', '--sandbox', 'read-only'],
      initialPrompt: 'You review code. Change nothing.\n\nReview main.',
      mode: 'oneshot',
      placement: 'window',
      readinessTimeoutMs: 9000,
      template: 'reviewer',
    });
  });

  test('an empty task leaves the instructions alone', () => {
    expect(
      inputFor('--template', 'reviewer', '--text', ' ')
    ).not.toHaveProperty('initialPrompt');
    expect(inputFor('--text', '')).toHaveProperty('initialPrompt', '');
  });

  test('a role chooses the placement ahead of the configuration', () => {
    writeFileSync(
      join(root, 'dispatch', 'config.json'),
      JSON.stringify({ workspace: { windowless: false } })
    );
    write('plain.md', 'Say hello.');
    write('quiet.md', '---\nplacement: float\n---\nSay hello.');
    const placed = (...args: string[]) =>
      JSON.parse(preview(...args).stdout).placement;
    expect(placed('--template', 'plain')).toBe('window');
    expect(placed('--template', 'quiet')).toBe('float');
    expect(placed('--template', 'quiet', '--detached')).toBe('detached');
  });

  test('refuses a missing role, --no-send and Claude', () => {
    const absent = preview('--template', 'tester');
    expect(absent.exitCode).toBe(1);
    expect(absent.stderr).toContain('It has reviewer');

    const silent = preview('--template', 'reviewer', '--no-send');
    expect(silent.exitCode).toBe(1);
    expect(silent.stderr).toContain('--no-send');

    expect(
      parseNewArgs(['claude', '--template', 'reviewer'], '/tmp')
    ).toHaveProperty('error');
  });
});
